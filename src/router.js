import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fetchAgents, fetchRecentRuns, patchAgent, resetAgentSession } from "./paperclip.js";
import { agentTier, buildCleanAdapterConfig, profileMatchesAgent, PRIORITY_TIERS, selectProfileForAgent, switchingMode, tierThresholds } from "./planner.js";
import { explainDecision } from "./explain.js";
import { signInExpiryWarning } from "./claude-gate.js";
import { collectQuotaSnapshotWithState } from "./probes.js";
import { catalogSettings, expandPolicy, isCatalogPolicy } from "./catalog.js";
import { attachForecasts, forecastSettings, recordUsageSamples, sparkline } from "./forecast.js";
import { applyConfigEdit, previewConfig, readConfig } from "./config-actions.js";
import { applyConfig } from "./config-edit.js";
import {
  acceptEnrolled,
  applySuggestion,
  approveSuggestion,
  catalogWorkDue,
  recordAnalysis,
  runAnalysis,
  buildAdvisorPrompt,
  discoverModels,
  estimateAdvisorTokens,
  modelRunStats,
  normalizeCatalogState,
  rejectSuggestion,
  rollbackNow,
  runAdvisor,
  runCatalogCycle,
  savePolicy,
  smokeTestModel,
  undoLastChange,
  updateSettings,
  advanceRollout,
  diffDiscovery,
  recordDiscovery,
} from "./catalog-cycle.js";

// One router operation at a time in this process (reconcile and dashboard actions
// both read-modify-write the policy and state files).
let routerLock = Promise.resolve();
export function withRouterLock(fn) {
  const run = routerLock.then(fn, fn);
  routerLock = run.catch(() => {});
  return run;
}

function catalogDeps(logPath, overrides = {}) {
  return {
    discover: discoverModels,
    smoke: smokeTestModel,
    advisor: runAdvisor,
    save: savePolicy,
    log: (line) => appendLog(line, logPath),
    ...overrides,
  };
}

/**
 * Agent statuses whose configuration Paperclip will not let us change. A hire
 * waiting for board approval answers 409 pending_approval_agent_config_frozen.
 */
export const FROZEN_AGENT_STATUSES = new Set(["pending_approval", "terminated"]);

export const DEFAULT_POLICY_PATH = path.resolve(import.meta.dirname, "..", "config", "policy.json");
export const DEFAULT_STATE_PATH = path.join(os.homedir(), ".paperclip", "quota-router-state.json");
export const DEFAULT_LOG_PATH = path.join(
  os.homedir(),
  ".paperclip",
  "instances",
  "default",
  "logs",
  "quota-router.log",
);

export async function loadPolicy(policyPath = DEFAULT_POLICY_PATH) {
  let raw;
  try {
    raw = await fs.readFile(policyPath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      throw new Error(
        `Policy file not found at "${policyPath}". Copy config/policy.example.json to config/policy.json and configure your studio IDs.`,
      );
    }
    throw err;
  }
  return JSON.parse(raw);
}

export async function loadState(statePath = DEFAULT_STATE_PATH) {
  try {
    const raw = await fs.readFile(statePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return { lastCheckedAt: null, quotas: {}, agentProfiles: {}, history: [] };
  }
}

/**
 * Write state atomically (temp file + rename) so a crash mid-write can never
 * leave a half-written file. Windows can briefly refuse the rename while another
 * process (antivirus, a reader) has the file open, so retry a few times.
 */
export async function saveState(state, statePath = DEFAULT_STATE_PATH) {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(tmp, statePath);
      return;
    } catch (err) {
      if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(err?.code)) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
}

export async function appendLog(line, logPath = DEFAULT_LOG_PATH) {
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  await fs.appendFile(logPath, `${new Date().toISOString()} ${line}\n`, "utf8");
}

/** True when the agent would move to a different adapter or model (not just tidied settings). */
export function isModelChange(currentAgent, targetProfile) {
  return (
    currentAgent?.adapterType !== targetProfile?.adapterType ||
    (currentAgent?.adapterConfig?.model ?? null) !== (targetProfile?.model ?? null)
  );
}

function redactQuotaError(q) {
  if (!q) return q;
  return { ...q };
}

/**
 * One router check. The quick part (quotas, switching) runs under the lock;
 * a model scan or AI analysis that is due then starts in the background
 * (res.catalogWork, a promise; null when nothing is due or one is running).
 */
export async function runReconcileOnce(opts = {}) {
  const res = await withRouterLock(() => reconcileUnlocked({ ...opts, skipSlowCatalog: opts.dryRun ? false : true }));
  res.catalogWork = opts.dryRun ? null : startCatalogWork({ ...opts, trigger: "schedule" });
  return res;
}

// ---------------------------------------------------------------------------
// Background catalog work: model scans and AI analysis. The slow calls run
// without the router lock; only the short save at the end waits for it.
// ---------------------------------------------------------------------------

let catalogJob = null;

/** The scan or analysis running now, if any: { kind, trigger, startedAt }. */
export function catalogWorkStatus() {
  return catalogJob ? { kind: catalogJob.kind, trigger: catalogJob.trigger, startedAt: catalogJob.startedAt } : null;
}

/**
 * Start a scan and/or AI analysis in the background when due (or when forced
 * from the dashboard). Returns the job's promise, or null when nothing is due.
 * A job already running is returned as is. The promise never rejects: it
 * resolves to { scan, analysis, policyChanged, error }.
 */
export function startCatalogWork({
  policyPath = DEFAULT_POLICY_PATH,
  statePath = DEFAULT_STATE_PATH,
  logPath = DEFAULT_LOG_PATH,
  catalogOverrides = {},
  trigger = "schedule",
  force = {},
  onDone = null,
} = {}) {
  if (catalogJob) return catalogJob.promise;
  const job = { kind: force.analyze ? "analyze" : force.scan ? "scan" : "check", trigger, startedAt: new Date().toISOString(), promise: null };
  catalogJob = job;
  job.promise = (async () => {
    const out = await catalogWork({ policyPath, statePath, logPath, catalogOverrides, trigger, force, job }).catch(async (err) => {
      const message = String(err?.message ?? err);
      await appendLog(`CATALOG background error: ${message}`, logPath).catch(() => {});
      return { scan: null, analysis: null, policyChanged: false, error: message };
    });
    if (catalogJob === job) catalogJob = null;
    if (onDone) await Promise.resolve(onDone(out)).catch(() => {});
    return out;
  })();
  return job.promise;
}

