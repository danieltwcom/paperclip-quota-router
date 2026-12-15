const CLAUDE_CLI_MODELS = new Set([
  "claude-fable-5-2",
  "claude-mythos-5",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-4-5",
]);

function bucketStatus(bucketName, quotas, thresholds, reactiveBuckets = null) {
  const q = quotas?.[bucketName];
  if (!q) return "unknown";
  if (q.reactiveExhausted || reactiveBuckets?.has(bucketName)) return "hard";
  if (!q.ok || typeof q.worstUsedPct !== "number" || !Number.isFinite(q.worstUsedPct)) {
    return "unknown";
  }
  if (q.worstUsedPct >= thresholds.hardPct) return "hard";
  if (q.worstUsedPct >= thresholds.softPct) return "soft";
  if (q.worstUsedPct > thresholds.restorePct) return "elevated";
  return "healthy";
}

function evaluateProfile(profile, quotas, thresholds, reactiveBuckets) {
  const buckets = Array.isArray(profile.buckets) ? profile.buckets : [];
  let worstStatus = "healthy";
  let blockingBucket = null;
  let worstPct = null;

  for (const b of buckets) {
    const status = bucketStatus(b, quotas, thresholds, reactiveBuckets);
    const pct = quotas?.[b]?.worstUsedPct ?? null;
    if (typeof pct === "number" && (worstPct === null || pct > worstPct)) {
      worstPct = pct;
    }
    if (status === "hard") {
      return {
        hardBlocked: true,
        unknown: false,
        softBlocked: true,
        elevated: true,
        status: "hard",
        bucket: b,
        pct,
      };
    }
    if (status === "unknown") {
      worstStatus = "unknown";
      blockingBucket = blockingBucket ?? b;
    } else if (status === "soft" && worstStatus !== "unknown") {
      worstStatus = "soft";
      blockingBucket = blockingBucket ?? b;
    } else if (status === "elevated" && worstStatus === "healthy") {
      worstStatus = "elevated";
      blockingBucket = blockingBucket ?? b;
    }
  }

  return {
    hardBlocked: false,
    unknown: worstStatus === "unknown",
    softBlocked: worstStatus === "soft" && profile.softShiftToPeer === true,
    elevated: worstStatus === "elevated" || worstStatus === "soft",
    status: worstStatus,
    bucket: blockingBucket,
    pct: worstPct,
  };
}

export function profileMatchesAgent(agent, profile) {
  if (!agent || !profile) return false;
  if (agent.adapterType !== profile.adapterType) return false;
  const cfg = agent.adapterConfig || {};
  if ((cfg.model ?? "") !== profile.model) return false;

  if (profile.adapterType === "codex_local") {
    return (
      (cfg.modelReasoningEffort ?? "") === (profile.modelReasoningEffort ?? "high") &&
      cfg.engine === "cli" &&
      cfg.dangerouslyBypassApprovalsAndSandbox === true &&
      cfg.fastMode === false &&
      !/claude/i.test(String(cfg.command ?? ""))
    );
  }
  if (profile.adapterType === "claude_local") {
    return (
      (cfg.effort ?? "") === (profile.effort ?? "high") &&
      cfg.engine === "cli" &&
      cfg.dangerouslySkipPermissions === true
    );
  }
  if (profile.adapterType === "agy_local") {
    return (
      (cfg.swarmMode ?? "off") === (profile.swarmMode ?? "off") &&
      !cfg.env?.GEMINI_API_KEY
    );
  }
  return true;
}

/**
 * Check whether an agent config still needs non-model hygiene reconciliation.
 */
