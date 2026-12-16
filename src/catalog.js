/**
 * Model catalog: one ranked table of models per provider, role groups that say
 * which provider to try first at each rank, and agents that just name their
 * group. Every agent's fallback chain (`profiles`) is generated from these, so
 * a new model release is a one-row edit.
 *
 * Policy shape (catalog form):
 *   models:     [{ id, provider, rank, status, effort?, buckets?, groups?, swarmMode?, note? }]
 *   roleGroups: { <group>: { ranks: { "1": ["codex","claude","gemini"], "2": [...] }, softShiftPeak? } }
 *   agents:     [{ id, name, roleGroup, pin?, overrides?, autoAdded?, profiles? }]
 *   catalog:    { enabled, mode: "manual"|"auto", autoEnroll, ... }   (see catalogSettings)
 *
 * A policy without `models` is the legacy form (explicit per-agent profiles) and
 * passes through unchanged.
 */

export const PROVIDER_ADAPTERS = { claude: "claude_local", codex: "codex_local", gemini: "agy_local" };
export const ADAPTER_PROVIDERS = Object.fromEntries(Object.entries(PROVIDER_ADAPTERS).map(([p, a]) => [a, p]));
export const PROVIDERS = Object.keys(PROVIDER_ADAPTERS);

/** Statuses a model row can have. Only "active" rows are used to build chains. */
export const MODEL_STATUSES = ["active", "on_hold", "retired"];

export const DEFAULT_CATALOG_SETTINGS = {
  enabled: true,
  mode: "manual",
  autoEnroll: true,
  enrollGroupByProvider: { codex: "codex_throughput", gemini: "gemini_core", claude: "claude_frontier" },
  scanIntervalHours: 6,
  // AI analysis. trigger: "manual" (only the dashboard button), "new_models"
  // (also when discovery finds a new model) or "schedule" (also every everyHours).
  advisor: { provider: "codex", model: "gpt-6-luna", timeoutSec: 600, trigger: "new_models", everyHours: 24 },
  smokeTest: { timeoutSec: 180, maxAgeHours: 72 },
  protectedModels: [],
  // { "<model id>": ["<agent id>", ...] }: suggestions may never move these agents'
  // first-choice model off it, nor retire, hold or re-rank it. Usage-limit failover
  // still works as normal.
  keepOnModel: {},
  rollout: {
    canaryRuns: 3,
    canaryMaxHours: 24,
    maxSwitchesPerCheck: 3,
    rollbackFailures: 2,
    rollbackWindow: 5,
  },
};

export function catalogSettings(policy) {
  const c = policy?.catalog ?? {};
  return {
    ...DEFAULT_CATALOG_SETTINGS,
    ...c,
    enrollGroupByProvider: { ...DEFAULT_CATALOG_SETTINGS.enrollGroupByProvider, ...(c.enrollGroupByProvider ?? {}) },
    advisor: { ...DEFAULT_CATALOG_SETTINGS.advisor, ...(c.advisor ?? {}) },
    smokeTest: { ...DEFAULT_CATALOG_SETTINGS.smokeTest, ...(c.smokeTest ?? {}) },
    rollout: { ...DEFAULT_CATALOG_SETTINGS.rollout, ...(c.rollout ?? {}) },
    protectedModels: Array.isArray(c.protectedModels) ? c.protectedModels : [],
    keepOnModel: c.keepOnModel && typeof c.keepOnModel === "object" ? c.keepOnModel : {},
  };
}

export function isCatalogPolicy(policy) {
  return Array.isArray(policy?.models) && policy?.roleGroups && typeof policy.roleGroups === "object";
}

export function modelKey(m) {
  return `${m.provider}:${m.id}`;
}

function defaultBuckets(provider, id) {
  if (provider === "codex") return ["codex"];
  if (provider === "gemini") return ["gemini"];
  return /fable/i.test(id) ? ["claude_fable", "claude_all"] : ["claude_all"];
}

/** Build one planner profile from a model row. */
export function profileFromModel(model, tier) {
  const adapterType = PROVIDER_ADAPTERS[model.provider];
  const p = { qualityRank: model.rank, adapterType, model: model.id };
  if (model.provider === "codex") p.modelReasoningEffort = model.effort ?? "high";
  if (model.provider === "claude") p.effort = model.effort ?? "high";
  p.tier = tier;
  p.buckets = Array.isArray(model.buckets) && model.buckets.length ? [...model.buckets] : defaultBuckets(model.provider, model.id);
  if (model.provider === "gemini") p.swarmMode = model.swarmMode ?? "off";
  return p;
}