async function catalogWork({ policyPath, statePath, logPath, catalogOverrides, trigger, force, job }) {
  const deps = catalogDeps(logPath, catalogOverrides);
  const out = { scan: null, analysis: null, policyChanged: false, error: null, skipped: false };
  let policy = await loadPolicy(policyPath);
  let state = await loadState(statePath);
  if (!isCatalogPolicy(policy)) return { ...out, skipped: true };
  let due = catalogWorkDue({ policy, catalog: state.catalog });
  const wantScan = force.scan || (!force.analyze && due.scan);
  if (!wantScan && !force.analyze && !due.analyze) return { ...out, skipped: true };

  let hasNewModels = false;
  if (wantScan) {
    job.kind = "scan";
    const found = await deps.discover({ baseUrl: policy.paperclipBaseUrl, companyId: policy.companyId, commands: policy.commands });
    // Save under the lock against the files as they are now.
    out.scan = await withRouterLock(async () => {
      policy = await loadPolicy(policyPath);
      state = await loadState(statePath);
      let catalog = normalizeCatalogState(state.catalog);
      if (!Object.keys(found.available ?? {}).length) {
        if (found.errors?.length) {
          catalog = { ...catalog, lastError: `discovery: ${found.errors.join("; ")}` };
          await saveState({ ...state, catalog }, statePath);
        }
        return { newModels: [], goneModels: [], providerOnly: found.providerOnly ?? [], baseline: false, errors: found.errors ?? [] };
      }
      const rec = recordDiscovery(catalog, found, policy.models);
      catalog = rec.catalog;
      if (rec.baseline) await deps.log(`CATALOG model lists recorded from Paperclip and the providers (${found.providerOnly?.length ?? 0} not yet in Paperclip)`);
      if (rec.fresh.length) await deps.log(`CATALOG new models offered: ${rec.fresh.map((m) => `${m.provider}:${m.id}`).join(", ")}`);
      if (rec.gone.length) await deps.log(`CATALOG models no longer offered: ${rec.gone.map((m) => `${m.provider}:${m.id}`).join(", ")}`);
      state = { ...state, catalog };
      await saveState(state, statePath);
      return { newModels: rec.fresh, goneModels: rec.gone, providerOnly: found.providerOnly ?? [], baseline: rec.baseline };
    });
    hasNewModels = out.scan.newModels.length > 0;
    due = catalogWorkDue({ policy, catalog: state.catalog, hasNewModels });
  }

  const wantAnalysis = force.analyze ? !normalizeCatalogState(state.catalog).rollout : due.analyze;
  if (!wantAnalysis) return out;

  job.kind = "analyze";
  const catalog = normalizeCatalogState(state.catalog);
  const [agents, runs] = await Promise.all([
    fetchAgents(policy.paperclipBaseUrl, policy.companyId),
    fetchRecentRuns(policy.paperclipBaseUrl, policy.companyId, 100),
  ]);
  const agentsById = new Map(agents.map((a) => [a.id, a]));
  const analysisTrigger = force.analyze ? "manual" : catalogSettings(policy).advisor.trigger;
  const startedMs = Date.now();
  const slow = await runAnalysis({ policy, catalog, agentsById, runs, quotas: state.quotas, deps, nowMs: startedMs });

  out.analysis = await withRouterLock(async () => {
    let fresh = await loadPolicy(policyPath);
    const freshState = await loadState(statePath);
    let nextCatalog = normalizeCatalogState(freshState.catalog);
    const res = recordAnalysis({ policy: fresh, catalog: nextCatalog, ...slow, trigger: analysisTrigger, nowMs: startedMs });
    nextCatalog = res.catalog;
    const label = analysisTrigger === "manual" ? "AI analysis (manual)" : "AI analysis";
    if (res.error) await deps.log(`CATALOG ${label} failed: ${res.error}`);
    else if (!res.suggestion) await deps.log(`CATALOG ${label}: no changes suggested${res.run?.summary ? ` (${res.run.summary})` : ""}`);
    else {
      await deps.log(`CATALOG AI suggestion: ${res.suggestion.summary}${res.suggestion.valid ? "" : ` (blocked: ${res.suggestion.errors.join("; ")})`}`);
      const settings = catalogSettings(fresh);
      if (!force.analyze && settings.mode === "auto" && res.suggestion.valid && !res.suggestion.needsApproval && !nextCatalog.rollout) {
        const applied = await applySuggestion({ policy: fresh, policyPath, catalog: nextCatalog, suggestion: res.suggestion, by: "auto", save: deps.save });
        fresh = applied.policy;
        nextCatalog = applied.catalog;
        out.policyChanged = true;
        await deps.log(`CATALOG auto mode applied: ${res.suggestion.summary}`);
      }
    }
    await saveState({ ...freshState, catalog: nextCatalog }, statePath);
    return { suggestion: res.suggestion, error: res.error, tokens: res.run?.tokens ?? null, run: res.run ?? null };
  });
  return out;
}

/**
 * Decide every agent's target model from the quotas, without changing anything.
 * Critical agents are placed first and flexible ones last, so scarce peers go
 * to critical roles. Returns [{ agentPolicy, currentAgent, decision }] with a
 * plain-language decision.explain ({ summary, steps }).
 */
