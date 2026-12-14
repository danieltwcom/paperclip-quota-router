import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fetchAgents, fetchRecentRuns, patchAgent, resetAgentSession } from "./paperclip.js";
import { buildCleanAdapterConfig, selectProfileForAgent } from "./planner.js";
import { collectQuotaSnapshot } from "./probes.js";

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

  const quotas = await collectQuotaSnapshot({
    commands: policy.commands,
    runs,
    agentsById,
    reactiveCooldownMin: policy.thresholds.reactiveCooldownMin ?? 20,
  });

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
  const quotas = await collectQuotaSnapshot({
    commands: policy.commands,
    runs,
    agentsById,
    reactiveCooldownMin: policy.thresholds.reactiveCooldownMin ?? 20,
  });

  return { policy, quotas, agentsById, savedState };
}
