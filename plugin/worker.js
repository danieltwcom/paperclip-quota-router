import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";

import fs from "node:fs";
import path from "node:path";

import { fetchAgents } from "../src/paperclip.js";
import { acquireRouterLock, describeHolder, releaseRouterLock } from "../src/instance-lock.js";
import { alertSettings, computeAlerts, syncAlertIssues } from "../src/alerts.js";
import { boardAlertSettings, runBoardAlertCheck, sendTestBoardAlert } from "../src/board-alerts.js";
import {
  DEFAULT_POLICY_PATH,
  appendLog,
  buildDashboardSnapshot,
  catalogWorkStatus,
  inspectStatus,
  loadPolicy,
  loadState,
  runCatalogAction,
  runReconcileOnce,
} from "../src/router.js";

const CACHE_TTL_MS = 60_000;
const STARTUP_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const LOADED_AT_MS = Date.now();

/** Code files the worker has loaded; if any changed on disk since start, a reload is needed. */
export function codeChangedSince(loadedAtMs, root = REPO_ROOT) {
  const files = [path.join(root, "plugin", "worker.js"), path.join(root, "plugin", "manifest.js")];
  try {
    for (const f of fs.readdirSync(path.join(root, "src"))) if (f.endsWith(".js")) files.push(path.join(root, "src", f));
  } catch {
    return false;
  }
  return files.some((f) => {
    try {
      return fs.statSync(f).mtimeMs > loadedAtMs + 1000;
    } catch {
      return false;
    }
  });
}
const SAVED_STATE_FRESH_MS = 180_000;
// Refresh re-reads the providers only when the last reading is older than this.
const REFRESH_MIN_AGE_MS = 60_000;

function emptyErrorSnapshot(policyPath, errorMessage, meta = {}) {
  return {
    ok: false,
    error: errorMessage,
    lastCheckedAt: meta.lastCheckedAt ?? null,
    reconciling: Boolean(meta.reconciling),
    policyPath,
    pollIntervalSec: 180,
    thresholds: { softPct: 80, hardPct: 93, restorePct: 70, reactiveCooldownMin: 20 },
    lastRunSummary: meta.lastRunSummary ?? null,
    quotas: [],
    agents: [],
    summary: {
      total: 0,
      peak: 0,
      failover: 0,
      downgrade: 0,
      deferred: 0,
      running: 0,
      idle: 0,
      missing: 0,
      byAdapter: { agy_local: 0, codex_local: 0, claude_local: 0 },
    },
    history: [],
  };
}