export function planAgents({ rawPolicy, policy, quotas, agentsById, prevState = {} }) {
  const mode = switchingMode(rawPolicy);
  // Load spreading (policy.balance): count agents per adapter; updated as agents switch.
  const balanceCfg = { enabled: true, maxShare: 0.6, ...(rawPolicy.balance ?? {}) };
  const loads = new Map();
  for (const ap of policy.agents) {
    const a = agentsById.get(ap.id);
    if (a?.adapterType) loads.set(a.adapterType, (loads.get(a.adapterType) ?? 0) + 1);
  }
  const balance = balanceCfg.enabled
    ? { enabled: true, loads, total: policy.agents.length, maxShare: balanceCfg.maxShare, nowMs: Date.now(), rule: mode === "simple" ? "least_used" : "headroom" }
    : null;

  const tierRank = { critical: 0, standard: 1, flexible: 2 };
  const orderedAgents = [...policy.agents].sort(
    (a, b) => tierRank[agentTier(a, policy.roleGroups)] - tierRank[agentTier(b, policy.roleGroups)],
  );
  const out = [];
  for (const agentPolicy of orderedAgents) {
    const currentAgent = agentsById.get(agentPolicy.id);
    if (!currentAgent) {
      out.push({
        agentPolicy,
        currentAgent: null,
        decision: { agentId: agentPolicy.id, name: agentPolicy.name, missing: true, changed: false, deferred: false, reason: "agent not found in Paperclip" },
      });
      continue;
    }
    const tier = agentTier(agentPolicy, policy.roleGroups);
    const thresholds = tierThresholds(policy.thresholds, tier, rawPolicy.priorities, mode);
    const decision = selectProfileForAgent({
      agentPolicy,
      currentAgent,
      quotas,
      thresholds,
      previousState: prevState?.agentProfiles?.[agentPolicy.id] ?? null,
      commands: policy.commands,
      cwd: policy.cwd,
      balance,
    });
    decision.explain = explainDecision({ agentPolicy, decision, quotas, thresholds, tier, mode });
    if (decision.changed && !decision.deferred && currentAgent.adapterType !== decision.targetProfile.adapterType) {
      loads.set(currentAgent.adapterType, Math.max(0, (loads.get(currentAgent.adapterType) ?? 1) - 1));
      loads.set(decision.targetProfile.adapterType, (loads.get(decision.targetProfile.adapterType) ?? 0) + 1);
    }
    out.push({ agentPolicy, currentAgent, decision });
  }
  return out;
}

/**
 * Dry run of a settings change: with the same quotas and agents, which agents
 * would the router place differently under nextPolicy than under policy?
 * Pure. Returns { checked, moves: [{ id, name, now, before, after, summary }] }.
 */
export function compareSwitching({ policy: rawBefore, nextPolicy: rawAfter, quotas, agentsById, prevState = {}, rollout = null }) {
  const plan = (raw) =>
    new Map(
      planAgents({ rawPolicy: raw, policy: expandPolicy(raw, { rollout }), quotas, agentsById, prevState })
        .filter((x) => x.currentAgent)
        .map((x) => [x.agentPolicy.id, x]),
    );
  const before = plan(rawBefore);
  const after = plan(rawAfter);
  const moves = [];
  for (const [id, a] of after) {
    const b = before.get(id);
    const afterModel = a.decision.targetProfile?.model ?? null;
    const beforeModel = b?.decision.targetProfile?.model ?? null;
    if (afterModel === beforeModel) continue;
    moves.push({
      id,
      name: a.agentPolicy.name,
      now: a.currentAgent.adapterConfig?.model ?? null,
      before: beforeModel,
      after: afterModel,
      summary: a.decision.explain?.summary ?? a.decision.reason,
    });
  }
  return { checked: after.size, moves };
}

/** Settings page dry run: the draft against the saved quotas and live agents. Read-only. */
async function simulateConfig({ policy, state, view }) {
  const next = applyConfig(policy, view);
  const quotas = state.quotas ?? {};
  if (!Object.keys(quotas).length) return { checked: 0, moves: [], note: "No usage reading saved yet" };
  const agents = await fetchAgents(policy.paperclipBaseUrl, policy.companyId);
  const agentsById = new Map(agents.map((a) => [a.id, a]));
  return {
    ...compareSwitching({ policy, nextPolicy: next, quotas, agentsById, prevState: state, rollout: state.catalog?.rollout ?? null }),
    readingAt: state.lastCheckedAt ?? null,
  };
}