function rankKeys(groupDef) {
  return Object.keys(groupDef?.ranks ?? {})
    .map(Number)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
}

/** Best active model for (group, rank, provider): group-restricted rows first, then table order. */
export function pickModel(models, group, rank, provider) {
  const candidates = models
    .map((m, index) => ({ m, index }))
    .filter(
      ({ m }) =>
        m.status === "active" &&
        m.provider === provider &&
        Number(m.rank) === rank &&
        (!Array.isArray(m.groups) || m.groups.includes(group)),
    );
  candidates.sort((a, b) => {
    const aFor = Array.isArray(a.m.groups) ? 0 : 1;
    const bFor = Array.isArray(b.m.groups) ? 0 : 1;
    return aFor - bFor || a.index - b.index;
  });
  return candidates[0]?.m ?? null;
}

/**
 * Generate the ordered fallback chain for one agent.
 * A pinned model (agent.pin) goes first; the rest follows the group's provider order per rank.
 */
export function buildChain({ agent, roleGroups, models }) {
  const group = agent.roleGroup;
  const groupDef = roleGroups?.[group];
  if (!groupDef) throw new Error(`Agent "${agent.name}" names unknown role group "${group}"`);

  const chosen = [];
  if (agent.pin) {
    const pinned = models.find((m) => m.id === agent.pin && m.status === "active");
    if (!pinned) throw new Error(`Agent "${agent.name}" is pinned to "${agent.pin}", which is not an active model`);
    chosen.push(pinned);
  }
  for (const rank of rankKeys(groupDef)) {
    for (const provider of groupDef.ranks[String(rank)] ?? []) {
      const m = pickModel(models, group, rank, provider);
      if (m && !chosen.some((c) => c.provider === m.provider && c.id === m.id)) chosen.push(m);
    }
  }
  if (chosen.length === 0) throw new Error(`Role group "${group}" resolves to no active model for "${agent.name}"`);

  const peakRank = chosen[0].rank;
  return chosen.map((m, i) => {
    const tier = i === 0 ? "peak" : Number(m.rank) === Number(peakRank) ? "peer" : "downgrade";
    const profile = profileFromModel(m, tier);
    if (i === 0 && groupDef.softShiftPeak) profile.softShiftToPeer = true;
    const override = agent.overrides?.[m.id];
    return override ? { ...profile, ...override } : profile;
  });
}

/**
 * Which table (models + role groups) applies to an agent. During a rollout,
 * agents not yet let through keep the table from before the change.
 */
export function tableForAgent(policy, agentId, rollout) {
  if (rollout?.before && !Object.hasOwn(rollout.allowed ?? {}, agentId)) {
    return { models: rollout.before.models ?? policy.models, roleGroups: rollout.before.roleGroups ?? policy.roleGroups };
  }
  return { models: policy.models, roleGroups: policy.roleGroups };
}

/**
 * Expand a catalog policy into the legacy shape the planner uses
 * (agents[].profiles). Legacy policies pass through unchanged.
 */
export function expandPolicy(policy, { rollout = null } = {}) {
  if (!isCatalogPolicy(policy)) return policy;
  const agents = (policy.agents ?? []).map((agent) => {
    if (Array.isArray(agent.profiles) && agent.profiles.length > 0 && !agent.roleGroup) return agent;
    if (Array.isArray(agent.profiles) && agent.profiles.length > 0 && agent.explicitProfiles) return agent;
    const table = tableForAgent(policy, agent.id, rollout);
    return { ...agent, profiles: buildChain({ agent, roleGroups: table.roleGroups, models: table.models }) };
  });
  return { ...policy, agents };
}

/** Model ids in an agent's chain, for previews ("gpt-6.3-astra > claude-fable-5-2 > ..."). */
export function chainIds(profiles) {
  return profiles.map((p) => p.model);
}

/**
 * Agents whose generated chain differs between two tables ({ models, roleGroups }).
 * Returns [{ id, name, roleGroup, before: [ids], after: [ids], peakChanged }].
 */