export function createQuotaRouterPlugin(deps = {}) {
  const api = {
    fetchAgents: deps.fetchAgents ?? fetchAgents,
    appendLog: deps.appendLog ?? appendLog,
    buildDashboardSnapshot: deps.buildDashboardSnapshot ?? buildDashboardSnapshot,
    inspectStatus: deps.inspectStatus ?? inspectStatus,
    loadPolicy: deps.loadPolicy ?? loadPolicy,
    loadState: deps.loadState ?? loadState,
    runReconcileOnce: deps.runReconcileOnce ?? runReconcileOnce,
    runCatalogAction: deps.runCatalogAction ?? runCatalogAction,
    catalogWorkStatus: deps.catalogWorkStatus ?? catalogWorkStatus,
    defaultPolicyPath: deps.defaultPolicyPath ?? DEFAULT_POLICY_PATH,
    acquireLock: deps.acquireLock ?? ((opts) => acquireRouterLock(opts)),
    releaseLock: deps.releaseLock ?? ((opts) => releaseRouterLock(opts)),
    codeChanged: deps.codeChanged ?? (() => codeChangedSince(LOADED_AT_MS)),
    startupDelays: deps.startupDelays ?? STARTUP_RETRY_DELAYS_MS,
    syncAlerts: deps.syncAlerts ?? null,
    runBoardAlertCheck: deps.runBoardAlertCheck ?? runBoardAlertCheck,
    sendTestBoardAlert: deps.sendTestBoardAlert ?? sendTestBoardAlert,
    fetchCompany:
      deps.fetchCompany ??
      (async (baseUrl, companyId) => {
        const res = await fetch(`${baseUrl}/api/companies/${companyId}`, { signal: AbortSignal.timeout(10_000) });
        return res.ok ? res.json() : null;
      }),
  };
  // The company's URL prefix (e.g. "DUS"), for links to the settings page. The
  // dashboard widget's host context has no company prefix, so ask Paperclip once.
  const companyPrefixes = new Map();
  async function companyPrefixFor(policy) {
    const key = `${policy?.paperclipBaseUrl}|${policy?.companyId}`;
    if (!policy?.companyId) return null;
    if (companyPrefixes.has(key)) return companyPrefixes.get(key);
    const company = await api.fetchCompany(policy.paperclipBaseUrl, policy.companyId).catch(() => null);
    const prefix = typeof company?.issuePrefix === "string" && company.issuePrefix.trim() ? company.issuePrefix.trim().toUpperCase() : null;
    if (prefix) companyPrefixes.set(key, prefix);
    return prefix;
  }

  let alertsBlockedUntil = 0;
  let alertsLastError = null;

  /** Turn router state into Paperclip tasks. Best effort: never breaks a reconcile. */
  async function syncAlertsBestEffort(res, savedState) {
    const settings = alertSettings(res.policy);
    if (!settings.enabled || !ctxRef?.issues || Date.now() < alertsBlockedUntil) return;
    try {
      const alerts = computeAlerts({
        policy: res.policy,
        quotas: res.quotas,
        decisions: res.decisions,
        catalog: res.catalog ?? savedState?.catalog ?? null,
        claudeProbe: savedState?.claudeProbe ?? null,
        settings,
      });
      let assigneeUserId = settings.assigneeUserId;
      if (!assigneeUserId) {
        const company = await api.fetchCompany(res.policy.paperclipBaseUrl, res.policy.companyId).catch(() => null);
        assigneeUserId = company?.defaultResponsibleUserId ?? null;
      }
      const sync = api.syncAlerts ?? syncAlertIssues;
      const out = await sync({ issues: ctxRef.issues, companyId: res.policy.companyId, alerts, assigneeUserId });
      for (const k of out.created) await api.appendLog(`ALERT opened task: ${k}`).catch(() => {});
      for (const k of out.closed) await api.appendLog(`ALERT closed task: ${k}`).catch(() => {});
      alertsLastError = null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== alertsLastError) {
        await api.appendLog(`ALERT tasks unavailable: ${message} (approve the plugin's task permissions in Paperclip; retrying hourly)`).catch(() => {});
      }
      alertsLastError = message;
      alertsBlockedUntil = Date.now() + 3600_000;
    }
  }

  // Board alerts: a Windows pop-up (and phone push) when something in the
  // Paperclip Inbox is waiting on the person. Runs on its own timer, apart from
  // the 3-minute reconcile, so a question is announced within a minute.
  let boardTimer = null;
  let boardCheckRunning = false;
  let boardLastError = null;
  let boardLastResult = null;

  async function boardAlertTick() {
    if (shuttingDown || boardCheckRunning) return;
    boardCheckRunning = true;
    let pollSeconds = 60;
    try {
      const policy = await api.loadPolicy(resolvePolicyPath());
      const settings = boardAlertSettings(policy);
      pollSeconds = Math.max(20, Number(settings.pollSeconds) || 60);
      const out = await api.runBoardAlertCheck({ policy });
      boardLastResult = { at: new Date().toISOString(), ...out, note: undefined };
      if (out.announced) {
        const failed = [out.desktop, out.phone].filter((r) => r && !r.ok).map((r) => r.error);
        await api
          .appendLog(`BOARD ALERT ${out.announced} item(s) waiting on you: ${out.note?.body.replace(/\n/g, " | ")}${failed.length ? ` (delivery failed: ${failed.join("; ")})` : ""}`)
          .catch(() => {});
      }
      if (boardLastError) await api.appendLog("BOARD ALERT checks working again").catch(() => {});
      boardLastError = null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== boardLastError) await api.appendLog(`BOARD ALERT check failed: ${message}`).catch(() => {});
      boardLastError = message;
    } finally {
      boardCheckRunning = false;
      if (!shuttingDown) {
        boardTimer = setTimeout(boardAlertTick, pollSeconds * 1000);
        boardTimer.unref?.();
      }
    }
  }

  let ctxRef = null;
  let policyPathOverride = null;
  let cachedInspect = null;
  let inFlightReconcile = null;
  let pendingTrigger = null;
  let debounceTimer = null;
  let startupTimer = null;
  let shuttingDown = false;
  let lastRunSummary = null;
  let lastError = null;

  function resolvePolicyPath() {
    return policyPathOverride || api.defaultPolicyPath;
  }

  function hasDeferredAgents() {
    const profiles = cachedInspect?.savedState?.agentProfiles;
    if (!profiles || typeof profiles !== "object") return false;
    return Object.values(profiles).some((entry) => entry && entry.deferred === true);
  }

  async function logActivityBestEffort(companyId, message, metadata) {
    if (!ctxRef || !companyId) return;
    try {
      await ctxRef.activity.log({
        companyId,
        message,
        entityType: "plugin",
        metadata,
      });
    } catch {
      // Best-effort: activity.log may require company scope in some contexts
    }
  }

  async function executeReconcile(trigger) {
    // Only one router may change agents: refuse while the CLI daemon holds the lock.
    const lock = await api.acquireLock({ kind: "plugin" });
    if (!lock.ok) {
      throw new Error(`${describeHolder(lock.holder)} is already routing agents; stop it so the plugin can take over`);
    }
    const policyPath = resolvePolicyPath();
    const res = await api.runReconcileOnce({ policyPath, dryRun: false });
    const [agents, savedState] = await Promise.all([
      api.fetchAgents(res.policy.paperclipBaseUrl, res.policy.companyId),
      api.loadState(),
    ]);
    const agentsById = new Map(agents.map((a) => [a.id, a]));
    const checkedAt = savedState?.lastCheckedAt ?? new Date().toISOString();

    cachedInspect = {
      atMs: Date.now(),
      policyPath,
      policy: res.policy,
      quotas: res.quotas,
      agentsById,
      savedState,
    };

    const switched = res.decisions.filter((d) => d.changed && !d.deferred);
    const deferred = res.decisions.filter((d) => d.deferred);
    lastRunSummary = {
      at: checkedAt,
      trigger,
      total: res.decisions.length,
      changed: switched.length,
      deferred: deferred.length,
      error: null,
    };
    lastError = null;

    if (switched.length > 0) {
      for (const d of switched) {
        ctxRef?.logger.info("Quota router switched agent profile", {
          trigger,
          agentId: d.agentId,
          name: d.name,
          adapterType: d.targetProfile.adapterType,
          model: d.targetProfile.model,
          reason: d.reason,
        });
      }
      await logActivityBestEffort(
        res.policy.companyId,
        `Quota Router switched ${switched.length} agent(s): ${switched
          .map((d) => `${d.name} -> ${d.targetProfile.adapterType}/${d.targetProfile.model}`)
          .join(", ")}`,
        {
          trigger,
          switchedCount: switched.length,
          deferredCount: deferred.length,
        },
      );
    }

    await syncAlertsBestEffort(res, savedState);
    followCatalogWork(res.catalogWork);
    return { res, agentsById, savedState };
  }

  async function runSerializedReconcile(trigger) {
    if (shuttingDown) return null;

    if (inFlightReconcile) {
      pendingTrigger = trigger;
      return inFlightReconcile;
    }

    inFlightReconcile = (async () => {
      try {
        let currentTrigger = trigger;
        let lastResult = null;
        while (!shuttingDown && currentTrigger) {
          pendingTrigger = null;
          lastResult = await executeReconcile(currentTrigger);
          currentTrigger = pendingTrigger;
        }
        return lastResult;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lastError = message;
        lastRunSummary = {
          at: new Date().toISOString(),
          trigger,
          total: cachedInspect?.policy?.agents?.length ?? 0,
          changed: 0,
          deferred: 0,
          error: message,
        };
        ctxRef?.logger.error("Quota router reconcile failed", { trigger, error: message });
        await api.appendLog(`ERROR (${trigger}) ${message}`).catch(() => {});
        throw err;
      } finally {
        inFlightReconcile = null;
      }
    })();

    return inFlightReconcile;
  }

  /** When a background scan or analysis finishes, show it, and re-check if it changed the table. */
  function onCatalogWorkDone(out) {
    cachedInspect = null;
    if (out?.policyChanged) scheduleDebouncedReconcile("catalog:auto-apply", 500);
  }

  function followCatalogWork(work) {
    if (!work || typeof work.then !== "function") return;
    work.then(onCatalogWorkDone, () => {});
  }

  function scheduleDebouncedReconcile(trigger, delayMs = 2000) {
    if (shuttingDown) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runSerializedReconcile(trigger).catch(() => {});
    }, delayMs);
    debounceTimer.unref?.();
  }

  async function getSnapshot({ fresh = false } = {}) {
    const policyPath = resolvePolicyPath();
    try {
      const now = Date.now();
      let policy;
      let quotas;
      let agentsById;
      let savedState;

      const cacheFresh =
        !fresh &&
        cachedInspect &&
        cachedInspect.policyPath === policyPath &&
        now - cachedInspect.atMs <= CACHE_TTL_MS;

      if (cacheFresh) {
        policy = cachedInspect.policy;
        quotas = cachedInspect.quotas;
        savedState = await api.loadState();
        const agents = await api.fetchAgents(policy.paperclipBaseUrl, policy.companyId);
        agentsById = new Map(agents.map((a) => [a.id, a]));
      } else if (!fresh) {
        const [loadedPolicy, loadedState] = await Promise.all([
          api.loadPolicy(policyPath),
          api.loadState(),
        ]);
        const stateAgeMs = loadedState?.lastCheckedAt
          ? now - Date.parse(loadedState.lastCheckedAt)
          : Infinity;
        const hasUsableSavedQuotas =
          Number.isFinite(stateAgeMs) &&
          stateAgeMs >= 0 &&
          stateAgeMs <= SAVED_STATE_FRESH_MS &&
          loadedState?.quotas &&
          Object.keys(loadedState.quotas).length > 0;

        // While a check is running it will save fresh readings in a few seconds:
        // show the saved ones now instead of probing the providers a second time.
        const checkRunning = Boolean(inFlightReconcile) && loadedState?.quotas && Object.keys(loadedState.quotas).length > 0;
        if (hasUsableSavedQuotas || checkRunning) {
          policy = loadedPolicy;
          quotas = loadedState.quotas;
          savedState = loadedState;
          const agents = await api.fetchAgents(policy.paperclipBaseUrl, policy.companyId);
          agentsById = new Map(agents.map((a) => [a.id, a]));
          cachedInspect = {
            atMs: now - Math.min(Number.isFinite(stateAgeMs) ? Math.max(0, stateAgeMs) : CACHE_TTL_MS, CACHE_TTL_MS),
            policyPath,
            policy,
            quotas,
            agentsById,
            savedState,
          };
        } else {
          const live = await api.inspectStatus({ policyPath });
          policy = live.policy;
          quotas = live.quotas;
          agentsById = live.agentsById;
          savedState = live.savedState;
          cachedInspect = {
            atMs: now,
            policyPath,
            policy,
            quotas,
            agentsById,
            savedState,
          };
        }
      } else {
        const live = await api.inspectStatus({ policyPath });
        policy = live.policy;
        quotas = live.quotas;
        agentsById = live.agentsById;
        savedState = live.savedState;
        cachedInspect = {
          atMs: now,
          policyPath,
          policy,
          quotas,
          agentsById,
          savedState,
        };
      }

      lastError = null;
      const companyPrefix = await companyPrefixFor(policy);
      const snapshot = api.buildDashboardSnapshot({
        policy,
        quotas,
        agentsById,
        savedState,
        policyPath,
        meta: {
          reconciling: Boolean(inFlightReconcile),
          codeStale: api.codeChanged(),
          lastCheckedAt:
            savedState?.lastCheckedAt ??
            (cachedInspect ? new Date(cachedInspect.atMs).toISOString() : null),
          lastRunSummary,
        },
      });
      return { ...snapshot, companyPrefix, catalogWork: api.catalogWorkStatus() };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      lastError = message;
      return emptyErrorSnapshot(policyPath, message, {
        reconciling: Boolean(inFlightReconcile),
        lastCheckedAt: cachedInspect?.savedState?.lastCheckedAt ?? null,
        lastRunSummary,
      });
    }
  }

  return definePlugin({
    async setup(ctx) {
      ctxRef = ctx;
      shuttingDown = false;

      ctx.jobs.register("reconcile-quotas", async (job) => {
        await runSerializedReconcile(`job:${job.trigger}`);
      });

      ctx.events.on("agent.run.failed", async () => {
        scheduleDebouncedReconcile("event:agent.run.failed", 2500);
      });

      ctx.events.on("agent.status_changed", async () => {
        if (hasDeferredAgents()) {
          scheduleDebouncedReconcile("event:agent.status_changed", 1500);
        }
      });

      ctx.events.on("agent.run.finished", async () => {
        if (hasDeferredAgents()) {
          scheduleDebouncedReconcile("event:agent.run.finished", 1500);
        }
      });

      ctx.data.register("snapshot", async (params) => {
        return getSnapshot({ fresh: params?.fresh === true });
      });

      // Refresh re-reads the providers (Gemini takes ~6 s) only when the last
      // reading is over a minute old; otherwise it returns that reading at once.
      ctx.actions.register("refresh", async () => {
        const saved = await api.loadState().catch(() => null);
        const lastMs = Math.max(cachedInspect?.atMs ?? 0, Date.parse(saved?.lastCheckedAt ?? "") || 0);
        return getSnapshot({ fresh: Date.now() - lastMs > REFRESH_MIN_AGE_MS });
      });

      ctx.actions.register("dry-run", async () => {
        const policyPath = resolvePolicyPath();
        const dry = await api.runReconcileOnce({ policyPath, dryRun: true });
        const [agents, savedState] = await Promise.all([
          api.fetchAgents(dry.policy.paperclipBaseUrl, dry.policy.companyId),
          api.loadState(),
        ]);
        const agentsById = new Map(agents.map((a) => [a.id, a]));
        cachedInspect = {
          atMs: Date.now(),
          policyPath,
          policy: dry.policy,
          quotas: dry.quotas,
          agentsById,
          savedState,
        };
        const snapshot = api.buildDashboardSnapshot({
          policy: dry.policy,
          quotas: dry.quotas,
          agentsById,
          savedState,
          policyPath,
          meta: {
            reconciling: Boolean(inFlightReconcile),
            lastCheckedAt: new Date().toISOString(),
            lastRunSummary,
          },
        });
        const items = dry.decisions
          .filter((d) => d.changed || d.deferred)
          .map((d) => ({
            agentId: d.agentId,
            name: d.name,
            deferred: Boolean(d.deferred),
            adapterChanged: Boolean(d.adapterChanged),
            targetAdapter: d.targetProfile?.adapterType ?? null,
            targetModel: d.targetProfile?.model ?? null,
            reason: d.explain?.summary || d.reason,
          }));
        return {
          snapshot,
          planned: {
            total: dry.decisions.length,
            wouldChange: dry.decisions.filter((d) => d.changed && !d.deferred).length,
            deferred: dry.decisions.filter((d) => d.deferred).length,
            items,
          },
        };
      });

      // Models table actions from the dashboard: approve, reject, undo, rollback,
      // promote, settings, accept-agent, analyze, scan, estimate.
      ctx.actions.register("catalog", async (params) => {
        const { kind, ...rest } = params ?? {};
        const policyPath = resolvePolicyPath();
        const out = await api.runCatalogAction(kind, rest, { policyPath, onBackgroundDone: onCatalogWorkDone });
        cachedInspect = null;
        if (["approve", "undo", "rollback", "promote", "accept-agent"].includes(kind)) {
          scheduleDebouncedReconcile(`catalog:${kind}`, 500);
        }
        const snapshot = await getSnapshot({ fresh: false });
        return { snapshot, result: out?.result ?? null };
      });

      // Settings page: read the editable config, preview a draft, apply it.
      ctx.data.register("config", async () => {
        const out = await api.runCatalogAction("config-read", {}, { policyPath: resolvePolicyPath() });
        return out?.result ?? null;
      });

      ctx.actions.register("config", async (params) => {
        const { kind, ...rest } = params ?? {};
        if (!["read", "preview", "simulate", "apply"].includes(kind)) throw new Error(`Unknown config action "${kind}"`);
        const out = await api.runCatalogAction(`config-${kind}`, rest, { policyPath: resolvePolicyPath() });
        if (kind === "apply" && out?.result?.saved) {
          cachedInspect = null;
          scheduleDebouncedReconcile("config:apply", 500);
        }
        return out?.result ?? null;
      });

      ctx.actions.register("test-board-alert", async () => {
        const policy = await api.loadPolicy(resolvePolicyPath());
        return api.sendTestBoardAlert({ policy });
      });

      ctx.actions.register("reconcile", async () => {
        await runSerializedReconcile("manual");
        const snapshot = await getSnapshot({ fresh: false });
        return {
          snapshot,
          applied: lastRunSummary,
        };
      });

      ctx.logger.info("Quota router plugin worker started", {
        policyPath: resolvePolicyPath(),
      });
      await api.appendLog("Quota router plugin worker started").catch(() => {});

      // Paperclip may still be starting when the worker loads: retry with backoff.
      const startupAttempt = (attempt) => {
        startupTimer = setTimeout(async () => {
          startupTimer = null;
          if (shuttingDown) return;
          try {
            await runSerializedReconcile(attempt === 0 ? "startup" : `startup-retry-${attempt}`);
          } catch {
            if (attempt + 1 < api.startupDelays.length) startupAttempt(attempt + 1);
          }
        }, api.startupDelays[attempt]);
        startupTimer.unref?.();
      };
      startupAttempt(0);

      boardTimer = setTimeout(boardAlertTick, 15_000);
      boardTimer.unref?.();
    },

    async onValidateConfig(config) {
      if (config?.policyPath !== undefined && typeof config.policyPath !== "string") {
        return { ok: false, errors: ["policyPath must be a string"] };
      }
      return { ok: true };
    },

    async onConfigChanged(newConfig) {
      if (typeof newConfig?.policyPath === "string") {
        policyPathOverride = newConfig.policyPath.trim() || null;
      } else if (newConfig?.policyPath === undefined || newConfig?.policyPath === null) {
        policyPathOverride = null;
      }
      cachedInspect = null;
    },

    async onHealth() {
      return {
        status: lastError ? "degraded" : "ok",
        message: lastError
          ? `Last reconcile error: ${lastError}`
          : lastRunSummary
            ? `Last run (${lastRunSummary.trigger}): ${lastRunSummary.changed} switched, ${lastRunSummary.deferred} deferred`
            : "Quota router plugin active",
        details: {
          policyPath: resolvePolicyPath(),
          lastCheckedAt: cachedInspect?.savedState?.lastCheckedAt ?? null,
          reconciling: Boolean(inFlightReconcile),
          lastRunSummary,
          lastError,
          alertsError: alertsLastError,
          boardAlerts: { lastResult: boardLastResult, lastError: boardLastError },
        },
      };
    },

    async onShutdown() {
      shuttingDown = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
      }
      if (boardTimer) {
        clearTimeout(boardTimer);
        boardTimer = null;
      }
      await api.releaseLock({}).catch(() => {});
      ctxRef?.logger.info("Quota router plugin worker stopped");
      await api.appendLog("Quota router plugin worker stopped").catch(() => {});
    },
  });
}

const plugin = createQuotaRouterPlugin();
export default plugin;
runWorker(plugin, import.meta.url);
