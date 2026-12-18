/**
 * Catalog automation around the models table (src/catalog.js):
 *  - discovery: which models each Paperclip adapter offers; flags new / gone ones
 *  - smoke test: a tiny prompt through the real CLI before a model may enter the table
 *  - AI analysis: a cheap model suggests table and fallback-strategy changes
 *  - suggestions: pending until approved (manual mode) or applied (auto mode, table-only)
 *  - rollout: canary per role group, capped switches per check, idle agents only,
 *    automatic rollback + "on hold" when the failure rate rises
 *  - auto-enrol of Paperclip agents the policy does not cover
 *  - audit log, undo, off switch
 * All state lives under `catalog` in quota-router-state.json.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ADAPTER_PROVIDERS,
  DEFAULT_CATALOG_SETTINGS,
  GROUP_OPS,
  MODEL_OPS,
  PROVIDER_ADAPTERS,
  PROVIDERS,
  affectedAgents,
  applyChanges,
  applyGroupChanges,
  buildChain,
  catalogSettings,
  isCatalogPolicy,
  modelKey,
  validateModelTable,
} from "./catalog.js";
import { mergeModelLists, readProviderModelLists } from "./provider-sources.js";
import { applyConfig } from "./config-edit.js";

/** Bumped when discovery gains a source; the first scan after a bump only records a baseline. */
export const DISCOVERY_SOURCES_VERSION = 2;

const HOUR = 3600_000;
const QUOTA_RE = /quota|429|rate[_\s-]?limit|resource[_\s]exhausted|usage[_\s]+limit|limit[_\s]+reached|too\s+many\s+requests/i;
const MAX_AUDIT = 50;
const MAX_SUGGESTIONS = 20;
const MAX_ADVISOR_RUNS = 30;

export function emptyCatalogState() {
  return {
    seen: null,
    scannedAt: null,
    available: {},
    newModels: [],
    goneModels: [],
    notListed: [],
    smoke: {},
    suggestions: [],
    rollout: null,
    audit: [],
    advisorRuns: [],
    lastAdvisorAt: null,
    advisedKeys: [],
    lastError: null,
  };
}