async function reconcileUnlocked({
  policyPath = DEFAULT_POLICY_PATH,
  statePath = DEFAULT_STATE_PATH,
  logPath = DEFAULT_LOG_PATH,
  dryRun = false,
  catalogOverrides = {},
  skipSlowCatalog = false,
} = {}) {
  let rawPolicy = await loadPolicy(policyPath);
  const prevState = await loadState(statePath);

  const [agents, runs] = await Promise.all([
    fetchAgents(rawPolicy.paperclipBaseUrl, rawPolicy.companyId),
    fetchRecentRuns(rawPolicy.paperclipBaseUrl, rawPolicy.companyId, 100),
  ]);
  const agentsById = new Map(agents.map((a) => [a.id, a]));

  // Models table: auto-enrol, rollout progress, discovery, AI analysis.
  const cycle = await runCatalogCycle({
    policy: rawPolicy,
    policyPath,
    catalog: prevState.catalog,
    agents,
    agentsById,
    runs,
    quotas: prevState.quotas,
    deps: catalogDeps(logPath, catalogOverrides),
    dryRun,
    skipSlow: skipSlowCatalog,
  });
  rawPolicy = cycle.policy;
  const catalog = cycle.catalog;
  const policy = expandPolicy(rawPolicy, { rollout: catalog.rollout });

  const snapshot = await collectQuotaSnapshotWithState({
    commands: policy.commands,
    runs,
    agentsById,
    reactiveCooldownMin: policy.thresholds.reactiveCooldownMin ?? 20,
    claudeProbeState: prevState.claudeProbe ?? null,
    // Dry runs preview with the saved Claude reading so they never spend a probe.
    allowClaudeProbe: !dryRun,
  });
  // Forecast: add this check's readings to the history and project each pool.
  const forecastCfg = forecastSettings(rawPolicy);
  const nowMs = Date.now();
  const usageHistory = recordUsageSamples(prevState.usageHistory, snapshot.quotas, nowMs, forecastCfg);
  const quotas = attachForecasts(snapshot.quotas, usageHistory, policy.thresholds, nowMs, forecastCfg);
  const claudeProbe = snapshot.claudeProbe;
  if (!dryRun && snapshot.claudeProbed) {
    if (claudeProbe?.tokenRenewedAt === claudeProbe?.lastAttemptAt) {
      await appendLog("CLAUDE TOKEN renewed (Claude Code refreshed its sign-in)", logPath);
    }
    if (claudeProbe?.renewError) {
      await appendLog(`CLAUDE TOKEN renewal failed: ${claudeProbe.renewError}`, logPath);
    }
    if (claudeProbe?.lastError) {
      const backoff = claudeProbe.backoffUntil ? `; backing off until ${claudeProbe.backoffUntil}` : "";
      await appendLog(`CLAUDE PROBE ${claudeProbe.lastError}${backoff}`, logPath);
    }
  }
  // Log each new login-failure detection once (the dashboard shows it while it lasts).
  const authAlerts = { ...(prevState.authAlerts ?? {}) };
  if (!dryRun) {
    for (const [bucket, q] of Object.entries(quotas)) {
      const info = q?.reactiveInfo;
      if (info?.kind !== "auth" || authAlerts[bucket] === info.detectedAtMs) continue;
      authAlerts[bucket] = info.detectedAtMs;
      await appendLog(
        `AUTH ${bucket}: login failing (${info.count} failures, last ${info.errorCode} on ${info.agentName}); moving agents to peers until ${info.cooldownUntil}`,
        logPath,
      );
    }
  }
  const signInWarning = dryRun ? null : signInExpiryWarning(claudeProbe);
  if (signInWarning) {
    await appendLog(signInWarning, logPath);
    claudeProbe.signInWarnedAt = new Date().toISOString();
  }

  const decisions = [];
  const nextAgentProfiles = { ...(prevState.agentProfiles || {}) };
  const nextHistory = Array.isArray(prevState.history) ? [...prevState.history] : [];

  for (const { agentPolicy, currentAgent, decision } of planAgents({ rawPolicy, policy, quotas, agentsById, prevState })) {
    if (!currentAgent) {
      decisions.push(decision);
      continue;
    }
    const plain = decision.explain?.summary || decision.reason;

    if (FROZEN_AGENT_STATUSES.has(currentAgent.status)) {
      // Leave it alone until Paperclip lets its settings change (board approval).
      const prevProfile = prevState.agentProfiles?.[agentPolicy.id];
      if (decision.changed && !dryRun && prevProfile?.held !== currentAgent.status) {
        await appendLog(
          `HOLD ${agentPolicy.name} (${currentAgent.status}): desired ${decision.targetProfile.adapterType}/${decision.targetProfile.model}; Paperclip won't change its settings until it is approved`,
          logPath,
        );
      }
      nextAgentProfiles[agentPolicy.id] = {
        ...(prevProfile || {}),
        name: agentPolicy.name,
        activeAdapter: currentAgent.adapterType,
        activeModel: currentAgent.adapterConfig?.model,
        desiredIndex: decision.targetIndex,
        reason: plain,
        deferred: decision.changed,
        held: currentAgent.status,
      };
      decisions.push({ ...decision, deferred: decision.changed, held: currentAgent.status });
      continue;
    }

    if (decision.changed && !decision.deferred && !dryRun) {
      const nextCfg = buildCleanAdapterConfig({
        currentConfig: currentAgent.adapterConfig || {},
        profile: decision.targetProfile,
        commands: policy.commands,
        cwd: policy.cwd,
      });

      const payload = {
        adapterType: decision.targetProfile.adapterType,
        adapterConfig: nextCfg,
      };
      if (
        agentPolicy.skipTimerWhenNoActionableWork === true &&
        currentAgent.runtimeConfig?.heartbeat
      ) {
        payload.runtimeConfig = {
          ...currentAgent.runtimeConfig,
          heartbeat: {
            ...currentAgent.runtimeConfig.heartbeat,
            skipTimerWhenNoActionableWork: true,
          },
        };
      }

      try {
        await patchAgent(policy.paperclipBaseUrl, agentPolicy.id, payload);
      } catch (err) {
        // One agent Paperclip refuses must not stop the check for everyone after it.
        await appendLog(`ERROR applying ${agentPolicy.name}: ${err?.message || err}`, logPath);
        if (prevState.agentProfiles?.[agentPolicy.id]) {
          nextAgentProfiles[agentPolicy.id] = prevState.agentProfiles[agentPolicy.id];
        }
        decisions.push({ ...decision, applyError: String(err?.message || err) });
        continue;
      }
      if (decision.adapterChanged) {
        await resetAgentSession(policy.paperclipBaseUrl, agentPolicy.id);
      }

      const modelChanged = isModelChange(currentAgent, decision.targetProfile);
      if (!modelChanged) {
        // Same adapter and model: only settings were tidied. Not a switch.
        await appendLog(
          `CONFIG ${agentPolicy.name}: settings tidied on ${decision.targetProfile.adapterType}/${decision.targetProfile.model} (model unchanged)`,
          logPath,
        );
      } else {
      nextHistory.push({
        at: new Date().toISOString(),
        agentId: agentPolicy.id,
        name: agentPolicy.name,
        fromAdapter: currentAgent.adapterType,
        fromModel: currentAgent.adapterConfig?.model ?? null,
        toAdapter: decision.targetProfile.adapterType,
        toModel: decision.targetProfile.model,
        tier: decision.targetProfile.tier,
        reason: plain,
        sessionReset: decision.adapterChanged,
      });
      await appendLog(
        `SWITCH ${agentPolicy.name}: ${currentAgent.adapterType}/${currentAgent.adapterConfig?.model} -> ${decision.targetProfile.adapterType}/${decision.targetProfile.model} (${plain})`,
        logPath,
      );
      }
    } else if (decision.deferred && !dryRun && !prevState.agentProfiles?.[agentPolicy.id]?.deferred) {
      // Log a deferral once, not on every check while the agent keeps running.
      await appendLog(
        `DEFER ${agentPolicy.name} (running): desired ${decision.targetProfile.adapterType}/${decision.targetProfile.model} (${plain})`,
        logPath,
      );
    }

    nextAgentProfiles[agentPolicy.id] = {
      name: agentPolicy.name,
      activeIndex: decision.deferred
        ? Math.max(0, decision.previousIndex)
        : decision.targetIndex,
      activeAdapter: decision.deferred
        ? currentAgent.adapterType
        : decision.targetProfile.adapterType,
      activeModel: decision.deferred
        ? currentAgent.adapterConfig?.model
        : decision.targetProfile.model,
      desiredIndex: decision.targetIndex,
      reason: plain,
      deferred: decision.deferred,
    };

    decisions.push(decision);
  }

  if (!dryRun) {
    const cleanQuotas = Object.fromEntries(
      Object.entries(quotas).map(([k, v]) => [k, redactQuotaError(v)]),
    );
    await saveState(
      {
        lastCheckedAt: new Date().toISOString(),
        thresholds: policy.thresholds,
        quotas: cleanQuotas,
        claudeProbe,
        catalog,
        authAlerts,
        usageHistory,
        agentProfiles: nextAgentProfiles,
        history: nextHistory.slice(-50),
      },
      statePath,
    );
  }

  return { policy, quotas, decisions, dryRun, catalog };
}