export function affectedAgents(policy, beforeTable, afterTable) {
  if (!isCatalogPolicy(policy)) return [];
  const out = [];
  for (const agent of policy.agents ?? []) {
    if (agent.explicitProfiles || !agent.roleGroup) continue;
    let before;
    let after;
    try {
      before = chainIds(buildChain({ agent, roleGroups: beforeTable.roleGroups ?? policy.roleGroups, models: beforeTable.models }));
    } catch {
      before = [];
    }
    try {
      after = chainIds(buildChain({ agent, roleGroups: afterTable.roleGroups ?? policy.roleGroups, models: afterTable.models }));
    } catch {
      after = [];
    }
    if (before.join("|") !== after.join("|")) {
      out.push({ id: agent.id, name: agent.name, roleGroup: agent.roleGroup, before, after, peakChanged: before[0] !== after[0] });
    }
  }
  return out;
}

/**
 * Hard rules for any change to the model table. Returns a list of problems (empty = OK).
 * - rows are well formed, one row per provider+id
 * - every role group still resolves at every rank it lists
 * - pinned agents' models stay active
 * - protected models are not retired, held or re-ranked
 * - a model becoming active must have passed its smoke test (when smoke results are supplied)
 */
export function validateModelTable(
  policy,
  newModels,
  { oldModels = policy.models, roleGroups = policy.roleGroups, smoke = null, settings = catalogSettings(policy) } = {},
) {
  const errors = [];
  for (const [group, def] of Object.entries(roleGroups ?? {})) {
    for (const [rank, providers] of Object.entries(def?.ranks ?? {})) {
      if (!Array.isArray(providers) || providers.length === 0) errors.push(`Role group "${group}" rank ${rank} lists no providers`);
      else if (providers.some((p) => !PROVIDERS.includes(p))) errors.push(`Role group "${group}" rank ${rank} names an unknown provider`);
      else if (new Set(providers).size !== providers.length) errors.push(`Role group "${group}" rank ${rank} lists a provider twice`);
    }
  }
  const seen = new Set();
  for (const m of newModels) {
    if (!m || typeof m.id !== "string" || !m.id) errors.push("A model row has no id");
    else if (!PROVIDERS.includes(m.provider)) errors.push(`${m.id}: unknown provider "${m.provider}"`);
    else if (!Number.isInteger(Number(m.rank)) || Number(m.rank) < 1) errors.push(`${m.id}: rank must be a whole number >= 1`);
    else if (!MODEL_STATUSES.includes(m.status)) errors.push(`${m.id}: unknown status "${m.status}"`);
    const key = m ? modelKey(m) : "";
    if (seen.has(key)) errors.push(`${m.id}: listed twice`);
    seen.add(key);
  }
  if (errors.length) return errors;

  for (const [group, def] of Object.entries(roleGroups ?? {})) {
    for (const rank of rankKeys(def)) {
      const any = (def.ranks[String(rank)] ?? []).some((p) => pickModel(newModels, group, rank, p));
      if (!any) errors.push(`Role group "${group}" would have no active model at rank ${rank}`);
    }
  }
  for (const agent of policy.agents ?? []) {
    if (agent.pin && !newModels.some((m) => m.id === agent.pin && m.status === "active")) {
      errors.push(`${agent.name} is pinned to ${agent.pin}, which would no longer be active`);
    }
  }
  const oldByKey = new Map((oldModels ?? []).map((m) => [modelKey(m), m]));
  for (const [modelId, agentIds] of Object.entries(settings.keepOnModel)) {
    for (const agentId of agentIds ?? []) {
      const agent = (policy.agents ?? []).find((a) => a.id === agentId);
      if (!agent || agent.explicitProfiles) continue;
      let first = null;
      try {
        first = buildChain({ agent, roleGroups, models: newModels })[0]?.model ?? null;
      } catch {
        first = null;
      }
      if (first !== modelId) errors.push(`${agent.name} must stay on ${modelId} (keepOnModel), but would move to ${first ?? "nothing"}`);
    }
  }
  for (const id of [...settings.protectedModels, ...Object.keys(settings.keepOnModel)]) {
    const before = (oldModels ?? []).find((m) => m.id === id);
    const after = newModels.find((m) => m.id === id);
    if (before && (!after || after.status !== before.status || Number(after.rank) !== Number(before.rank))) {
      errors.push(`${id} is protected and cannot be retired, held or re-ranked`);
    }
  }
  if (smoke) {
    for (const m of newModels) {
      const old = oldByKey.get(modelKey(m));
      const becomesActive = m.status === "active" && (!old || old.status !== "active");
      if (!becomesActive) continue;
      const result = smoke[modelKey(m)];
      if (!result?.ok) errors.push(`${m.id} has not passed its smoke test${result?.detail ? ` (${result.detail})` : ""}`);
    }
  }
  return errors;
}

