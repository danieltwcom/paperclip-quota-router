/**
 * Visual configuration: the part of policy.json the dashboard settings page can edit.
 *
 * editableConfig(policy) -> view   (what the page shows)
 * applyConfig(policy, view) -> policy  (pure; only editable parts change)
 * checkConfig(next, old, { codexEfforts }?) -> { errors, warnings }
 * chainDiff(old, next) -> per-agent chain before/after
 * describeConfigChanges(oldView, newView) -> plain-language change list
 *
 * Not editable here on purpose: paperclipBaseUrl, companyId, cwd, commands, pollIntervalSec.
 */
import { createHash } from "node:crypto";

import { buildChain, catalogSettings, DEFAULT_CATALOG_SETTINGS, PROVIDERS, validateModelTable } from "./catalog.js";
import { DEFAULT_PRIORITIES, PRIORITY_TIERS, SWITCHING_MODES } from "./planner.js";
import { DEFAULT_FORECAST } from "./forecast.js";
import { DEFAULT_ALERT_SETTINGS } from "./alerts.js";

export const DEFAULT_THRESHOLDS = { softPct: 80, hardPct: 93, restorePct: 70, reactiveCooldownMin: 20 };
export const DEFAULT_BALANCE = { enabled: true, maxShare: 0.6 };

/**
 * Effort values each CLI accepts, offered in the dropdowns. Other values are kept but flagged.
 * Codex models each accept only some of these; the Codex CLI's model cache says which
 * (catalog.codexEfforts), and the dropdowns and checks use that list when it is known.
 */
export const EFFORTS = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
};

/** Codex efforts that cost far more than the others: a warning on every save that sets them. */
export const HEAVY_EFFORTS = {
  ultra: "runs subagents in parallel inside one run, so it uses several agents' worth of the Codex allowance",
  persistent: "keeps one run going for hours; Paperclip still stops the run at the agent's time limit, and OpenAI says it can reach usage limits sooner",
};

/** Efforts a model accepts: the Codex cache's list for that model when known, else the provider list. */
export function effortsFor(provider, modelId, codexEfforts = {}) {
  if (provider === "codex" && Array.isArray(codexEfforts?.[modelId]) && codexEfforts[modelId].length) return codexEfforts[modelId];
  return EFFORTS[provider] ?? [];
}

function effortWarnings(label, provider, modelId, value, codexEfforts) {
  const out = [];
  const allowed = effortsFor(provider, modelId, codexEfforts);
  if (!allowed.includes(value)) out.push(`${label}: effort "${value}" for ${modelId} is not one of ${allowed.join(", ")}`);
  else if (provider === "codex" && HEAVY_EFFORTS[value]) out.push(`${label}: effort "${value}" for ${modelId} ${HEAVY_EFFORTS[value]}`);
  return out;
}
const EFFORT_KEY = { claude: "effort", codex: "modelReasoningEffort" };

const PROVIDER_LABELS = { claude: "Claude", codex: "Codex", gemini: "Gemini" };
const GROUP_NAME = /^[a-z][a-z0-9_]{0,39}$/;

const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj?.[k]]));

/** Short content hash, so an apply can refuse when policy.json changed underneath the page. */
export function policyVersion(policy) {
  return createHash("sha256").update(JSON.stringify(policy)).digest("hex").slice(0, 16);
}

function isEditableAgent(agent) {
  return Boolean(agent.roleGroup) && !agent.explicitProfiles && !(Array.isArray(agent.profiles) && agent.profiles.length > 0);
}