export async function inspectStatus({
  policyPath = DEFAULT_POLICY_PATH,
  statePath = DEFAULT_STATE_PATH,
} = {}) {
  const [rawPolicy, savedState] = await Promise.all([loadPolicy(policyPath), loadState(statePath)]);
  const policy = expandPolicy(rawPolicy, { rollout: savedState?.catalog?.rollout ?? null });
  const [agents, runs] = await Promise.all([
    fetchAgents(policy.paperclipBaseUrl, policy.companyId),
    fetchRecentRuns(policy.paperclipBaseUrl, policy.companyId, 60),
  ]);
  const agentsById = new Map(agents.map((a) => [a.id, a]));
  // Status/dashboard refreshes never probe Claude: they reuse the saved reading,
  // so only the scheduled reconcile spends calls on the rate-limited endpoint.
  const { quotas } = await collectQuotaSnapshotWithState({
    commands: policy.commands,
    runs,
    agentsById,
    reactiveCooldownMin: policy.thresholds.reactiveCooldownMin ?? 20,
    claudeProbeState: savedState?.claudeProbe ?? null,
    allowClaudeProbe: false,
  });
  const withForecast = attachForecasts(quotas, savedState?.usageHistory, policy.thresholds, Date.now(), forecastSettings(rawPolicy));

  return { policy, quotas: withForecast, agentsById, savedState };
}

const QUOTA_BUCKET_LABELS = [
  ["gemini", "Gemini", "Antigravity"],
  ["codex", "Codex", "ChatGPT"],
  ["claude_all", "Claude", "all models"],
  ["claude_fable", "Claude Fable", null],
];

const CLAUDE_INTERVAL_MS = 20 * 60_000;

function plainWindows(windows) {
  return Array.isArray(windows)
    ? windows
        .filter((w) => w && typeof w.key === "string")
        .map((w) => ({
          key: w.key,
          usedPct: typeof w.usedPct === "number" ? w.usedPct : null,
          resetAt: w.resetAt ?? null,
          idle: Boolean(w.idle),
        }))
    : [];
}

/** When Claude was last read, when it will be read next, and any backoff or sign-in issue. */
function claudeProbeStatus(probe, nowMs = Date.now()) {
  if (!probe || typeof probe !== "object") return null;
  const parse = (v) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
  const lastAttempt = parse(probe.lastAttemptAt);
  const backoff = parse(probe.backoffUntil);
  const candidates = [lastAttempt !== null ? lastAttempt + CLAUDE_INTERVAL_MS : null, backoff].filter((v) => v !== null);
  const next = candidates.length ? Math.max(...candidates) : null;
  return {
    lastReadingAt: probe.lastGood?.at ?? null,
    lastAttemptAt: probe.lastAttemptAt ?? null,
    nextCheckAt: next !== null ? new Date(Math.max(next, nowMs)).toISOString() : null,
    backoffUntil: backoff !== null && backoff > nowMs ? probe.backoffUntil : null,
    lastError: probe.lastError ?? null,
    tokenRenewedAt: probe.tokenRenewedAt ?? null,
    renewError: probe.renewError ?? null,
    signInExpiresAt: probe.refreshTokenExpiresAt ?? null,
  };
}

/**
 * Build a JSON-serializable snapshot for the Paperclip Dashboard Widget and plugin health view.
 */