export function needsConfigHygiene(agent, profile, commands, cwd) {
  const cfg = agent?.adapterConfig || {};
  if (cfg.cwd !== cwd) return true;
  if (!profileMatchesAgent(agent, profile)) return true;

  if (profile.adapterType === "codex_local" && cfg.command !== commands.codex) return true;
  if (profile.adapterType === "claude_local" && cfg.command !== commands.claude) return true;
  if (profile.adapterType === "agy_local") {
    if ((cfg.modelProvider ?? "") !== "") return true;
    if ((cfg.skillsScope ?? "") !== "agent") return true;
    if (profile.swarmMode === "on_demand") {
      if ((cfg.swarmWorkerModel ?? "") !== (profile.swarmWorkerModel ?? "")) return true;
      if ((cfg.swarmMaxWorkers ?? null) !== (profile.swarmMaxWorkers ?? null)) return true;
      if ((cfg.swarmWorkspace ?? "") !== (profile.swarmWorkspace ?? "")) return true;
    }
  }
  return false;
}

/**
 * Quality-first profile selector:
 * 1. Walks ascending qualityRank (1 -> 2 -> 3).
 * 2. Within a rank, tries to pick an unblocked profile not hitting softShiftToPeer.
 * 3. If softShiftToPeer triggers but NO same-rank peer is completely unblocked under softPct,
 *    keeps a same-rank profile (< hardPct) rather than downgrading qualityRank.
 * 4. Only advances to the next worse qualityRank when EVERY profile at the current rank
 *    is hard-blocked (>= hardPct / reactive) or unknown.
 * 5. Enforces restorePct hysteresis so promotions don't flap in the 71..92% band.
 */
export function selectProfileForAgent({
  agentPolicy,
  currentAgent,
  quotas,
  thresholds,
  previousState = null,
  reactiveBuckets = null,
  commands,
  cwd,
}) {
  const profiles = agentPolicy.profiles;
  const activeIdxFromConfig = profiles.findIndex((p) => profileMatchesAgent(currentAgent, p));
  const currentIdx =
    activeIdxFromConfig >= 0
      ? activeIdxFromConfig
      : typeof previousState?.activeIndex === "number"
        ? previousState.activeIndex
        : 0;

  const evals = profiles.map((p) => evaluateProfile(p, quotas, thresholds, reactiveBuckets));
  const ranks = [...new Set(profiles.map((p, i) => p.qualityRank ?? i + 1))].sort((a, b) => a - b);

  let targetIndex = -1;
  const skippedReasons = [];

  for (const rank of ranks) {
    const indicesInRank = [];
    for (let i = 0; i < profiles.length; i += 1) {
      if ((profiles[i].qualityRank ?? i + 1) === rank) indicesInRank.push(i);
    }

    // Pass 1 within rank: strictly respect softShiftToPeer
    let chosenInRank = indicesInRank.find((i) => !evals[i].hardBlocked && !evals[i].unknown && !evals[i].softBlocked);

    // Pass 2 within rank: never downgrade qualityRank solely for soft pressure;
    // reuse any non-hard-blocked profile in this SAME rank if Pass 1 found none.
    if (chosenInRank === undefined) {
      chosenInRank = indicesInRank.find((i) => !evals[i].hardBlocked && !evals[i].unknown);
    }

    if (chosenInRank !== undefined) {
      targetIndex = chosenInRank;
      break;
    }

    for (const i of indicesInRank) {
      skippedReasons.push(
        `profile[${i}](r${rank}:${profiles[i].model})=${evals[i].status}:${evals[i].bucket ?? "?"}@${evals[i].pct ?? "?"}%`,
      );
    }
  }

  // Probe hiccup fail-safe: hold current profile if its bucket is unknown (not reactive failure)
  if (currentIdx >= 0 && currentIdx < profiles.length && evals[currentIdx].unknown) {
    targetIndex = currentIdx;
  } else if (targetIndex >= 0 && currentIdx >= 0 && currentIdx < profiles.length && targetIndex < currentIdx) {
    // Hysteresis when stepping UP (to a better rank or earlier peer):
    // hold current profile if current is still unblocked AND target is in elevated band (> restorePct).
    const curEval = evals[currentIdx];
    const tgtEval = evals[targetIndex];
    const currentIsUsable = !curEval.hardBlocked && !curEval.unknown;
    if (currentIsUsable && tgtEval.elevated) {
      targetIndex = currentIdx;
    }
  }

  let allExhausted = false;
  if (targetIndex < 0) {
    allExhausted = true;
    targetIndex = currentIdx >= 0 && currentIdx < profiles.length ? currentIdx : 0;
  }

  const targetProfile = profiles[targetIndex];
  const hygieneNeeded = needsConfigHygiene(currentAgent, targetProfile, commands, cwd);
  const adapterChanged = currentAgent.adapterType !== targetProfile.adapterType;
  const changed = !profileMatchesAgent(currentAgent, targetProfile) || hygieneNeeded;
  const deferred = changed && currentAgent.status === "running";

  const homeRank = profiles[0].qualityRank ?? 1;
  const chosenRank = targetProfile.qualityRank ?? 1;
  const chosenEval = evals[targetIndex];

  const reason = allExhausted
    ? `all pools exhausted/unavailable (${skippedReasons.join("; ")}); holding ${targetProfile.model}`
    : targetIndex === 0
      ? chosenEval.unknown
        ? `probe unknown (${chosenEval.bucket}); holding peak ${targetProfile.model}`
        : "peak quality active"
      : chosenRank === homeRank
        ? `${skippedReasons.length ? skippedReasons.join("; ") + "; " : ""}peer failover within quality rank ${chosenRank} -> ${targetProfile.model}`
        : `${skippedReasons.join("; ")} -> quality rank ${chosenRank} downgrade ${targetProfile.model}`;

  return {
    agentId: agentPolicy.id,
    name: agentPolicy.name,
    previousIndex: activeIdxFromConfig,
    targetIndex,
    targetProfile,
    adapterChanged,
    changed,
    deferred,
    reason,
  };
}

