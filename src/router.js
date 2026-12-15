import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fetchAgents, fetchRecentRuns, patchAgent, resetAgentSession } from "./paperclip.js";
import { buildCleanAdapterConfig, profileMatchesAgent, selectProfileForAgent } from "./planner.js";
import { signInExpiryWarning } from "./claude-gate.js";
import { collectQuotaSnapshotWithState } from "./probes.js";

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

export async function saveState(state, statePath = DEFAULT_STATE_PATH) {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, JSON.stringify(state, null, 2), "utf8");
}

export async function appendLog(line, logPath = DEFAULT_LOG_PATH) {
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  await fs.appendFile(logPath, `${new Date().toISOString()} ${line}\n`, "utf8");
}

function redactQuotaError(q) {
  if (!q) return q;
  return { ...q };
}

export async function runReconcileOnce({
  policyPath = DEFAULT_POLICY_PATH,
  statePath = DEFAULT_STATE_PATH,
  logPath = DEFAULT_LOG_PATH,
  dryRun = false,
} = {}) {
  const policy = await loadPolicy(policyPath);
  const prevState = await loadState(statePath);

  const [agents, runs] = await Promise.all([
    fetchAgents(policy.paperclipBaseUrl, policy.companyId),
    fetchRecentRuns(policy.paperclipBaseUrl, policy.companyId, 60),
  ]);
  const agentsById = new Map(agents.map((a) => [a.id, a]));

  const snapshot = await collectQuotaSnapshotWithState({
    commands: policy.commands,
    runs,
    agentsById,
    reactiveCooldownMin: policy.thresholds.reactiveCooldownMin ?? 20,
    claudeProbeState: prevState.claudeProbe ?? null,
    // Dry runs preview with the saved Claude reading so they never spend a probe.
    allowClaudeProbe: !dryRun,
  });
  const quotas = snapshot.quotas;
  const claudeProbe = snapshot.claudeProbe;
  if (!dryRun && snapshot.claudeProbed) {
    if (claudeProbe?.tokenRenewedAt === claudeProbe?.lastAttemptAt) {
      await appendLog("CLAUDE TOKEN renewed via `claude auth status`", logPath);
    }
    if (claudeProbe?.renewError) {
      await appendLog(`CLAUDE TOKEN renewal failed: ${claudeProbe.renewError}`, logPath);
    }
    if (claudeProbe?.lastError) {
      const backoff = claudeProbe.backoffUntil ? `; backing off until ${claudeProbe.backoffUntil}` : "";
      await appendLog(`CLAUDE PROBE ${claudeProbe.lastError}${backoff}`, logPath);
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

  for (const agentPolicy of policy.agents) {
    const currentAgent = agentsById.get(agentPolicy.id);
    if (!currentAgent) {
      decisions.push({
        agentId: agentPolicy.id,
        name: agentPolicy.name,
        missing: true,
        changed: false,
        deferred: false,
        reason: "agent not found in Paperclip",
      });
      continue;
    }

    const decision = selectProfileForAgent({
      agentPolicy,
      currentAgent,
      quotas,
      thresholds: policy.thresholds,
      previousState: prevState.agentProfiles?.[agentPolicy.id] ?? null,
      commands: policy.commands,
      cwd: policy.cwd,
    });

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

      await patchAgent(policy.paperclipBaseUrl, agentPolicy.id, payload);
      if (decision.adapterChanged) {
        await resetAgentSession(policy.paperclipBaseUrl, agentPolicy.id);
      }

      nextHistory.push({
        at: new Date().toISOString(),
        agentId: agentPolicy.id,
        name: agentPolicy.name,
        fromAdapter: currentAgent.adapterType,
        fromModel: currentAgent.adapterConfig?.model ?? null,
        toAdapter: decision.targetProfile.adapterType,
        toModel: decision.targetProfile.model,
        tier: decision.targetProfile.tier,
        reason: decision.reason,
        sessionReset: decision.adapterChanged,
      });
      await appendLog(
        `SWITCH ${agentPolicy.name}: ${currentAgent.adapterType}/${currentAgent.adapterConfig?.model} -> ${decision.targetProfile.adapterType}/${decision.targetProfile.model} (${decision.reason})`,
        logPath,
      );
    } else if (decision.deferred && !dryRun) {
      await appendLog(
        `DEFER ${agentPolicy.name} (running): desired ${decision.targetProfile.adapterType}/${decision.targetProfile.model} (${decision.reason})`,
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
      reason: decision.reason,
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
        agentProfiles: nextAgentProfiles,
        history: nextHistory.slice(-50),
      },
      statePath,
    );
  }

  return { policy, quotas, decisions, dryRun };
}

export async function inspectStatus({
  policyPath = DEFAULT_POLICY_PATH,
  statePath = DEFAULT_STATE_PATH,
} = {}) {
  const [policy, savedState] = await Promise.all([loadPolicy(policyPath), loadState(statePath)]);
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

  return { policy, quotas, agentsById, savedState };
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
  policy,
  quotas = {},
  agentsById = new Map(),
  savedState = null,
  policyPath = DEFAULT_POLICY_PATH,
  meta = {},
}) {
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
    const reason =
      savedAgent?.reason ??
      (isDowngrade ? "downgrade active" : isFailover ? "peer failover active" : "peak quality active");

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
      missing: false,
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