export function buildDashboardSnapshot({
  policy: inputPolicy,
  quotas = {},
  agentsById = new Map(),
  savedState = null,
  policyPath = DEFAULT_POLICY_PATH,
  meta = {},
}) {
  // Catalog policies are expanded into per-agent chains here too (callers may pass the raw file).
  const needsExpand = isCatalogPolicy(inputPolicy) && (inputPolicy.agents ?? []).some((a) => !Array.isArray(a.profiles));
  const policy = needsExpand ? expandPolicy(inputPolicy, { rollout: savedState?.catalog?.rollout ?? null }) : inputPolicy;
  const quotaRows = QUOTA_BUCKET_LABELS.map(([key, label, sublabel]) => {
    const q = quotas?.[key] ?? null;
    return {
      key,
      label,
      sublabel,
      windows: plainWindows(q?.windows),
      details: q?.details ?? null,
      cappedByAllPct: typeof q?.cappedByAllPct === "number" ? q.cappedByAllPct : null,
      stale: Boolean(q?.stale),
      readingAt: q?.readingAt ?? null,
      ok: Boolean(q?.ok),
      worstUsedPct: typeof q?.worstUsedPct === "number" ? q.worstUsedPct : null,
      fiveHourUsedPct: typeof q?.fiveHourUsedPct === "number" ? q.fiveHourUsedPct : null,
      weeklyUsedPct: typeof q?.weeklyUsedPct === "number" ? q.weeklyUsedPct : null,
      resetAt: q?.resetAt ?? null,
      planType: q?.planType ?? null,
      reactiveExhausted: Boolean(q?.reactiveExhausted),
      reactiveAgent: q?.reactiveInfo?.agentName ?? null,
      reactiveKind: q?.reactiveInfo?.kind ?? null,
      forecast: q?.forecast ?? null,
      history: sparkline(savedState?.usageHistory?.[key]),
      reactiveCode: q?.reactiveInfo?.errorCode ?? null,
      error: q?.error ?? (q ? null : "Unavailable"),
    };
  });

  const byAdapter = { agy_local: 0, codex_local: 0, claude_local: 0 };
  let peak = 0;
  let failover = 0;
  let downgrade = 0;
  let deferred = 0;
  let running = 0;
  let idle = 0;
  let missing = 0;

  // "Why this model?": what the router would decide right now, in plain words.
  let planned = new Map();
  try {
    planned = new Map(
      planAgents({ rawPolicy: inputPolicy, policy, quotas, agentsById, prevState: savedState ?? {} })
        .filter((x) => x.currentAgent)
        .map((x) => [x.agentPolicy.id, x.decision]),
    );
  } catch {
    // A policy the planner can't read still gets a snapshot, without explanations.
  }

  const agentRows = (policy?.agents ?? []).map((agentPolicy) => {
    const primaryProfile = agentPolicy.profiles?.[0] ?? null;
    const primaryRank = primaryProfile?.qualityRank ?? 1;
    const currentAgent = agentsById.get(agentPolicy.id);

    if (!currentAgent) {
      missing += 1;
      return {
        id: agentPolicy.id,
        name: agentPolicy.name,
        roleGroup: agentPolicy.roleGroup ?? null,
        status: "missing",
        adapterType: null,
        model: null,
        effort: null,
        qualityRank: null,
        tier: "missing",
        primaryAdapter: primaryProfile?.adapterType ?? null,
        primaryModel: primaryProfile?.model ?? null,
        isFailover: false,
        isDowngrade: false,
        deferred: false,
        reason: "agent not found in Paperclip",
        missing: true,
      };
    }

    if (currentAgent.status === "running") running += 1;
    else if (currentAgent.status === "idle") idle += 1;

    if (Object.hasOwn(byAdapter, currentAgent.adapterType)) {
      byAdapter[currentAgent.adapterType] += 1;
    } else if (currentAgent.adapterType) {
      byAdapter[currentAgent.adapterType] = (byAdapter[currentAgent.adapterType] ?? 0) + 1;
    }

    const cfg = currentAgent.adapterConfig || {};
    const exactMatchIdx = (agentPolicy.profiles ?? []).findIndex((p) => profileMatchesAgent(currentAgent, p));
    const matchedProfile =
      exactMatchIdx >= 0
        ? agentPolicy.profiles[exactMatchIdx]
        : (agentPolicy.profiles ?? []).find(
            (p) => p.adapterType === currentAgent.adapterType && p.model === (cfg.model ?? ""),
          ) ?? null;

    const activeRank = matchedProfile?.qualityRank ?? primaryRank;
    const isDowngrade = Boolean(matchedProfile && activeRank > primaryRank);
    const isFailover = Boolean(
      matchedProfile &&
        !isDowngrade &&
        (matchedProfile.adapterType !== primaryProfile?.adapterType ||
          matchedProfile.model !== primaryProfile?.model ||
          exactMatchIdx > 0),
    );

    if (isDowngrade) downgrade += 1;
    else if (isFailover) failover += 1;
    else peak += 1;

    const savedAgent = savedState?.agentProfiles?.[agentPolicy.id] ?? null;
    const isDeferred = Boolean(savedAgent?.deferred && currentAgent.status === "running");
    if (isDeferred) deferred += 1;

    const effort = cfg.effort || cfg.modelReasoningEffort || null;
    const tier = matchedProfile?.tier ?? (isDowngrade ? "downgrade" : isFailover ? "peer" : "peak");
    const plan = planned.get(agentPolicy.id) ?? null;
    const reason =
      plan?.explain?.summary ||
      savedAgent?.reason ||
      (isDowngrade ? "downgrade active" : isFailover ? "peer failover active" : "peak quality active");
    const why = plan?.explain
      ? {
          summary: plan.explain.summary,
          steps: plan.explain.steps,
          // The model the router wants, when it differs from the current one.
          nextModel: plan.changed && plan.targetProfile?.model !== (cfg.model ?? null) ? plan.targetProfile.model : null,
        }
      : null;

    return {
      id: agentPolicy.id,
      name: agentPolicy.name,
      roleGroup: agentPolicy.roleGroup ?? null,
      status: currentAgent.status ?? "unknown",
      adapterType: currentAgent.adapterType ?? null,
      model: cfg.model ?? null,
      effort: effort || null,
      qualityRank: activeRank,
      tier,
      primaryAdapter: primaryProfile?.adapterType ?? null,
      primaryModel: primaryProfile?.model ?? null,
      isFailover,
      isDowngrade,
      deferred: isDeferred,
      reason,
      why,
      missing: false,
      autoAdded: agentPolicy.autoAdded ?? null,
      pinned: agentPolicy.pin ?? null,
      priority: agentTier(agentPolicy, policy.roleGroups),
    };
  });

  // Newest first; skip no-op entries (same adapter and model before and after).
  const history = Array.isArray(savedState?.history)
    ? [...savedState.history]
        .reverse()
        .filter((item) => item && !(item.fromModel && item.fromAdapter === item.toAdapter && item.fromModel === item.toModel))
        .slice(0, 15)
    : [];

  // Paperclip agents the policy does not cover: the router never moves them.
  const managedIds = new Set((policy?.agents ?? []).map((a) => a.id));
  const unmanaged = [...agentsById.values()]
    .filter((a) => a && !managedIds.has(a.id) && a.status !== "terminated")
    .map((a) => ({
      id: a.id,
      name: a.name,
      status: a.status ?? "unknown",
      adapterType: a.adapterType ?? null,
      model: a.adapterConfig?.model ?? null,
    }));

  return {
    ok: true,
    lastCheckedAt: meta?.lastCheckedAt ?? savedState?.lastCheckedAt ?? null,
    reconciling: Boolean(meta?.reconciling),
    codeStale: Boolean(meta?.codeStale),
    policyPath,
    pollIntervalSec: policy?.pollIntervalSec ?? 180,
    thresholds: policy?.thresholds ?? {
      softPct: 80,
      hardPct: 93,
      restorePct: 70,
      reactiveCooldownMin: 20,
    },
    lastRunSummary: meta?.lastRunSummary ?? null,
    quotas: quotaRows,
    claudeProbe: claudeProbeStatus(savedState?.claudeProbe),
    balance: { enabled: true, maxShare: 0.6, ...(policy?.balance ?? {}) },
    switchingMode: switchingMode(inputPolicy),
    alertsEnabled: policy?.alerts?.enabled !== false,
    catalog: buildCatalogView(policy, savedState?.catalog),
    unmanaged,
    agents: agentRows,
    summary: {
      total: agentRows.length,
      peak,
      failover,
      downgrade,
      deferred,
      running,
      idle,
      missing,
      byAdapter,
    },
    history,
  };
}

// ---------------------------------------------------------------------------
// Models table: dashboard actions
// ---------------------------------------------------------------------------

const READ_ONLY_ACTIONS = new Set(["config-read", "config-preview", "config-simulate", "estimate"]);
const BACKGROUND_ACTIONS = new Set(["analyze", "scan"]);