/**
 * Apply a list of changes to a model table (pure).
 * change: { op: "add"|"retire"|"rerank"|"hold"|"activate", provider, model, rank?, effort?, groups?, note? }
 */
export function applyChanges(models, changes) {
  const next = models.map((m) => ({ ...m }));
  for (const c of changes ?? []) {
    if (GROUP_OPS.includes(c.op)) continue;
    const idx = next.findIndex((m) => m.provider === c.provider && m.id === c.model);
    if (c.op === "add") {
      const row = {
        id: c.model,
        provider: c.provider,
        rank: Number(c.rank),
        status: "active",
        ...(c.effort ? { effort: c.effort } : {}),
        ...(Array.isArray(c.groups) && c.groups.length ? { groups: c.groups } : {}),
        ...(c.note ? { note: c.note } : {}),
      };
      if (idx >= 0) next[idx] = { ...next[idx], ...row };
      else {
        // Insert before existing rows of the same provider+rank so a new model is preferred.
        const at = next.findIndex((m) => m.provider === row.provider && Number(m.rank) === row.rank && !m.groups);
        if (at >= 0) next.splice(at, 0, row);
        else next.push(row);
      }
    } else if (idx < 0) {
      throw new Error(`Change "${c.op}" names ${c.provider}:${c.model}, which is not in the table`);
    } else if (c.op === "retire") {
      next[idx].status = "retired";
    } else if (c.op === "hold") {
      next[idx].status = "on_hold";
    } else if (c.op === "activate") {
      next[idx].status = "active";
    } else if (c.op === "rerank") {
      next[idx].rank = Number(c.rank);
    } else {
      throw new Error(`Unknown change op "${c.op}"`);
    }
  }
  return next;
}

/**
 * Apply fallback-strategy changes to role groups (pure).
 * change: { op: "set_group_order", group, rank, providers: ["codex","gemini","claude"] }
 */
export function applyGroupChanges(roleGroups, changes) {
  const next = JSON.parse(JSON.stringify(roleGroups ?? {}));
  for (const c of changes ?? []) {
    if (c.op !== "set_group_order") continue;
    if (!next[c.group]) throw new Error(`Unknown role group "${c.group}"`);
    next[c.group].ranks = { ...next[c.group].ranks, [String(c.rank)]: [...c.providers] };
  }
  return next;
}

export const MODEL_OPS = ["add", "retire", "rerank", "hold", "activate"];
export const GROUP_OPS = ["set_group_order"];

// ---------------------------------------------------------------------------
// Migration from the legacy per-agent profile lists
// ---------------------------------------------------------------------------

function stripProfile(p) {
  return JSON.stringify(Object.keys(p).sort().map((k) => [k, p[k]]));
}

/**
 * Convert a legacy policy (explicit profiles per agent) into catalog form and
 * prove every agent's generated chain equals its old one. Agents that cannot be
 * reproduced keep their explicit profiles (`explicitProfiles: true`).
 * Returns { policy, mismatches: [names] }.
 */