function pickPreserved(cfg, keys) {
  const out = {};
  for (const k of keys) {
    if (cfg && cfg[k] !== undefined) out[k] = cfg[k];
  }
  return out;
}

/**
 * Build a clean, adapter-specific `adapterConfig` that never echoes `"***REDACTED***"`
 * or leaks legacy keys across adapters.
 */
export function buildCleanAdapterConfig({ currentConfig = {}, profile, commands, cwd }) {
  const base = {
    ...pickPreserved(currentConfig, [
      "timeoutSec",
      "graceSec",
      "paperclipSkillSync",
      "instructionsFilePath",
      "instructionsRootPath",
      "instructionsEntryFile",
      "instructionsBundleMode",
    ]),
    cwd,
    env: {},
  };

  if (profile.adapterType === "codex_local") {
    return {
      ...base,
      command: commands.codex,
      engine: "cli",
      model: profile.model,
      modelReasoningEffort: profile.modelReasoningEffort ?? "high",
      fastMode: false,
      dangerouslyBypassApprovalsAndSandbox: true,
    };
  }

  if (profile.adapterType === "claude_local") {
    // Models come from the table (and discovery) now; accept any claude-* id.
    if (!CLAUDE_CLI_MODELS.has(profile.model) && !/^claude-[a-z0-9.-]+$/i.test(profile.model)) {
      throw new Error(`Unsupported claude_local model in policy: ${profile.model}`);
    }
    return {
      ...base,
      command: commands.claude,
      engine: "cli",
      model: profile.model,
      effort: profile.effort ?? "high",
      dangerouslySkipPermissions: true,
      maxTurnsPerRun: currentConfig.maxTurnsPerRun ?? 1000,
    };
  }

  if (profile.adapterType === "agy_local") {
    const agyCfg = {
      ...base,
      model: profile.model,
      effort: "",
      modelProvider: "",
      fallbackToGeminiApiKey: "",
      skillsScope: currentConfig.skillsScope || "agent",
      swarmMode: profile.swarmMode ?? "off",
    };
    if (agyCfg.swarmMode === "on_demand") {
      if (profile.swarmWorkerModel) agyCfg.swarmWorkerModel = profile.swarmWorkerModel;
      if (typeof profile.swarmMaxWorkers === "number") agyCfg.swarmMaxWorkers = profile.swarmMaxWorkers;
      if (profile.swarmWorkspace) agyCfg.swarmWorkspace = profile.swarmWorkspace;
    }
    return agyCfg;
  }

  throw new Error(`Unsupported adapterType in policy: ${profile.adapterType}`);
}