/**
 * Run one dashboard action against the models table.
 * kind: approve | reject | undo | rollback | promote | settings | accept-agent | analyze | scan | estimate
 *       | config-read | config-preview | config-apply (settings page)
 * Reads (config-read, config-preview, estimate) never wait for the router lock.
 * Scans and AI analysis run in the background: the call waits up to waitMs for
 * the result, then returns { running: true } and the job carries on.
 * Changes run under the lock; slow smoke tests happen before taking it.
 */
export async function runCatalogAction(kind, params = {}, {
  policyPath = DEFAULT_POLICY_PATH,
  statePath = DEFAULT_STATE_PATH,
  logPath = DEFAULT_LOG_PATH,
  catalogOverrides = {},
  waitMs = 20_000,
  onBackgroundDone = null,
} = {}) {
  if (READ_ONLY_ACTIONS.has(kind)) return catalogActionUnlocked(kind, params, { policyPath, statePath, logPath, catalogOverrides, readOnly: true });
  if (BACKGROUND_ACTIONS.has(kind)) return backgroundCatalogAction(kind, { policyPath, statePath, logPath, catalogOverrides, waitMs, onBackgroundDone });
  let presmoke = null;
  if (kind === "config-apply") presmoke = await smokeBeforeApply(params, { policyPath, statePath, logPath, catalogOverrides });
  return withRouterLock(() => catalogActionUnlocked(kind, params, { policyPath, statePath, logPath, catalogOverrides, presmoke }));
}

async function backgroundCatalogAction(kind, { policyPath, statePath, logPath, catalogOverrides, waitMs, onBackgroundDone }) {
  const [policy, state] = await Promise.all([loadPolicy(policyPath), loadState(statePath)]);
  if (!isCatalogPolicy(policy)) {
    throw new Error("policy.json has no models table yet; run `node src/cli.js migrate-policy --write` first");
  }
  const running = catalogWorkStatus();
  if (running) {
    const what = running.kind === "analyze" ? "An AI analysis" : "A model scan";
    return { result: { running: true, alreadyRunning: true, kind: running.kind, message: `${what} is already running; the result shows when it finishes` }, policy, catalog: normalizeCatalogState(state.catalog) };
  }
  if (kind === "analyze" && normalizeCatalogState(state.catalog).rollout) {
    throw new Error("A change is still rolling out; wait for it to finish before a new analysis");
  }
  const work = startCatalogWork({ policyPath, statePath, logPath, catalogOverrides, trigger: "manual", force: { [kind]: true }, onDone: onBackgroundDone });
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
    timer.unref?.();
  });
  const done = await Promise.race([work, timeout]);
  clearTimeout(timer);
  const after = await loadState(statePath);
  const catalog = normalizeCatalogState(after.catalog);
  if (!done) return { result: { running: true, kind }, policy, catalog };
  if (done.error) throw new Error(done.error);
  return { result: kind === "scan" ? done.scan : done.analysis, policy: await loadPolicy(policyPath), catalog };
}

/** Smoke-test the models a settings-page draft would make active, before taking the lock. */
async function smokeBeforeApply(params, { policyPath, statePath, logPath, catalogOverrides }) {
  const [policy, state] = await Promise.all([loadPolicy(policyPath), loadState(statePath)]);
  if (!isCatalogPolicy(policy)) return null;
  const catalog = normalizeCatalogState(state.catalog);
  let preview;
  try {
    preview = previewConfig({ policy, catalog, view: params.view, baseVersion: params.baseVersion ?? null });
  } catch {
    return null;
  }
  if (preview.errors.length || !preview.needsSmoke.length) return null;
  const deps = catalogDeps(logPath, catalogOverrides);
  const timeoutSec = catalogSettings(policy).smokeTest.timeoutSec;
  const results = {};
  for (const key of preview.needsSmoke) {
    const at = key.indexOf(":");
    const provider = key.slice(0, at);
    const model = key.slice(at + 1);
    results[key] = await deps.smoke({ provider, model, commands: policy.commands, timeoutSec });
    if (!results[key]?.ok) break;
  }
  return results;
}