export function migrateLegacyPolicy(legacy) {
  if (isCatalogPolicy(legacy)) return { policy: legacy, mismatches: [] };
  const agents = legacy.agents ?? [];

  // 1. Model table: one row per provider+model, in first-seen order.
  const rows = new Map();
  const usedBy = new Map();
  for (const a of agents) {
    for (const p of a.profiles ?? []) {
      const provider = ADAPTER_PROVIDERS[p.adapterType];
      if (!provider) continue;
      const key = `${provider}:${p.model}`;
      if (!rows.has(key)) {
        const row = { id: p.model, provider, rank: p.qualityRank ?? 1, status: "active" };
        if (provider === "codex" && p.modelReasoningEffort && p.modelReasoningEffort !== "high") row.effort = p.modelReasoningEffort;
        if (provider === "claude" && p.effort && p.effort !== "high") row.effort = p.effort;
        if (Array.isArray(p.buckets) && JSON.stringify(p.buckets) !== JSON.stringify(defaultBuckets(provider, p.model))) {
          row.buckets = [...p.buckets];
        }
        rows.set(key, row);
      }
      if (!usedBy.has(key)) usedBy.set(key, new Set());
      usedBy.get(key).add(a.roleGroup);
    }
  }
  // Where several models share provider+rank, restrict the less widely used ones to their groups.
  const byProviderRank = new Map();
  for (const [key, row] of rows) {
    const k = `${row.provider}:${row.rank}`;
    if (!byProviderRank.has(k)) byProviderRank.set(k, []);
    byProviderRank.get(k).push(key);
  }
  for (const keys of byProviderRank.values()) {
    if (keys.length < 2) continue;
    const widest = keys.reduce((best, k) => (usedBy.get(k).size > usedBy.get(best).size ? k : best), keys[0]);
    for (const k of keys) {
      if (k !== widest) rows.get(k).groups = [...usedBy.get(k)].sort();
    }
  }
  // Readable order: by rank, then provider; stable, so same provider+rank keeps first-seen order.
  const providerOrder = (p) => PROVIDERS.indexOf(p);
  const models = [...rows.values()].sort((x, y) => x.rank - y.rank || providerOrder(x.provider) - providerOrder(y.provider));

  // 2. Role groups from the first agent of each group.
  const roleGroups = {};
  for (const a of agents) {
    if (!a.roleGroup || roleGroups[a.roleGroup]) continue;
    const ranks = {};
    for (const p of a.profiles ?? []) {
      const provider = ADAPTER_PROVIDERS[p.adapterType];
      const r = String(p.qualityRank ?? 1);
      if (!ranks[r]) ranks[r] = [];
      if (provider && !ranks[r].includes(provider)) ranks[r].push(provider);
    }
    const groupAgents = agents.filter((x) => x.roleGroup === a.roleGroup);
    const softShiftPeak = groupAgents.every((x) => x.profiles?.[0]?.softShiftToPeer === true);
    roleGroups[a.roleGroup] = { ranks, ...(softShiftPeak ? { softShiftPeak: true } : {}) };
  }

  // 3. Agents: name their group; per-model differences become overrides.
  const mismatches = [];
  const newAgents = agents.map((a) => {
    const base = { id: a.id, name: a.name, roleGroup: a.roleGroup };
    let generated;
    try {
      generated = buildChain({ agent: base, roleGroups, models });
    } catch {
      generated = null;
    }
    const legacyProfiles = a.profiles ?? [];
    if (generated && generated.length === legacyProfiles.length && generated.every((g, i) => g.model === legacyProfiles[i].model && g.adapterType === legacyProfiles[i].adapterType)) {
      const overrides = {};
      legacyProfiles.forEach((lp, i) => {
        const g = generated[i];
        const diff = {};
        for (const k of new Set([...Object.keys(lp), ...Object.keys(g)])) {
          if (JSON.stringify(lp[k]) !== JSON.stringify(g[k])) diff[k] = lp[k];
        }
        if (Object.keys(diff).length) overrides[lp.model] = diff;
      });
      const agent = Object.keys(overrides).length ? { ...base, overrides } : base;
      const check = buildChain({ agent, roleGroups, models });
      if (check.length === legacyProfiles.length && check.every((c, i) => stripProfile(c) === stripProfile(legacyProfiles[i]))) {
        return agent;
      }
    }
    mismatches.push(a.name);
    return { ...base, explicitProfiles: true, profiles: legacyProfiles };
  });

  const { agents: _drop, ...rest } = legacy;
  return {
    policy: { ...rest, catalog: { mode: "manual" }, models, roleGroups, agents: newAgents },
    mismatches,
  };
}

/** True when every agent's generated chain equals its legacy chain exactly. */
export function chainsEqual(legacy, catalog) {
  const expanded = expandPolicy(catalog);
  const byId = new Map(expanded.agents.map((a) => [a.id, a]));
  const diffs = [];
  for (const a of legacy.agents ?? []) {
    const b = byId.get(a.id);
    const ok =
      b &&
      b.profiles.length === a.profiles.length &&
      b.profiles.every((p, i) => stripProfile(p) === stripProfile(a.profiles[i]));
    if (!ok) diffs.push(a.name);
  }
  return { equal: diffs.length === 0, diffs };
}