export function normalizeCatalogState(state) {
  return { ...emptyCatalogState(), ...(state ?? {}) };
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function pushCapped(list, item, cap) {
  const next = [...(list ?? []), item];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

// ---------------------------------------------------------------------------
// Policy persistence (atomic write + timestamped backup)
// ---------------------------------------------------------------------------

export async function savePolicy(policy, policyPath, { keepBackups = 30 } = {}) {
  const dir = path.dirname(policyPath);
  const backups = path.join(dir, "backups");
  await fs.mkdir(backups, { recursive: true });
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await fs.copyFile(policyPath, path.join(backups, `policy-${stamp}.json`));
    const files = (await fs.readdir(backups)).filter((f) => /^policy-.*\.json$/.test(f)).sort();
    for (const f of files.slice(0, Math.max(0, files.length - keepBackups))) {
      await fs.rm(path.join(backups, f), { force: true });
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const tmp = `${policyPath}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(policy, null, 2)}\n`, "utf8");
  await fs.rename(tmp, policyPath);
}

// ---------------------------------------------------------------------------
// CLI runner
// ---------------------------------------------------------------------------

export function runCli(command, args, { input = null, timeoutMs = 180_000, cwd = os.tmpdir() } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    let child;
    try {
      child = spawn(command, args, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: -1, stdout, stderr: String(err?.message ?? err), timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill();
      resolve({ code: -1, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${err.message}`, timedOut: false });
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut: false });
    });
    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** Codex prints "tokens used\n12,345" at the end of exec runs. */
export function parseCodexTokens(text) {
  const m = /tokens used\s*\n?\s*([\d,]+)/i.exec(text ?? "");
  return m ? Number(m[1].replace(/,/g, "")) : null;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

export async function discoverModels({
  baseUrl,
  companyId,
  commands = {},
  fetchImpl = fetch,
  providerLists = readProviderModelLists,
}) {
  const available = {};
  const errors = [];
  for (const provider of PROVIDERS) {
    const adapter = PROVIDER_ADAPTERS[provider];
    try {
      const res = await fetchImpl(`${baseUrl}/api/companies/${companyId}/adapters/${adapter}/models`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      available[provider] = (Array.isArray(body) ? body : [])
        .map((m) => (typeof m === "string" ? m : m?.id))
        .filter((id) => typeof id === "string" && id && id !== "auto");
    } catch (err) {
      errors.push(`${provider} (Paperclip): ${err?.message ?? err}`);
    }
  }
  // Second source: the providers themselves (no tokens), so new releases show up
  // before Paperclip lists them.
  let provider = { lists: {}, errors: [], codexCacheAt: null, codexEfforts: null };
  try {
    provider = await providerLists({ commands });
  } catch (err) {
    provider.errors.push(String(err?.message ?? err));
  }
  const merged = mergeModelLists(available, provider.lists);
  return {
    available: merged.available,
    providerOnly: merged.providerOnly,
    errors: [...errors, ...provider.errors],
    codexCacheAt: provider.codexCacheAt,
    codexEfforts: provider.codexEfforts ?? null,
  };
}

/** Apply a discovery result to the catalog state. Returns { catalog, fresh, gone }. */
export function recordDiscovery(catalog, found, models, nowMs = Date.now()) {
  // A new source means many "new" ids at once: record a baseline instead of flagging them.
  const baseline = catalog.sourcesVersion !== DISCOVERY_SOURCES_VERSION;
  const diff = diffDiscovery({ seen: baseline ? null : catalog.seen, available: found.available, models });
  const advised = new Set(catalog.advisedKeys ?? []);
  const fresh = diff.newModels.filter((m) => !advised.has(`${m.provider}:${m.id}`));
  const next = {
    ...catalog,
    sourcesVersion: DISCOVERY_SOURCES_VERSION,
    seen: { ...(baseline ? {} : (catalog.seen ?? {})), ...found.available },
    available: found.available,
    providerOnly: found.providerOnly ?? [],
    codexCacheAt: found.codexCacheAt ?? null,
    // Keep the last good effort list when the Codex cache could not be read this time.
    codexEfforts: found.codexEfforts ?? catalog.codexEfforts ?? {},
    scannedAt: new Date(nowMs).toISOString(),
    newModels: [...(catalog.newModels ?? []).filter((m) => !advised.has(`${m.provider}:${m.id}`)), ...fresh].filter(
      (m, i, arr) => arr.findIndex((x) => x.provider === m.provider && x.id === m.id) === i,
    ),
    goneModels: diff.goneModels,
    notListed: diff.notListed,
    lastError: found.errors?.length ? `discovery: ${found.errors.join("; ")}` : catalog.lastError,
  };
  return { catalog: next, fresh, gone: diff.goneModels, baseline };
}

/**
 * Compare a discovery result with what was seen before and with the table.
 * The first scan only records what exists (nothing counts as "new").
 */
export function diffDiscovery({ seen, available, models }) {
  const newModels = [];
  const goneModels = [];
  const notListed = [];
  for (const provider of PROVIDERS) {
    const now = available[provider];
    if (!Array.isArray(now)) continue;
    const before = seen?.[provider];
    if (Array.isArray(before)) {
      for (const id of now) if (!before.includes(id)) newModels.push({ provider, id });
      for (const id of before) if (!now.includes(id)) goneModels.push({ provider, id });
    }
    for (const m of models ?? []) {
      if (m.provider === provider && m.status === "active" && !now.includes(m.id)) notListed.push({ provider, id: m.id });
    }
  }
  return { newModels, goneModels, notListed };
}

// ---------------------------------------------------------------------------
// Smoke test
// ---------------------------------------------------------------------------

const SMOKE_PROMPT = "Reply with exactly: OK";

export function smokeCommand({ provider, model, commands, timeoutSec }) {
  if (provider === "codex") {
    return {
      command: commands.codex,
      args: ["exec", "-m", model, "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only", "-"],
      input: SMOKE_PROMPT,
    };
  }
  if (provider === "claude") {
    return { command: commands.claude, args: ["-p", SMOKE_PROMPT, "--model", model, "--output-format", "text"], input: null };
  }
  if (provider === "gemini") {
    return {
      command: commands.agy,
      args: ["--print", SMOKE_PROMPT, "--model", model, "--print-timeout", `${Math.max(30, timeoutSec - 15)}s`],
      input: null,
    };
  }
  throw new Error(`No smoke test for provider "${provider}"`);
}

export async function smokeTestModel({ provider, model, commands, timeoutSec = 180, run = runCli, nowMs = Date.now() }) {
  let cmd;
  try {
    cmd = smokeCommand({ provider, model, commands, timeoutSec });
  } catch (err) {
    return { ok: false, at: iso(nowMs), detail: err.message, tokens: null };
  }
  const res = await run(cmd.command, cmd.args, { input: cmd.input, timeoutMs: timeoutSec * 1000 });
  const tokens = provider === "codex" ? parseCodexTokens(`${res.stdout}\n${res.stderr}`) : null;
  const replied = /\bOK\b/.test(res.stdout ?? "");
  const ok = res.code === 0 && replied;
  const detail = ok
    ? "replied OK"
    : res.timedOut
      ? `no reply within ${timeoutSec}s`
      : `exit ${res.code}${replied ? "" : ", no OK in reply"}: ${String(res.stderr || res.stdout).trim().split(/\r?\n/).slice(-1)[0]?.slice(0, 160) ?? ""}`;
  return { ok, at: iso(nowMs), detail, tokens };
}

function smokeFresh(result, settings, nowMs) {
  if (!result?.ok) return false;
  const at = Date.parse(result.at);
  return Number.isFinite(at) && nowMs - at <= settings.smokeTest.maxAgeHours * HOUR;
}

// ---------------------------------------------------------------------------
// Run statistics
// ---------------------------------------------------------------------------

function runTime(r) {
  const t = Date.parse(r.finishedAt ?? r.updatedAt ?? r.createdAt ?? "");
  return Number.isFinite(t) ? t : null;
}

function isFailure(r) {
  return r.status === "failed" || r.status === "timed_out";
}

function isQuotaFailure(r) {
  return QUOTA_RE.test(`${r.errorCode ?? ""} ${r.error ?? ""}`);
}

/** Per current model: runs, failures (non-quota), quota failures over the supplied runs. */
export function modelRunStats(runs, agentsById) {
  const stats = {};
  for (const r of runs ?? []) {
    if (!r || r.status === "cancelled" || r.status === "queued" || r.status === "running") continue;
    const agent = agentsById.get(r.agentId);
    const model = agent?.adapterConfig?.model;
    const provider = ADAPTER_PROVIDERS[agent?.adapterType];
    if (!model || !provider) continue;
    const key = `${provider}:${model}`;
    const s = (stats[key] ??= { runs: 0, failed: 0, quotaFailed: 0 });
    s.runs += 1;
    if (isFailure(r)) {
      if (isQuotaFailure(r)) s.quotaFailed += 1;
      else s.failed += 1;
    }
  }
  return stats;
}

// ---------------------------------------------------------------------------
// AI analysis
// ---------------------------------------------------------------------------

export const ADVISOR_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "changes"],
  properties: {
    summary: { type: "string" },
    changes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["op", "provider", "model", "rank", "group", "providers", "reason"],
        properties: {
          op: { type: "string", enum: [...MODEL_OPS, ...GROUP_OPS] },
          provider: { type: "string", enum: [...PROVIDERS, ""] },
          model: { type: "string" },
          rank: { type: "integer" },
          group: { type: "string" },
          providers: { type: "array", items: { type: "string", enum: PROVIDERS } },
          reason: { type: "string" },
        },
      },
    },
  },
};

export function buildAdvisorPrompt({ policy, available, newModels, stats, quotas }) {
  const table = policy.models.map((m) => ({
    provider: m.provider,
    id: m.id,
    rank: m.rank,
    status: m.status,
    ...(m.groups ? { onlyForGroups: m.groups } : {}),
  }));
  const groups = Object.fromEntries(
    Object.entries(policy.roleGroups).map(([g, def]) => [
      g,
      { ranks: def.ranks, agents: policy.agents.filter((a) => a.roleGroup === g).map((a) => a.name) },
    ]),
  );
  const usage = Object.fromEntries(
    Object.entries(quotas ?? {}).map(([k, q]) => [
      k,
      { usedPct: q?.worstUsedPct ?? null, windows: (q?.windows ?? []).map((w) => `${w.key} ${w.usedPct ?? "?"}%`), plan: q?.planType ?? null },
    ]),
  );
  return [
    "You maintain the model ranking table for an AI agent team managed by Paperclip.",
    "Providers: claude (Claude Code, buckets claude_all + per-model limits), codex (ChatGPT/Codex), gemini (Antigravity).",
    "Each agent belongs to a role group. A group lists, per quality rank (1 = best), the order of providers to try.",
    "Each agent's fallback chain = for each rank, for each provider in the group's order, the best active model of that provider at that rank.",
    "",
    "Your job: suggest changes ONLY when there is a clear reason.",
    "- Place genuinely new, better models (from the available list) into the table with an 'add' at the right rank.",
    "- 'retire' models that are superseded or no longer available; 'rerank' when a model is clearly mis-ranked.",
    "- 'set_group_order' to change a group's provider order at one rank when usage limits or failure rates show a better fallback strategy.",
    "- Never touch models of other families than the provider (e.g. no claude-* under gemini).",
    "- Ignore low/medium effort variants unless the table already uses that family at that effort.",
    "- Return an empty changes list if nothing should change.",
    "Always write the summary (2-4 plain sentences): what you looked at, what you concluded and why, even when changes is empty.",
    "For unused fields use: provider \"\", model \"\", rank 0, group \"\", providers [].",
    "",
    `Current table: ${JSON.stringify(table)}`,
    `Role groups: ${JSON.stringify(groups)}`,
    `Models each adapter offers now: ${JSON.stringify(available ?? {})}`,
    `Newly appeared since last scan: ${JSON.stringify(newModels ?? [])}`,
    `Recent run stats per model (runs, non-quota failures, quota failures): ${JSON.stringify(stats ?? {})}`,
    `Subscription usage right now: ${JSON.stringify(usage)}`,
  ].join("\n");
}

/** Rough token estimate for one analysis run (prompt chars / 4 + fixed overhead). */
export function estimateAdvisorTokens(prompt, history = []) {
  const actual = history.filter((r) => typeof r.tokens === "number").map((r) => r.tokens);
  if (actual.length > 0) return Math.round(actual.slice(-5).reduce((a, b) => a + b, 0) / Math.min(5, actual.length));
  return Math.round((prompt?.length ?? 0) / 4) + 9000;
}

/** Turn advisor output into well-formed change objects; drop anything malformed. */
export function normalizeAdvisorChanges(changes) {
  const out = [];
  for (const c of changes ?? []) {
    if (!c || typeof c !== "object") continue;
    if (GROUP_OPS.includes(c.op)) {
      const providers = Array.isArray(c.providers) ? c.providers.filter((p) => PROVIDERS.includes(p)) : [];
      if (c.group && Number(c.rank) >= 1 && providers.length) {
        out.push({ op: c.op, group: c.group, rank: Number(c.rank), providers, reason: String(c.reason ?? "") });
      }
    } else if (MODEL_OPS.includes(c.op) && PROVIDERS.includes(c.provider) && c.model) {
      const change = { op: c.op, provider: c.provider, model: String(c.model), reason: String(c.reason ?? "") };
      if (c.op === "add" || c.op === "rerank") {
        if (!(Number(c.rank) >= 1)) continue;
        change.rank = Number(c.rank);
      }
      out.push(change);
    }
  }
  return out;
}

export const ADVISOR_PROVIDERS = ["codex", "claude", "gemini"];

/**
 * The advisor schema for one provider. Gemini's function-calling schema rejects
 * an empty string in an enum, so there `provider` is a free string (described
 * instead); normalizeAdvisorChanges validates it either way.
 */
export function advisorSchemaFor(provider) {
  if (provider !== "gemini") return ADVISOR_SCHEMA;
  const items = ADVISOR_SCHEMA.properties.changes.items;
  return {
    ...ADVISOR_SCHEMA,
    properties: {
      ...ADVISOR_SCHEMA.properties,
      changes: {
        ...ADVISOR_SCHEMA.properties.changes,
        items: {
          ...items,
          properties: {
            ...items.properties,
            provider: { type: "string", description: `One of ${PROVIDERS.join(", ")}, or "" for role-group changes` },
          },
        },
      },
    },
  };
}

/**
 * Antigravity's `--print` runs a full agent: left alone it web-searches every
 * model name in the prompt (18 searches, ~5 minutes, 100k+ tokens in one run)
 * and overruns the time limit. runAdvisor writes this custom agent into the
 * run's own folder and selects it with `--agent`, so the model answers from the
 * prompt alone. `finish` is the one tool kept: Antigravity returns the
 * schema-checked JSON through it.
 */
export const AGY_ADVISOR_AGENT = "quota-router-advisor";
export const AGY_ADVISOR_AGENT_FILE = [
  "---",
  `name: ${AGY_ADVISOR_AGENT}`,
  "description: Quota router AI analysis. Answers from the prompt alone, with no tools.",
  "excludeDefaultComponents: true",
  "tools:",
  "  - finish",
  "mainAgent: true",
  "subagent: false",
  "---",
  "",
  "Answer only from the information in the user's message. You have no tools to look anything up.",
  "",
].join("\n");

/**
 * The CLI call for one AI analysis on the chosen provider and model. Every
 * provider returns schema-checked JSON: Codex writes it to a file, Claude Code
 * and Antigravity print it as `structured_output` with `--output-format json`.
 */
export function advisorCommand({ provider, model, commands, prompt, schemaPath, outPath, timeoutSec }) {
  if (provider === "codex") {
    return {
      command: commands.codex,
      args: ["exec", "-m", model, "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only", "--output-schema", schemaPath, "-o", outPath, "-"],
      input: prompt,
    };
  }
  const schema = JSON.stringify(advisorSchemaFor(provider));
  if (provider === "claude") {
    return {
      command: commands.claude,
      args: ["-p", "--model", model, "--output-format", "json", "--json-schema", schema, "--tools", "", "--no-session-persistence"],
      input: prompt,
    };
  }
  if (provider === "gemini") {
    return {
      command: commands.agy,
      args: ["--print", prompt, "--agent", AGY_ADVISOR_AGENT, "--model", model, "--output-format", "json", "--json-schema", schema, "--print-timeout", `${Math.max(60, timeoutSec - 15)}s`],
      input: null,
    };
  }
  throw new Error(`AI analysis supports ${ADVISOR_PROVIDERS.join(", ")} (got "${provider}")`);
}

/** Pull the structured result and token count out of Claude Code / Antigravity JSON output. */
export function parseStructuredCliOutput(stdout) {
  const text = String(stdout ?? "").trim();
  const start = text.indexOf("{");
  if (start < 0) throw new Error("no JSON in output");
  const out = JSON.parse(text.slice(start));
  if (out.is_error || (out.status && out.status !== "SUCCESS")) {
    throw new Error(String(out.result ?? out.error ?? out.status ?? "model reported an error").slice(0, 200));
  }
  let data = out.structured_output;
  if (!data) {
    const body = out.result ?? out.response;
    data = typeof body === "string" ? JSON.parse(body) : body;
  }
  const u = out.usage ?? {};
  const tokens =
    typeof u.total_tokens === "number"
      ? u.total_tokens
      : ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"].reduce((n, k) => n + (Number(u[k]) || 0), 0) || null;
  return { data, tokens };
}

export async function runAdvisor({ prompt, settings, commands, run = runCli, nowMs = Date.now() }) {
  const advisor = settings.advisor;
  const provider = advisor.provider ?? "codex";
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quota-router-advisor-"));
  const schemaPath = path.join(dir, "schema.json");
  const outPath = path.join(dir, "out.json");
  const timeoutSec = advisor.timeoutSec ?? DEFAULT_CATALOG_SETTINGS.advisor.timeoutSec;
  try {
    let cmd;
    try {
      cmd = advisorCommand({ provider, model: advisor.model, commands, prompt, schemaPath, outPath, timeoutSec });
    } catch (err) {
      return { ok: false, error: err.message, tokens: null };
    }
    if (!cmd.command) return { ok: false, error: `no ${provider} CLI path configured (policy.commands)`, tokens: null };
    if (provider === "codex") await fs.writeFile(schemaPath, JSON.stringify(ADVISOR_SCHEMA), "utf8");
    if (provider === "gemini") {
      const agentsDir = path.join(dir, ".agents", "agents");
      await fs.mkdir(agentsDir, { recursive: true });
      await fs.writeFile(path.join(agentsDir, `${AGY_ADVISOR_AGENT}.md`), AGY_ADVISOR_AGENT_FILE, "utf8");
    }
    const res = await run(cmd.command, cmd.args, { input: cmd.input, timeoutMs: timeoutSec * 1000, cwd: dir });
    let tokens = provider === "codex" ? parseCodexTokens(`${res.stdout}\n${res.stderr}`) : null;
    if (res.code !== 0) {
      const last = String(res.stderr || res.stdout).trim().split(/\r?\n/).slice(-1)[0]?.slice(0, 160) ?? "";
      return { ok: false, error: res.timedOut ? "AI analysis timed out" : `${provider} exited ${res.code}${last ? `: ${last}` : ""}`, tokens };
    }
    let parsed;
    if (provider === "codex") {
      parsed = JSON.parse(await fs.readFile(outPath, "utf8"));
    } else {
      const out = parseStructuredCliOutput(res.stdout);
      parsed = out.data;
      tokens = out.tokens;
    }
    return {
      ok: true,
      at: iso(nowMs),
      summary: String(parsed?.summary ?? ""),
      changes: normalizeAdvisorChanges(parsed?.changes),
      tokens,
    };
  } catch (err) {
    return { ok: false, error: `AI analysis output unreadable: ${err?.message ?? err}`, tokens: null };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

/** Models a change list would make newly active (need a fresh smoke test). */
export function modelsNeedingSmoke(models, changes) {
  const after = applyChanges(models, changes.filter((c) => MODEL_OPS.includes(c.op)));
  const before = new Map(models.map((m) => [modelKey(m), m]));
  return after.filter((m) => m.status === "active" && before.get(modelKey(m))?.status !== "active");
}

/**
 * Build a suggestion record: the resulting table, hard-rule check and the
 * agents whose chains would change.
 */
export function buildSuggestion({ policy, changes, source, summary, catalog, nowMs = Date.now() }) {
  const settings = catalogSettings(policy);
  const modelChanges = changes.filter((c) => MODEL_OPS.includes(c.op));
  const groupChanges = changes.filter((c) => GROUP_OPS.includes(c.op));
  let afterModels = policy.models;
  let afterGroups = policy.roleGroups;
  const errors = [];
  try {
    afterModels = applyChanges(policy.models, modelChanges);
    afterGroups = applyGroupChanges(policy.roleGroups, groupChanges);
  } catch (err) {
    errors.push(err.message);
  }
  const smoke = Object.fromEntries(
    Object.entries(catalog.smoke ?? {}).map(([k, v]) => [k, smokeFresh(v, settings, nowMs) ? v : { ...v, ok: false, detail: v?.ok ? "smoke test too old" : v?.detail }]),
  );
  if (!errors.length) {
    errors.push(...validateModelTable(policy, afterModels, { oldModels: policy.models, roleGroups: afterGroups, smoke, settings }));
  }
  const affected = errors.length
    ? []
    : affectedAgents(policy, { models: policy.models, roleGroups: policy.roleGroups }, { models: afterModels, roleGroups: afterGroups })
        .sort((x, y) => Number(y.peakChanged) - Number(x.peakChanged));
  return {
    id: randomUUID(),
    createdAt: iso(nowMs),
    source,
    summary,
    changes,
    needsApproval: groupChanges.length > 0,
    after: { models: afterModels, roleGroups: afterGroups },
    errors,
    valid: errors.length === 0 && changes.length > 0,
    affected,
    status: "pending",
  };
}

// ---------------------------------------------------------------------------
// Rollout
// ---------------------------------------------------------------------------

export function startRollout({ policy, suggestion, nowMs = Date.now() }) {
  const affected = affectedAgents(
    policy,
    { models: policy.models, roleGroups: policy.roleGroups },
    { models: suggestion.after.models, roleGroups: suggestion.after.roleGroups },
  );
  return {
    id: randomUUID(),
    suggestionId: suggestion.id,
    summary: suggestion.summary,
    startedAt: iso(nowMs),
    before: { models: policy.models, roleGroups: policy.roleGroups },
    affected: affected.map((a) => ({ id: a.id, name: a.name, roleGroup: a.roleGroup })),
    phase: affected.length ? "canary" : "done",
    canaries: [],
    allowed: {},
  };
}

function agentHealth(runs, agentId, sinceMs, windowSize) {
  const mine = (runs ?? [])
    .filter((r) => r.agentId === agentId && !["cancelled", "queued", "running"].includes(r.status))
    .filter((r) => (runTime(r) ?? 0) >= sinceMs)
    .sort((a, b) => (runTime(b) ?? 0) - (runTime(a) ?? 0));
  const recent = mine.slice(0, windowSize);
  return {
    succeeded: mine.filter((r) => r.status === "succeeded").length,
    failedRecent: recent.filter((r) => isFailure(r) && !isQuotaFailure(r)).length,
  };
}

/**
 * Move a rollout forward one check. Returns { rollout, outcome, events }.
 * outcome: "continue" | "complete" | "rollback"
 */
export function advanceRollout({ rollout, agentsById, runs, settings, nowMs = Date.now(), promote = false }) {
  const cfg = settings.rollout;
  const r = { ...rollout, allowed: { ...rollout.allowed }, canaries: [...rollout.canaries] };
  const events = [];

  // 1. Rollback check on every agent already moved.
  for (const [agentId, allowedAt] of Object.entries(r.allowed)) {
    const h = agentHealth(runs, agentId, Date.parse(allowedAt), cfg.rollbackWindow);
    if (h.failedRecent >= cfg.rollbackFailures) {
      const name = r.affected.find((a) => a.id === agentId)?.name ?? agentId;
      return { rollout: r, outcome: "rollback", events: [`${name} failed ${h.failedRecent} of its last ${cfg.rollbackWindow} runs after the change`] };
    }
  }

  const isIdle = (id) => (agentsById.get(id)?.status ?? "idle") !== "running";
  let budget = cfg.maxSwitchesPerCheck;
  const allow = (a) => {
    r.allowed[a.id] = iso(nowMs);
    budget -= 1;
    events.push(`let ${a.name} use the new table`);
  };

  if (promote && r.phase === "canary") {
    r.phase = "rolling";
    events.push("canary phase skipped by request");
  }

  // 2. Canary: one idle agent per affected role group.
  if (r.phase === "canary") {
    const groups = [...new Set(r.affected.map((a) => a.roleGroup))];
    for (const g of groups) {
      if (budget <= 0) break;
      if (r.canaries.some((id) => r.affected.find((a) => a.id === id)?.roleGroup === g)) continue;
      const pick = r.affected.find((a) => a.roleGroup === g && isIdle(a.id));
      if (pick) {
        r.canaries.push(pick.id);
        allow(pick);
      }
    }
    const allGroupsHaveCanary = groups.every((g) => r.canaries.some((id) => r.affected.find((a) => a.id === id)?.roleGroup === g));
    const canariesPassed = r.canaries.every((id) => {
      const since = Date.parse(r.allowed[id]);
      const h = agentHealth(runs, id, since, cfg.rollbackWindow);
      return h.succeeded >= cfg.canaryRuns || (nowMs - since >= cfg.canaryMaxHours * HOUR && h.failedRecent === 0);
    });
    if (allGroupsHaveCanary && canariesPassed) {
      r.phase = "rolling";
      events.push("canary agents passed; rolling out to the rest");
    }
  }

  // 3. Rolling: a few idle agents per check.
  if (r.phase === "rolling") {
    for (const a of r.affected) {
      if (budget <= 0) break;
      if (Object.hasOwn(r.allowed, a.id) || !isIdle(a.id)) continue;
      allow(a);
    }
    if (r.affected.every((a) => Object.hasOwn(r.allowed, a.id))) {
      return { rollout: { ...r, phase: "done" }, outcome: "complete", events: [...events, "all affected agents moved"] };
    }
  }
  if (r.phase === "done") return { rollout: r, outcome: "complete", events };
  return { rollout: r, outcome: "continue", events };
}

/** Table to restore on rollback: the old table, with models the change activated put on hold. */
export function rollbackTable(rollout, currentModels) {
  const beforeKeys = new Map(rollout.before.models.map((m) => [modelKey(m), m]));
  const held = currentModels
    .filter((m) => m.status === "active" && beforeKeys.get(modelKey(m))?.status !== "active")
    .map((m) => modelKey(m));
  const models = rollout.before.models.map((m) => (held.includes(modelKey(m)) ? { ...m, status: "on_hold" } : { ...m }));
  for (const m of currentModels) {
    if (held.includes(modelKey(m)) && !beforeKeys.has(modelKey(m))) models.push({ ...m, status: "on_hold" });
  }
  return { models, roleGroups: rollout.before.roleGroups, held };
}

// ---------------------------------------------------------------------------
// Auto-enrol
// ---------------------------------------------------------------------------

/**
 * Add Paperclip agents the policy does not cover. Each keeps its current model
 * (pinned when that is not already its group's first choice).
 */
export function enrollUnmanaged({ policy, agents, nowMs = Date.now() }) {
  const settings = catalogSettings(policy);
  const managed = new Set((policy.agents ?? []).map((a) => a.id));
  const added = [];
  const skipped = [];
  const newAgents = [...policy.agents];
  for (const agent of agents ?? []) {
    if (!agent || managed.has(agent.id) || agent.status === "terminated") continue;
    const provider = ADAPTER_PROVIDERS[agent.adapterType];
    const current = agent.adapterConfig?.model;
    if (!provider || !current) {
      skipped.push({ id: agent.id, name: agent.name, reason: "not on a Claude, Codex or Gemini adapter" });
      continue;
    }
    const group = settings.enrollGroupByProvider[provider];
    if (!policy.roleGroups[group]) {
      skipped.push({ id: agent.id, name: agent.name, reason: `default group "${group}" does not exist` });
      continue;
    }
    const inTable = policy.models.some((m) => m.provider === provider && m.id === current && m.status === "active");
    if (!inTable) {
      skipped.push({ id: agent.id, name: agent.name, reason: `${current} is not an active model in the table` });
      continue;
    }
    const entry = { id: agent.id, name: agent.name, roleGroup: group, autoAdded: iso(nowMs) };
    const chain = buildChain({ agent: entry, roleGroups: policy.roleGroups, models: policy.models });
    if (chain[0].model !== current) entry.pin = current;
    newAgents.push(entry);
    added.push({ id: agent.id, name: agent.name, roleGroup: group, pin: entry.pin ?? null });
  }
  return { policy: added.length ? { ...policy, agents: newAgents } : policy, added, skipped };
}

// ---------------------------------------------------------------------------
// The per-check cycle
// ---------------------------------------------------------------------------

function analysisDue({ settings, catalog, hasNewModels, nowMs }) {
  const trigger = settings.advisor.trigger;
  if (trigger === "new_models") return hasNewModels;
  if (trigger === "schedule") {
    const last = Date.parse(catalog.lastAdvisorAt ?? "");
    return hasNewModels || !Number.isFinite(last) || nowMs - last >= Math.max(1, settings.advisor.everyHours) * HOUR;
  }
  return false;
}

/** What background catalog work is due now: a model scan and/or an AI analysis. */
export function catalogWorkDue({ policy, catalog: catalogIn, nowMs = Date.now(), hasNewModels = false }) {
  const catalog = normalizeCatalogState(catalogIn);
  if (!isCatalogPolicy(policy)) return { scan: false, analyze: false };
  const settings = catalogSettings(policy);
  if (!settings.enabled) return { scan: false, analyze: false };
  const lastScan = Date.parse(catalog.scannedAt ?? "");
  return {
    scan: !Number.isFinite(lastScan) || nowMs - lastScan >= settings.scanIntervalHours * HOUR,
    analyze: !catalog.rollout && analysisDue({ settings, catalog, hasNewModels, nowMs }),
  };
}

/**
 * The slow half of an AI analysis: ask the AI, then smoke-test any model it
 * would make active. Touches no files, so it can run without the router lock.
 * Returns { result, smoke } for recordAnalysis.
 */
export async function runAnalysis({ policy, catalog, agentsById, runs, quotas, deps, nowMs = Date.now() }) {
  const settings = catalogSettings(policy);
  const stats = modelRunStats(runs, agentsById);
  const prompt = buildAdvisorPrompt({ policy, available: catalog.available, newModels: catalog.newModels, stats, quotas });
  const result = await deps.advisor({ prompt, settings, commands: policy.commands, nowMs });
  const smoke = {};
  if (result.ok && result.changes.length) {
    for (const m of modelsNeedingSmoke(policy.models, result.changes)) {
      if (smokeFresh(catalog.smoke?.[modelKey(m)], settings, nowMs)) continue;
      smoke[modelKey(m)] = await deps.smoke({ provider: m.provider, model: m.id, commands: policy.commands, timeoutSec: settings.smokeTest.timeoutSec, nowMs });
    }
  }
  return { result, smoke };
}

/**
 * The quick half: record an analysis result in the catalog and build its
 * suggestion against the table as it is now. Pure. Returns { catalog, suggestion|null, error|null, run }.
 */
export function recordAnalysis({ policy, catalog, result, smoke: newSmoke = {}, trigger, nowMs = Date.now() }) {
  const settings = catalogSettings(policy);
  // Every run is kept with its outcome and the AI's own summary, so the
  // dashboard can show what it concluded even when nothing needs to change.
  const run = {
    at: iso(nowMs),
    trigger,
    provider: settings.advisor.provider ?? "codex",
    model: settings.advisor.model,
    ok: result.ok,
    tokens: result.tokens ?? null,
    error: result.ok ? null : result.error,
    outcome: result.ok ? "no_changes" : "failed",
    summary: result.ok ? String(result.summary ?? "").trim() : "",
    changeCount: result.ok ? result.changes.length : 0,
    suggestionId: null,
  };
  let next = {
    ...catalog,
    lastAdvisorAt: iso(nowMs),
    advisedKeys: [...new Set([...(catalog.advisedKeys ?? []), ...(catalog.newModels ?? []).map((m) => `${m.provider}:${m.id}`)])],
  };
  const withRun = (c) => ({ ...c, advisorRuns: pushCapped(catalog.advisorRuns, run, MAX_ADVISOR_RUNS) });
  if (!result.ok) return { catalog: withRun({ ...next, lastError: result.error }), suggestion: null, error: result.error, run };
  if (result.changes.length === 0) return { catalog: withRun({ ...next, lastError: null }), suggestion: null, error: null, run };

  next = { ...next, smoke: { ...(next.smoke ?? {}), ...newSmoke } };
  const suggestion = buildSuggestion({ policy, changes: result.changes, source: `ai:${trigger}`, summary: result.summary, catalog: next, nowMs });
  run.outcome = suggestion.valid ? "suggested" : "blocked";
  run.suggestionId = suggestion.id;
  if (!suggestion.valid) run.error = suggestion.errors.join("; ") || null;
  next = withRun({ ...next, lastError: null, suggestions: pushCapped(next.suggestions, suggestion, MAX_SUGGESTIONS) });
  return { catalog: next, suggestion, error: null, run };
}

/**
 * Run AI analysis once: prompt, smoke-test models it would activate, build a suggestion.
 * Returns { catalog, suggestion|null, error|null }.
 */
export async function analyzeOnce({ policy, catalog, agentsById, runs, quotas, trigger, deps, nowMs = Date.now() }) {
  const { result, smoke } = await runAnalysis({ policy, catalog, agentsById, runs, quotas, deps, nowMs });
  return recordAnalysis({ policy, catalog, result, smoke, trigger, nowMs });
}

/**
 * Apply a suggestion: write the new table, start a rollout, record an audit entry.
 * Returns { policy, catalog }.
 */
export async function applySuggestion({ policy, policyPath, catalog, suggestion, by, nowMs = Date.now(), save = savePolicy }) {
  const nextPolicy = { ...policy, models: suggestion.after.models, roleGroups: suggestion.after.roleGroups };
  await save(nextPolicy, policyPath);
  const rollout = startRollout({ policy, suggestion, nowMs });
  const audit = pushCapped(
    catalog.audit,
    {
      id: randomUUID(),
      at: iso(nowMs),
      kind: "apply",
      by,
      summary: suggestion.summary,
      changes: suggestion.changes,
      suggestionId: suggestion.id,
      before: { models: policy.models, roleGroups: policy.roleGroups },
      after: suggestion.after,
    },
    MAX_AUDIT,
  );
  const suggestions = catalog.suggestions.map((s) => (s.id === suggestion.id ? { ...s, status: "applied", decidedAt: iso(nowMs), decidedBy: by } : s));
  return { policy: nextPolicy, catalog: { ...catalog, rollout: rollout.phase === "done" ? null : rollout, audit, suggestions } };
}

/**
 * One catalog pass inside a router check. Never throws: errors land in catalog.lastError.
 * deps: { discover, smoke, advisor, log, save }
 */
export async function runCatalogCycle({ policy, policyPath, catalog: catalogIn, agents, agentsById, runs, quotas, deps, dryRun = false, skipSlow = false, nowMs = Date.now() }) {
  let catalog = normalizeCatalogState(catalogIn);
  if (!isCatalogPolicy(policy) || dryRun) return { policy, catalog, events: [] };
  const settings = catalogSettings(policy);
  const events = [];
  const log = async (line) => {
    events.push(line);
    await deps.log?.(`CATALOG ${line}`);
  };

  try {
    // Auto-enrol (separate switch from the catalog automation).
    if (settings.autoEnroll) {
      const res = enrollUnmanaged({ policy, agents, nowMs });
      if (res.added.length) {
        await deps.save(res.policy, policyPath);
        policy = res.policy;
        for (const a of res.added) {
          await log(`auto-added ${a.name} to ${a.roleGroup}${a.pin ? ` (pinned to ${a.pin})` : ""}; review it on the dashboard`);
          catalog.audit = pushCapped(catalog.audit, { id: randomUUID(), at: iso(nowMs), kind: "enroll", by: "router", summary: `Auto-added ${a.name} to ${a.roleGroup}` }, MAX_AUDIT);
        }
      }
      catalog.unenrolled = res.skipped;
    }

    if (!settings.enabled) return { policy, catalog, events };

    // Rollout progress.
    if (catalog.rollout) {
      const step = advanceRollout({ rollout: catalog.rollout, agentsById, runs, settings, nowMs });
      for (const e of step.events) await log(`rollout: ${e}`);
      if (step.outcome === "rollback") {
        const rb = rollbackTable(catalog.rollout, policy.models);
        policy = { ...policy, models: rb.models, roleGroups: rb.roleGroups };
        await deps.save(policy, policyPath);
        await log(`rolled back "${catalog.rollout.summary}"; on hold: ${rb.held.join(", ") || "none"}`);
        catalog.audit = pushCapped(
          catalog.audit,
          { id: randomUUID(), at: iso(nowMs), kind: "rollback", by: "router", summary: `Rolled back: ${catalog.rollout.summary}`, reason: step.events.join("; ") },
          MAX_AUDIT,
        );
        catalog.rollout = null;
      } else if (step.outcome === "complete") {
        await log(`rollout of "${catalog.rollout.summary}" complete`);
        catalog.rollout = null;
      } else {
        catalog.rollout = step.rollout;
      }
    }

    // Discovery and AI analysis are slow (CLIs, up to minutes): the router check
    // leaves them to a background job (skipSlow) so it never holds the lock for them.
    if (skipSlow) return { policy, catalog, events };

    // Discovery.
    const lastScan = Date.parse(catalog.scannedAt ?? "");
    let hasNewModels = false;
    if (!Number.isFinite(lastScan) || nowMs - lastScan >= settings.scanIntervalHours * HOUR) {
      const found = await deps.discover({ baseUrl: policy.paperclipBaseUrl, companyId: policy.companyId, commands: policy.commands });
      if (Object.keys(found.available).length) {
        const rec = recordDiscovery(catalog, found, policy.models, nowMs);
        catalog = rec.catalog;
        hasNewModels = rec.fresh.length > 0;
        if (rec.baseline) await log(`model lists recorded from Paperclip and the providers (${found.providerOnly?.length ?? 0} not yet in Paperclip)`);
        if (rec.fresh.length) await log(`new models offered: ${rec.fresh.map((m) => `${m.provider}:${m.id}`).join(", ")}`);
        if (rec.gone.length) await log(`models no longer offered: ${rec.gone.map((m) => `${m.provider}:${m.id}`).join(", ")}`);
      } else if (found.errors.length) {
        catalog.lastError = `discovery: ${found.errors.join("; ")}`;
      }
    }

    // AI analysis when due.
    if (!catalog.rollout && analysisDue({ settings, catalog, hasNewModels, nowMs })) {
      const res = await analyzeOnce({ policy, catalog, agentsById, runs, quotas, trigger: settings.advisor.trigger, deps, nowMs });
      catalog = res.catalog;
      if (res.error) await log(`AI analysis failed: ${res.error}`);
      else if (!res.suggestion) await log(`AI analysis: no changes suggested${res.run?.summary ? ` (${res.run.summary})` : ""}`);
      else {
        await log(`AI suggestion: ${res.suggestion.summary}${res.suggestion.valid ? "" : ` (blocked: ${res.suggestion.errors.join("; ")})`}`);
        if (settings.mode === "auto" && res.suggestion.valid && !res.suggestion.needsApproval) {
          const applied = await applySuggestion({ policy, policyPath, catalog, suggestion: res.suggestion, by: "auto", nowMs, save: deps.save });
          policy = applied.policy;
          catalog = applied.catalog;
          await log(`auto mode applied: ${res.suggestion.summary}`);
        }
      }
    }
  } catch (err) {
    catalog.lastError = String(err?.message ?? err);
    await deps.log?.(`CATALOG error: ${catalog.lastError}`);
  }
  return { policy, catalog, events };
}

// ---------------------------------------------------------------------------
// Dashboard actions (pure-ish: caller loads/saves state under the router lock)
// ---------------------------------------------------------------------------

export async function approveSuggestion({ policy, policyPath, catalog, id, nowMs = Date.now(), save = savePolicy }) {
  const s = catalog.suggestions.find((x) => x.id === id);
  if (!s) throw new Error("Suggestion not found");
  if (s.status !== "pending") throw new Error(`Suggestion is already ${s.status}`);
  if (catalog.rollout) throw new Error("Another change is still rolling out; finish or roll it back first");
  // Re-check against the current table: it may have changed since the suggestion was made.
  const fresh = buildSuggestion({ policy, changes: s.changes, source: s.source, summary: s.summary, catalog, nowMs });
  if (!fresh.valid) throw new Error(`Cannot apply: ${fresh.errors.join("; ")}`);
  const refreshed = { ...fresh, id: s.id, createdAt: s.createdAt };
  const withRefreshed = { ...catalog, suggestions: catalog.suggestions.map((x) => (x.id === id ? refreshed : x)) };
  return applySuggestion({ policy, policyPath, catalog: withRefreshed, suggestion: refreshed, by: "you", nowMs, save });
}

export function rejectSuggestion({ catalog, id, nowMs = Date.now() }) {
  return {
    ...catalog,
    suggestions: catalog.suggestions.map((s) => (s.id === id && s.status === "pending" ? { ...s, status: "rejected", decidedAt: iso(nowMs) } : s)),
  };
}

/** Undo the most recent table change (apply or rollback) by restoring its "before" table. */
export async function undoLastChange({ policy, policyPath, catalog, nowMs = Date.now(), save = savePolicy }) {
  const last = [...catalog.audit].reverse().find((e) => e.kind === "apply" && !e.undoneAt);
  if (!last) throw new Error("Nothing to undo");
  // A settings-page edit stores the editable view; restoring it leaves agents added since alone.
  const nextPolicy = last.configEdit
    ? applyConfig(policy, last.before)
    : { ...policy, models: last.before.models, roleGroups: last.before.roleGroups };
  await save(nextPolicy, policyPath);
  const audit = catalog.audit.map((e) => (e.id === last.id ? { ...e, undoneAt: iso(nowMs) } : e));
  return {
    policy: nextPolicy,
    catalog: {
      ...catalog,
      rollout: null,
      audit: pushCapped(audit, { id: randomUUID(), at: iso(nowMs), kind: "undo", by: "you", summary: `Undid: ${last.summary}` }, MAX_AUDIT),
    },
  };
}

export async function rollbackNow({ policy, policyPath, catalog, nowMs = Date.now(), save = savePolicy }) {
  if (!catalog.rollout) throw new Error("No rollout in progress");
  const rb = rollbackTable(catalog.rollout, policy.models);
  const nextPolicy = { ...policy, models: rb.models, roleGroups: rb.roleGroups };
  await save(nextPolicy, policyPath);
  return {
    policy: nextPolicy,
    catalog: {
      ...catalog,
      rollout: null,
      audit: pushCapped(catalog.audit, { id: randomUUID(), at: iso(nowMs), kind: "rollback", by: "you", summary: `Rolled back: ${catalog.rollout.summary}` }, MAX_AUDIT),
    },
  };
}

export async function updateSettings({ policy, policyPath, patch, save = savePolicy, available = null }) {
  const allowed = {};
  if (patch.mode !== undefined) {
    if (!["manual", "auto"].includes(patch.mode)) throw new Error('mode must be "manual" or "auto"');
    allowed.mode = patch.mode;
  }
  if (patch.enabled !== undefined) allowed.enabled = Boolean(patch.enabled);
  if (patch.autoEnroll !== undefined) allowed.autoEnroll = Boolean(patch.autoEnroll);
  const advisor = { ...(policy.catalog?.advisor ?? {}) };
  if (patch.trigger !== undefined) {
    if (!["manual", "new_models", "schedule"].includes(patch.trigger)) throw new Error("trigger must be manual, new_models or schedule");
    advisor.trigger = patch.trigger;
  }
  if (patch.advisorProvider !== undefined || patch.advisorModel !== undefined) {
    const provider = patch.advisorProvider ?? advisor.provider ?? "codex";
    const model = String(patch.advisorModel ?? "").trim();
    if (!ADVISOR_PROVIDERS.includes(provider)) throw new Error(`AI model provider must be one of ${ADVISOR_PROVIDERS.join(", ")}`);
    if (!/^[\w.:@/-]{2,80}$/.test(model)) throw new Error("Pick an AI model");
    if (available && Array.isArray(available[provider]) && available[provider].length && !available[provider].includes(model)) {
      throw new Error(`${model} is not in the ${provider} models available on this PC`);
    }
    advisor.provider = provider;
    advisor.model = model;
  }
  if (patch.everyHours !== undefined) {
    const h = Number(patch.everyHours);
    if (!(h >= 1 && h <= 24 * 30)) throw new Error("everyHours must be between 1 and 720");
    advisor.everyHours = h;
  }
  const nextPolicy = { ...policy, catalog: { ...(policy.catalog ?? {}), ...allowed, ...(Object.keys(advisor).length ? { advisor } : {}) } };
  await save(nextPolicy, policyPath);
  return nextPolicy;
}

export async function acceptEnrolled({ policy, policyPath, agentId, roleGroup = null, save = savePolicy }) {
  const idx = policy.agents.findIndex((a) => a.id === agentId);
  if (idx < 0) throw new Error("Agent not in policy");
  const agent = { ...policy.agents[idx] };
  delete agent.autoAdded;
  if (roleGroup) {
    if (!policy.roleGroups[roleGroup]) throw new Error(`Unknown role group "${roleGroup}"`);
    agent.roleGroup = roleGroup;
  }
  buildChain({ agent, roleGroups: policy.roleGroups, models: policy.models });
  const agents = [...policy.agents];
  agents[idx] = agent;
  const nextPolicy = { ...policy, agents };
  await save(nextPolicy, policyPath);
  return nextPolicy;
}