async function catalogActionUnlocked(kind, params, { policyPath, statePath, logPath, catalogOverrides, readOnly = false, presmoke = null }) {
  const policy = await loadPolicy(policyPath);
  if (!isCatalogPolicy(policy)) {
    throw new Error("policy.json has no models table yet; run `node src/cli.js migrate-policy --write` first");
  }
  const state = await loadState(statePath);
  let catalog = normalizeCatalogState(state.catalog);
  const deps = catalogDeps(logPath, catalogOverrides);
  let result = null;
  let nextPolicy = policy;

  const liveContext = async () => {
    const [agents, runs] = await Promise.all([
      fetchAgents(policy.paperclipBaseUrl, policy.companyId),
      fetchRecentRuns(policy.paperclipBaseUrl, policy.companyId, 100),
    ]);
    return { agents, runs, agentsById: new Map(agents.map((a) => [a.id, a])) };
  };

  switch (kind) {
    case "approve": {
      const res = await approveSuggestion({ policy, policyPath, catalog, id: params.id, save: deps.save });
      nextPolicy = res.policy;
      catalog = res.catalog;
      await deps.log(`CATALOG approved: ${catalog.audit.at(-1)?.summary ?? params.id}`);
      break;
    }
    case "reject":
      catalog = rejectSuggestion({ catalog, id: params.id });
      break;
    case "undo": {
      const res = await undoLastChange({ policy, policyPath, catalog, save: deps.save });
      nextPolicy = res.policy;
      catalog = res.catalog;
      await deps.log(`CATALOG ${catalog.audit.at(-1)?.summary}`);
      break;
    }
    case "rollback": {
      const res = await rollbackNow({ policy, policyPath, catalog, save: deps.save });
      nextPolicy = res.policy;
      catalog = res.catalog;
      await deps.log(`CATALOG ${catalog.audit.at(-1)?.summary}`);
      break;
    }
    case "promote": {
      if (!catalog.rollout) throw new Error("No rollout in progress");
      const { agentsById, runs } = await liveContext();
      const step = advanceRollout({ rollout: catalog.rollout, agentsById, runs, settings: catalogSettings(policy), promote: true });
      catalog = { ...catalog, rollout: step.outcome === "complete" ? null : step.rollout };
      break;
    }
    case "settings":
      nextPolicy = await updateSettings({ policy, policyPath, patch: params, save: deps.save, available: catalog.available });
      await deps.log(`CATALOG settings changed: ${JSON.stringify(params)}`);
      break;
    case "set-priority": {
      if (!PRIORITY_TIERS.includes(params.priority)) throw new Error(`priority must be one of ${PRIORITY_TIERS.join(", ")}`);
      const idx = policy.agents.findIndex((a) => a.id === params.agentId);
      if (idx < 0) throw new Error("Agent not in policy");
      const agents = [...policy.agents];
      const entry = { ...agents[idx] };
      if (params.priority === "standard") delete entry.priority;
      else entry.priority = params.priority;
      agents[idx] = entry;
      nextPolicy = { ...policy, agents };
      await deps.save(nextPolicy, policyPath);
      await deps.log(`PRIORITY ${entry.name} set to ${params.priority}`);
      break;
    }
    case "accept-agent":
      nextPolicy = await acceptEnrolled({ policy, policyPath, agentId: params.agentId, roleGroup: params.roleGroup ?? null, save: deps.save });
      break;
    case "estimate": {
      const { agentsById, runs } = await liveContext();
      const prompt = buildAdvisorPrompt({
        policy,
        available: catalog.available,
        newModels: catalog.newModels,
        stats: modelRunStats(runs, agentsById),
        quotas: state.quotas,
      });
      const adv = catalogSettings(policy).advisor;
      result = {
        estimatedTokens: estimateAdvisorTokens(prompt, catalog.advisorRuns.filter((r) => (r.model ?? adv.model) === adv.model)),
        model: adv.model,
        provider: adv.provider ?? "codex",
      };
      break;
    }
    case "config-read":
      result = readConfig({ policy, catalog });
      break;
    case "config-simulate":
      result = await simulateConfig({ policy, state, view: params.view });
      break;
    case "config-preview":
      result = previewConfig({ policy, catalog, view: params.view, baseVersion: params.baseVersion ?? null });
      break;
    case "config-apply": {
      const res = await applyConfigEdit({
        policy,
        policyPath,
        catalog,
        view: params.view,
        baseVersion: params.baseVersion ?? null,
        confirmWarnings: params.confirmWarnings === true,
        careful: params.careful === true,
        deps: presmoke
          ? { ...deps, smoke: async (args) => presmoke[`${args.provider}:${args.model}`] ?? deps.smoke(args) }
          : deps,
      });
      nextPolicy = res.policy;
      catalog = res.catalog;
      result = { ...res.result, config: readConfig({ policy: nextPolicy, catalog }) };
      break;
    }
    default:
      throw new Error(`Unknown catalog action "${kind}"`);
  }

  if (!readOnly) await saveState({ ...state, catalog }, statePath);
  return { result, policy: nextPolicy, catalog };
}

/** Dashboard view of the models table, suggestions, rollout and history. */
export function buildCatalogView(policy, catalogState, agentsById = new Map()) {
  if (!isCatalogPolicy(policy)) return null;
  const settings = catalogSettings(policy);
  const catalog = normalizeCatalogState(catalogState);
  const runsTotal = catalog.advisorRuns.reduce((sum, r) => sum + (r.tokens ?? 0), 0);
  return {
    settings: {
      enabled: settings.enabled,
      mode: settings.mode,
      autoEnroll: settings.autoEnroll,
      trigger: settings.advisor.trigger,
      everyHours: settings.advisor.everyHours,
      advisorModel: settings.advisor.model,
      advisorProvider: settings.advisor.provider ?? "codex",
      available: catalog.available ?? {},
      protectedModels: settings.protectedModels,
    },
    models: policy.models,
    roleGroups: Object.fromEntries(
      Object.entries(policy.roleGroups).map(([g, def]) => [
        g,
        { ranks: def.ranks, agents: (policy.agents ?? []).filter((a) => a.roleGroup === g).length },
      ]),
    ),
    smoke: catalog.smoke,
    discovery: {
      scannedAt: catalog.scannedAt,
      newModels: catalog.newModels,
      goneModels: catalog.goneModels,
      notListed: catalog.notListed,
      providerOnly: catalog.providerOnly ?? [],
      codexCacheAt: catalog.codexCacheAt ?? null,
    },
    suggestions: [...catalog.suggestions].reverse().slice(0, 10).map((s) => ({
      id: s.id,
      createdAt: s.createdAt,
      source: s.source,
      summary: s.summary,
      changes: s.changes,
      valid: s.valid,
      errors: s.errors,
      needsApproval: s.needsApproval,
      affected: s.affected,
      status: s.status,
    })),
    rollout: catalog.rollout
      ? {
          summary: catalog.rollout.summary,
          startedAt: catalog.rollout.startedAt,
          phase: catalog.rollout.phase,
          total: catalog.rollout.affected.length,
          moved: Object.keys(catalog.rollout.allowed).length,
          canaries: catalog.rollout.canaries.map((id) => catalog.rollout.affected.find((a) => a.id === id)?.name ?? id),
          waiting: catalog.rollout.affected
            .filter((a) => !Object.hasOwn(catalog.rollout.allowed, a.id))
            .map((a) => a.name),
        }
      : null,
    audit: [...catalog.audit].reverse().slice(0, 15).map(({ before, after, ...rest }) => rest),
    canUndo: catalog.audit.some((e) => e.kind === "apply" && !e.undoneAt),
    advisor: {
      lastRunAt: catalog.lastAdvisorAt,
      // Newest first; each run carries its outcome and the AI's summary, plus
      // what later happened to the suggestion it made (pending, applied, ...).
      runs: [...catalog.advisorRuns]
        .reverse()
        .slice(0, 5)
        .map((r) => ({ ...r, suggestionStatus: r.suggestionId ? (catalog.suggestions.find((x) => x.id === r.suggestionId)?.status ?? null) : null })),
      totalTokens: runsTotal,
      runCount: catalog.advisorRuns.length,
    },
    autoAdded: (policy.agents ?? [])
      .filter((a) => a.autoAdded)
      .map((a) => ({ id: a.id, name: a.name, roleGroup: a.roleGroup, pin: a.pin ?? null, addedAt: a.autoAdded })),
    unenrolled: catalog.unenrolled ?? [],
    lastError: catalog.lastError,
  };
}