function lockedModelOf(policy, agentId) {
  for (const [model, ids] of Object.entries(policy.catalog?.keepOnModel ?? {})) {
    if (Array.isArray(ids) && ids.includes(agentId)) return model;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Guards: effective values (file value over default) and where each one lives
// ---------------------------------------------------------------------------

const GUARD_SECTIONS = {
  thresholds: {
    read: (p) => ({ ...DEFAULT_THRESHOLDS, ...(p.thresholds ?? {}) }),
    write: (p, v) => ({ ...p, thresholds: { ...(p.thresholds ?? {}), ...v } }),
  },
  flexible: {
    read: (p) => pick({ ...DEFAULT_PRIORITIES.flexible, ...(p.priorities?.flexible ?? {}) }, ["hardPct", "softPct", "restorePct"]),
    write: (p, v) => ({ ...p, priorities: { ...(p.priorities ?? {}), flexible: { ...(p.priorities?.flexible ?? {}), ...v } } }),
  },
  forecast: {
    read: (p) => pick({ ...DEFAULT_FORECAST, ...(p.forecast ?? {}) }, ["enabled", "leadHours", "windowHours"]),
    write: (p, v) => ({ ...p, forecast: { ...(p.forecast ?? {}), ...v } }),
  },
  balance: {
    read: (p) => pick({ ...DEFAULT_BALANCE, ...(p.balance ?? {}) }, ["enabled", "maxShare"]),
    write: (p, v) => ({ ...p, balance: { ...(p.balance ?? {}), ...v } }),
  },
  alerts: {
    read: (p) => pick({ ...DEFAULT_ALERT_SETTINGS, ...(p.alerts ?? {}) }, ["enabled"]),
    write: (p, v) => ({ ...p, alerts: { ...(p.alerts ?? {}), ...v } }),
  },
  protectedModels: {
    read: (p) => [...catalogSettings(p).protectedModels],
    write: (p, v) => ({ ...p, catalog: { ...(p.catalog ?? {}), protectedModels: [...v] } }),
  },
  switching: {
    read: (p) => ({ mode: p.switching?.mode ?? "classic" }),
    write: (p, v) => ({ ...p, switching: { ...(p.switching ?? {}), ...v } }),
  },
  rollout: {
    read: (p) => ({ ...DEFAULT_CATALOG_SETTINGS.rollout, ...(p.catalog?.rollout ?? {}) }),
    write: (p, v) => ({ ...p, catalog: { ...(p.catalog ?? {}), rollout: { ...(p.catalog?.rollout ?? {}), ...v } } }),
  },
};

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

export function editableConfig(policy) {
  return {
    models: clone(policy.models ?? []),
    roleGroups: clone(policy.roleGroups ?? {}),
    agents: (policy.agents ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      editable: isEditableAgent(a),
      roleGroup: a.roleGroup ?? null,
      pin: a.pin ?? null,
      priority: a.priority ?? "standard",
      locked: lockedModelOf(policy, a.id) !== null,
      overrides: clone(a.overrides ?? {}),
    })),
    guards: Object.fromEntries(Object.entries(GUARD_SECTIONS).map(([k, s]) => [k, s.read(policy)])),
  };
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

function applyAgent(agent, v) {
  const next = { ...agent, roleGroup: v.roleGroup };
  if (v.pin) next.pin = v.pin;
  else delete next.pin;
  if (v.priority && v.priority !== "standard") next.priority = v.priority;
  else delete next.priority;
  const overrides = Object.fromEntries(
    Object.entries(v.overrides ?? {}).filter(([, o]) => o && typeof o === "object" && Object.keys(o).length > 0),
  );
  if (Object.keys(overrides).length) next.overrides = clone(overrides);
  else delete next.overrides;
  return next;
}

function firstModel(policy, agent) {
  try {
    return buildChain({ agent, roleGroups: policy.roleGroups, models: policy.models })[0]?.model ?? null;
  } catch {
    return null;
  }
}

/** Rebuild keepOnModel for agents in the view: a locked agent is kept on its (new) first model. */
function applyLocks(policy, viewAgents) {
  const keep = clone(policy.catalog?.keepOnModel ?? {});
  for (const v of viewAgents) {
    const agent = policy.agents.find((a) => a.id === v.id);
    if (!agent || !isEditableAgent(agent)) continue;
    const target = v.locked ? firstModel(policy, agent) : null;
    for (const [model, ids] of Object.entries(keep)) {
      if (model !== target && Array.isArray(ids) && ids.includes(v.id)) keep[model] = ids.filter((id) => id !== v.id);
    }
    if (target) {
      keep[target] = Array.isArray(keep[target]) ? keep[target] : [];
      if (!keep[target].includes(v.id)) keep[target].push(v.id);
    }
  }
  for (const [model, ids] of Object.entries(keep)) if (!Array.isArray(ids) || ids.length === 0) delete keep[model];
  if (sameJson(keep, policy.catalog?.keepOnModel ?? {})) return policy;
  return { ...policy, catalog: { ...(policy.catalog ?? {}), keepOnModel: keep } };
}

export function applyConfig(policy, view) {
  let next = clone(policy);
  if (Array.isArray(view.models) && !sameJson(view.models, policy.models)) next.models = clone(view.models);
  if (view.roleGroups && !sameJson(view.roleGroups, policy.roleGroups)) next.roleGroups = clone(view.roleGroups);

  const viewAgents = Array.isArray(view.agents) ? view.agents : [];
  const byId = new Map(viewAgents.map((a) => [a.id, a]));
  next.agents = (next.agents ?? []).map((agent) => {
    const v = byId.get(agent.id);
    if (!v || !isEditableAgent(agent)) return agent;
    const before = editableConfig(policy).agents.find((a) => a.id === agent.id);
    const same = ["roleGroup", "pin", "priority", "overrides"].every((k) => sameJson(before?.[k], v[k]));
    return same ? agent : applyAgent(agent, v);
  });
  next = applyLocks(next, viewAgents);

  for (const [key, section] of Object.entries(GUARD_SECTIONS)) {
    const v = view.guards?.[key];
    if (v === undefined || sameJson(v, section.read(policy))) continue;
    next = section.write(next, clone(v));
  }
  return next;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const isInt = (v) => Number.isInteger(v);
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

function checkGuards(g, errors) {
  const t = g.thresholds;
  if (![t.softPct, t.hardPct, t.restorePct].every(isInt) || !(t.restorePct >= 1 && t.restorePct < t.softPct && t.softPct < t.hardPct && t.hardPct <= 100)) {
    errors.push(`Limits must be whole percentages with restore < soft < hard ≤ 100 (now ${t.restorePct} / ${t.softPct} / ${t.hardPct})`);
  }
  if (!isInt(t.reactiveCooldownMin) || t.reactiveCooldownMin < 1 || t.reactiveCooldownMin > 1440) {
    errors.push("Quota-error cooldown must be 1–1440 minutes");
  }
  const f = g.flexible;
  if (![f.softPct, f.hardPct, f.restorePct].every(isInt) || !(f.restorePct >= 1 && f.restorePct < f.softPct && f.softPct < f.hardPct && f.hardPct <= 100)) {
    errors.push(`Flexible tier limits must be whole percentages with restore < soft < hard ≤ 100 (now ${f.restorePct} / ${f.softPct} / ${f.hardPct})`);
  }
  if (g.switching && !SWITCHING_MODES.includes(g.switching.mode)) errors.push(`Switching rules must be one of ${SWITCHING_MODES.join(", ")}`);
  if (typeof g.forecast.enabled !== "boolean") errors.push("Forecast on/off must be true or false");
  if (!isNum(g.forecast.leadHours) || g.forecast.leadHours <= 0 || g.forecast.leadHours > 48) errors.push("Forecast lead time must be more than 0 and at most 48 hours");
  if (!isNum(g.forecast.windowHours) || g.forecast.windowHours < 0.5 || g.forecast.windowHours > 48) errors.push("Forecast window must be 0.5–48 hours");
  if (typeof g.balance.enabled !== "boolean") errors.push("Load spreading on/off must be true or false");
  if (!isNum(g.balance.maxShare) || g.balance.maxShare <= 0 || g.balance.maxShare > 1) errors.push("Load spreading max share must be more than 0 and at most 1");
  if (typeof g.alerts.enabled !== "boolean") errors.push("Alerts on/off must be true or false");
  const r = g.rollout;
  for (const k of ["canaryRuns", "canaryMaxHours", "maxSwitchesPerCheck", "rollbackFailures", "rollbackWindow"]) {
    if (!isInt(r[k]) || r[k] < 1 || r[k] > 1000) errors.push(`Rollout setting ${k} must be a whole number from 1 to 1000`);
  }
  if (isInt(r.rollbackFailures) && isInt(r.rollbackWindow) && r.rollbackFailures > r.rollbackWindow) {
    errors.push("Rollout: rollback failures can't be more than the rollback window");
  }
  if (!Array.isArray(g.protectedModels)) errors.push("Protected models must be a list");
}

function checkOverrides(agent, chain, warnings, errors, codexEfforts) {
  const inChain = new Map(chain.map((p) => [p.model, p]));
  for (const [modelId, o] of Object.entries(agent.overrides ?? {})) {
    if (!o || typeof o !== "object" || Array.isArray(o)) {
      errors.push(`${agent.name}: settings for ${modelId} must be an object`);
      continue;
    }
    const profile = inChain.get(modelId);
    if (!profile) {
      warnings.push(`${agent.name}: has settings for ${modelId}, which is not in its chain (they do nothing)`);
      continue;
    }
    const provider = Object.entries(EFFORT_KEY).find(([, key]) => Object.hasOwn(o, key))?.[0];
    if (!provider) continue;
    const value = o[EFFORT_KEY[provider]];
    if (typeof value !== "string" || !/^[a-z]+$/.test(value)) errors.push(`${agent.name}: effort for ${modelId} must be a word like "high"`);
    else warnings.push(...effortWarnings(agent.name, provider, modelId, value, codexEfforts));
  }
}

/**
 * Problems with a proposed policy. Errors block saving; warnings need a confirm.
 * Protected models and locked agents only warn here: they guard against AI
 * suggestions, and this is the person's own edit.
 */
export function checkConfig(next, old, { codexEfforts = {} } = {}) {
  const errors = [];
  const warnings = [];
  const settings = catalogSettings(next);
  const oldSettings = catalogSettings(old);

  for (const name of Object.keys(next.roleGroups ?? {})) {
    if (!GROUP_NAME.test(name)) errors.push(`Role group name "${name}" must be lowercase letters, digits and _ (start with a letter)`);
    const tier = next.roleGroups[name]?.priority;
    if (tier !== undefined && !PRIORITY_TIERS.includes(tier)) errors.push(`Role group "${name}" has unknown tier "${tier}"`);
  }
  for (const m of next.models ?? []) {
    for (const g of Array.isArray(m?.groups) ? m.groups : []) {
      if (!next.roleGroups?.[g]) errors.push(`${m.id}: "only for" names unknown role group "${g}"`);
    }
    if (m?.effort !== undefined && EFFORTS[m.provider]) {
      warnings.push(...effortWarnings(`${m.id} default`, m.provider, m.id, m.effort, codexEfforts));
    }
  }

  // Model table rules, once without protections (errors) and once with them (extra lines = warnings).
  const unprotected = { ...settings, protectedModels: [], keepOnModel: {} };
  const oldModels = old.models ?? [];
  const tableErrors = validateModelTable(next, next.models ?? [], { oldModels, roleGroups: next.roleGroups, settings: unprotected });
  errors.push(...tableErrors);
  if (tableErrors.length === 0) {
    const protectedSettings = {
      ...settings,
      protectedModels: [...new Set([...oldSettings.protectedModels, ...settings.protectedModels])],
      keepOnModel: { ...oldSettings.keepOnModel, ...settings.keepOnModel },
    };
    const guarded = validateModelTable(next, next.models ?? [], { oldModels, roleGroups: next.roleGroups, settings: protectedSettings });
    // A lock that changes in this same edit is the person's choice; only report protected models.
    warnings.push(...guarded.filter((e) => !tableErrors.includes(e) && /is protected/.test(e)));
  }
  for (const id of settings.protectedModels) {
    if (!(next.models ?? []).some((m) => m.id === id)) warnings.push(`Protected model ${id} is not in the model table`);
  }

  for (const agent of next.agents ?? []) {
    if (!isEditableAgent(agent)) continue;
    if (agent.priority !== undefined && !PRIORITY_TIERS.includes(agent.priority)) errors.push(`${agent.name}: unknown tier "${agent.priority}"`);
    if (!next.roleGroups?.[agent.roleGroup]) {
      errors.push(`${agent.name}: unknown role group "${agent.roleGroup}"`);
      continue;
    }
    let chain;
    try {
      chain = buildChain({ agent, roleGroups: next.roleGroups, models: next.models ?? [] });
    } catch (err) {
      const msg = err.message;
      if (!errors.some((e) => e.includes(agent.name) && agent.pin && e.includes(agent.pin))) errors.push(msg);
      continue;
    }
    checkOverrides(agent, chain, warnings, errors, codexEfforts);
  }

  checkGuards(editableConfig(next).guards, errors);
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

// ---------------------------------------------------------------------------
// Previews
// ---------------------------------------------------------------------------

function profileLabel(p) {
  const effort = p.modelReasoningEffort ?? p.effort;
  return effort ? `${p.model} (${effort})` : p.model;
}

function chainLabels(policy, agent) {
  try {
    return buildChain({ agent, roleGroups: policy.roleGroups, models: policy.models ?? [] }).map(profileLabel);
  } catch {
    return null;
  }
}

/** Agents whose fallback chain (models or effort) differs between two policies. */
export function chainDiff(oldPolicy, nextPolicy) {
  const out = [];
  for (const agent of nextPolicy.agents ?? []) {
    if (!isEditableAgent(agent)) continue;
    const prev = (oldPolicy.agents ?? []).find((a) => a.id === agent.id);
    const before = prev && isEditableAgent(prev) ? chainLabels(oldPolicy, prev) : null;
    const after = chainLabels(nextPolicy, agent);
    if (!after || sameJson(before, after)) continue;
    out.push({ id: agent.id, name: agent.name, before: before ?? [], after, peakChanged: (before?.[0] ?? null) !== after[0] });
  }
  return out;
}

/** Every editable agent's current chain, for the page's live preview. */
export function chainsFor(policy) {
  return Object.fromEntries(
    (policy.agents ?? []).filter(isEditableAgent).map((a) => [a.id, chainLabels(policy, a)]),
  );
}

const GUARD_LABELS = {
  thresholds: { softPct: "Soft limit", hardPct: "Hard limit", restorePct: "Return below", reactiveCooldownMin: "Quota-error cooldown (min)" },
  flexible: { softPct: "Flexible tier soft limit", hardPct: "Flexible tier hard limit", restorePct: "Flexible tier return below" },
  forecast: { enabled: "Forecast", leadHours: "Forecast lead time (h)", windowHours: "Forecast window (h)" },
  balance: { enabled: "Load spreading", maxShare: "Load spreading max share" },
  alerts: { enabled: "Inbox alerts" },
  switching: { mode: "Switching rules" },
  rollout: {
    canaryRuns: "Canary runs",
    canaryMaxHours: "Canary max hours",
    maxSwitchesPerCheck: "Switches per check",
    rollbackFailures: "Rollback after failures",
    rollbackWindow: "Rollback window (runs)",
  },
};

const OVERRIDE_LABELS = { effort: "effort", modelReasoningEffort: "effort", swarmMode: "swarm", swarmMaxWorkers: "swarm workers" };
const show = (v) => (v === null || v === undefined || v === "" ? "none" : typeof v === "boolean" ? (v ? "on" : "off") : Array.isArray(v) ? v.join(", ") || "none" : String(v));
const order = (ps) => (ps ?? []).map((p) => PROVIDER_LABELS[p] ?? p).join(" → ");

/** Plain-language list of what changed between two views. */
export function describeConfigChanges(a, b) {
  const lines = [];
  // Agents
  const before = new Map(a.agents.map((x) => [x.id, x]));
  for (const v of b.agents) {
    const o = before.get(v.id);
    if (!o) continue;
    if (o.roleGroup !== v.roleGroup) lines.push(`${v.name}: group ${show(o.roleGroup)} → ${show(v.roleGroup)}`);
    if (o.pin !== v.pin) lines.push(`${v.name}: pin ${show(o.pin)} → ${show(v.pin)}`);
    if (o.priority !== v.priority) lines.push(`${v.name}: tier ${o.priority} → ${v.priority}`);
    if (o.locked !== v.locked) lines.push(`${v.name}: ${v.locked ? "locked on its first model" : "unlocked"}`);
    const ids = new Set([...Object.keys(o.overrides ?? {}), ...Object.keys(v.overrides ?? {})]);
    for (const id of ids) {
      const x = o.overrides?.[id] ?? {};
      const y = v.overrides?.[id] ?? {};
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
        if (!sameJson(x[k], y[k])) lines.push(`${v.name}: ${id} ${OVERRIDE_LABELS[k] ?? k} ${show(x[k] ?? "default")} → ${show(y[k] ?? "default")}`);
      }
    }
  }
  // Models
  const key = (m) => `${m.provider}:${m.id}`;
  const mOld = new Map(a.models.map((m) => [key(m), m]));
  const mNew = new Map(b.models.map((m) => [key(m), m]));
  for (const [k, m] of mNew) {
    const o = mOld.get(k);
    if (!o) {
      lines.push(`Added ${m.id} (${PROVIDER_LABELS[m.provider] ?? m.provider}) at rank ${m.rank}, ${m.status}`);
      continue;
    }
    if (Number(o.rank) !== Number(m.rank)) lines.push(`${m.id}: rank ${o.rank} → ${m.rank}`);
    if (o.status !== m.status) lines.push(`${m.id}: ${o.status.replace("_", " ")} → ${m.status.replace("_", " ")}`);
    if ((o.effort ?? null) !== (m.effort ?? null)) lines.push(`${m.id}: default effort ${show(o.effort)} → ${show(m.effort)}`);
    if (!sameJson(o.groups ?? null, m.groups ?? null)) lines.push(`${m.id}: only for ${show(o.groups ?? "all groups")} → ${show(m.groups ?? "all groups")}`);
  }
  for (const [k, m] of mOld) if (!mNew.has(k)) lines.push(`Removed ${m.id} from the table`);
  const sameRows = (list) => list.filter((m) => mOld.has(key(m)) && mNew.has(key(m))).map(key);
  if (!sameJson(sameRows(a.models), sameRows(b.models))) lines.push("Model preference order changed");
  // Role groups
  for (const [g, def] of Object.entries(b.roleGroups)) {
    const o = a.roleGroups[g];
    if (!o) {
      lines.push(`New role group ${g}`);
      continue;
    }
    const ranks = new Set([...Object.keys(o.ranks ?? {}), ...Object.keys(def.ranks ?? {})]);
    for (const r of [...ranks].sort((x, y) => Number(x) - Number(y))) {
      const x = o.ranks?.[r];
      const y = def.ranks?.[r];
      if (sameJson(x, y)) continue;
      if (!x) lines.push(`${g}: added rank ${r} (${order(y)})`);
      else if (!y) lines.push(`${g}: removed rank ${r}`);
      else lines.push(`${g} rank ${r}: ${order(x)} ⇒ ${order(y)}`);
    }
    if (Boolean(o.softShiftPeak) !== Boolean(def.softShiftPeak)) lines.push(`${g}: soft shift ${def.softShiftPeak ? "on" : "off"}`);
    if ((o.priority ?? "standard") !== (def.priority ?? "standard")) lines.push(`${g}: tier ${o.priority ?? "standard"} → ${def.priority ?? "standard"}`);
  }
  for (const g of Object.keys(a.roleGroups)) if (!b.roleGroups[g]) lines.push(`Deleted role group ${g}`);
  // Guards
  for (const [section, labels] of Object.entries(GUARD_LABELS)) {
    for (const [k, label] of Object.entries(labels)) {
      const x = a.guards?.[section]?.[k];
      const y = b.guards?.[section]?.[k];
      if (!sameJson(x, y)) lines.push(`${label}: ${show(x)} → ${show(y)}`);
    }
  }
  if (!sameJson(a.guards?.protectedModels, b.guards?.protectedModels)) {
    lines.push(`Protected models: ${show(a.guards?.protectedModels)} → ${show(b.guards?.protectedModels)}`);
  }
  return lines;
}

/** True when two views differ in the model table or role groups (the parts a rollout covers). */
export function tableChanged(oldPolicy, nextPolicy) {
  return !sameJson(oldPolicy.models, nextPolicy.models) || !sameJson(oldPolicy.roleGroups, nextPolicy.roleGroups);
}

export { PROVIDERS, PRIORITY_TIERS };
