import os from "node:os";
import path from "node:path";

/**
 * Windows system variables that shell commands run by Codex need.
 *
 * Paperclip's codex_local adapter launches Codex with
 * `shell_environment_policy.include_only=[...]`, built from a POSIX-style list
 * (PATH, HOME, TEMP, ...) plus the keys of adapterConfig.env. On Windows that
 * drops SystemRoot, windir, USERPROFILE, APPDATA and friends from every command
 * Codex runs, and Windows PowerShell 5.1 then fails to start with
 * "Loading managed Windows PowerShell failed with error 8009001d".
 * Putting them in adapterConfig.env adds them to that allowlist.
 *
 * PSModulePath is left out on purpose: a value inherited from PowerShell 7 breaks
 * Windows PowerShell 5.1's module loading, and 5.1 builds its own when it is absent.
 */
export const WINDOWS_SHELL_ENV_KEYS = [
  "SystemRoot", "windir", "SystemDrive", "ComSpec", "PATHEXT",
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "ProgramData", "ALLUSERSPROFILE", "PUBLIC",
  "ProgramFiles", "ProgramW6432", "CommonProgramFiles", "CommonProgramW6432",
  "USERNAME", "USERDOMAIN", "COMPUTERNAME", "OS",
  "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
];

function envLookup(sourceEnv, key) {
  if (typeof sourceEnv[key] === "string" && sourceEnv[key]) return sourceEnv[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (k.toLowerCase() === lower && typeof v === "string" && v) return v;
  }
  return null;
}

/** The Windows env block for a codex_local agent; empty on other platforms. */
export function windowsShellEnv(sourceEnv = process.env, platform = process.platform, homeDir = os.homedir()) {
  if (platform !== "win32") return {};
  const out = {};
  for (const key of WINDOWS_SHELL_ENV_KEYS) {
    const value = envLookup(sourceEnv, key);
    if (value) out[key] = value;
  }
  // The few PowerShell, Python, Blender and Godot cannot do without, even when
  // this process was started with a thin environment.
  const systemRoot = out.SystemRoot ?? out.windir ?? "C:\\WINDOWS";
  out.SystemRoot ??= systemRoot;
  out.windir ??= systemRoot;
  out.SystemDrive ??= systemRoot.slice(0, 2);
  out.ComSpec ??= path.win32.join(systemRoot, "system32", "cmd.exe");
  out.PATHEXT ??= ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";
  if (homeDir) {
    out.USERPROFILE ??= homeDir;
    out.APPDATA ??= path.win32.join(homeDir, "AppData", "Roaming");
    out.LOCALAPPDATA ??= path.win32.join(homeDir, "AppData", "Local");
  }
  out.ProgramData ??= `${out.SystemDrive}\\ProgramData`;
  out.ProgramFiles ??= `${out.SystemDrive}\\Program Files`;
  return out;
}

const REDACTED_VALUE = /^\*+REDACTED\*+$/;

function codexEnvNeedsUpdate(cfgEnv, wanted) {
  const env = cfgEnv && typeof cfgEnv === "object" ? cfgEnv : {};
  for (const [key, value] of Object.entries(wanted)) {
    const have = env[key];
    const haveValue = typeof have === "string" ? have : (have && typeof have === "object" ? have.value : undefined);
    if (typeof haveValue !== "string") return true;
    // Paperclip's agent API redacts every env value ("***REDACTED***"), so a
    // redacted value only tells us the key is set. Comparing it would re-apply
    // the env on every check.
    if (REDACTED_VALUE.test(haveValue)) continue;
    if (haveValue !== value) return true;
  }
  return false;
}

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
  // Forecast: on track to hit the hard limit soon (before it resets).
  if (q.forecast?.soon && thresholds.useForecast !== false) return "forecast";
  if (q.worstUsedPct >= thresholds.softPct) return "soft";
  if (q.worstUsedPct > thresholds.restorePct) return "elevated";
  return "healthy";
}

/** How one profile's subscription(s) stand against an agent's limits. */
export function evaluateProfile(profile, quotas, thresholds, reactiveBuckets = null) {
  const buckets = Array.isArray(profile.buckets) ? profile.buckets : [];
  let worstStatus = "healthy";
  let blockingBucket = null;
  let worstPct = null;
  let forecastHit = false;

  for (const b of buckets) {
    let status = bucketStatus(b, quotas, thresholds, reactiveBuckets);
    if (status === "forecast") {
      forecastHit = true;
      blockingBucket = blockingBucket ?? b;
      status = "soft";
    }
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
    // Forecast pressure always prefers a healthy peer; plain soft pressure only where the
    // profile opts in (classic rules) or the agent's tier says so (simpler rules).
    softBlocked: !thresholds.ignoreSoft && worstStatus === "soft" && (profile.softShiftToPeer === true || thresholds.softShift === true || forecastHit),
    forecastHit,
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
  if (profile.adapterType === "codex_local" && codexEnvNeedsUpdate(cfg.env, windowsShellEnv())) return true;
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
export const PRIORITY_TIERS = ["critical", "standard", "flexible"];
export const DEFAULT_PRIORITIES = {
  // Keep the peak model under soft and forecast pressure; leave only at the hard limit.
  critical: { ignoreSoft: true, useForecast: false },
  standard: {},
  // Give way early: treat a pool as full at 80% (moving to a peer, or down a rank).
  flexible: { hardPct: 80, softPct: 70, restorePct: 60 },
};

export const SWITCHING_MODES = ["classic", "simple"];

/** The switching rules in use: "classic" (default) or "simple". */
export function switchingMode(policy) {
  return policy?.switching?.mode === "simple" ? "simple" : "classic";
}

/**
 * Thresholds for one agent's priority tier. With the simpler rules ("simple"),
 * the tier alone decides early moves: critical moves only when full; standard
 * and flexible move to a same-rank peer at their soft limit or on a forecast
 * (the per-group "soft shift" switch is not used).
 */
export function tierThresholds(base, tier = "standard", priorities = {}, mode = "classic") {
  const cfg = { ...DEFAULT_PRIORITIES[tier], ...(priorities?.[tier] ?? {}) };
  const t = { ...base };
  if (tier === "flexible") {
    t.hardPct = Math.min(base.hardPct, cfg.hardPct ?? base.hardPct);
    t.softPct = Math.min(base.softPct, cfg.softPct ?? base.softPct, t.hardPct - 1);
    t.restorePct = Math.min(base.restorePct, cfg.restorePct ?? base.restorePct, t.softPct - 1);
  }
  if (cfg.ignoreSoft) t.ignoreSoft = true;
  if (cfg.useForecast === false) t.useForecast = false;
  if (mode === "simple" && !t.ignoreSoft) t.softShift = true;
  return t;
}

/** An agent's tier: its own setting, else its role group's, else standard. */
export function agentTier(agentPolicy, roleGroups = {}) {
  const t = agentPolicy?.priority ?? roleGroups?.[agentPolicy?.roleGroup]?.priority ?? "standard";
  return PRIORITY_TIERS.includes(t) ? t : "standard";
}

/**
 * Usage left per hour until the next reset, for a profile (the tightest of its
 * buckets). High when a subscription has plenty left and resets soon
 * ("use it or lose it"); 0 when a bucket is unreadable or at its hard limit.
 */
export function headroomPerHour(profile, quotas, thresholds, nowMs = Date.now()) {
  const buckets = Array.isArray(profile?.buckets) ? profile.buckets : [];
  if (buckets.length === 0) return 0;
  let worst = Infinity;
  for (const b of buckets) {
    const q = quotas?.[b];
    if (!q?.ok || typeof q.worstUsedPct !== "number" || q.reactiveExhausted) return 0;
    const remaining = Math.max(0, (thresholds?.hardPct ?? 93) - q.worstUsedPct);
    const resetMs = Date.parse(q.resetAt ?? "");
    const hours = Number.isFinite(resetMs) ? Math.max(1, (resetMs - nowMs) / 3_600_000) : 168;
    worst = Math.min(worst, remaining / hours);
  }
  return Number.isFinite(worst) ? worst : 0;
}

/**
 * Among eligible same-rank peers, pick the one whose subscription has the most
 * usage left per hour before its reset, discounted by how many agents already
 * use that provider, and skipping providers at their share cap when possible.
 */
export function pickBalancedPeer(candidates, profiles, { quotas, thresholds, loads, total, maxShare, nowMs, rule = "headroom" }) {
  const cap = Math.max(1, Math.floor((maxShare ?? 1) * Math.max(1, total ?? 1)));
  const underCap = candidates.filter((i) => (loads?.get(profiles[i].adapterType) ?? 0) < cap);
  const pool = underCap.length > 0 ? underCap : candidates;
  if (rule === "least_used") return pickLeastUsed(pool, profiles, quotas);
  let best = pool[0];
  let bestScore = -Infinity;
  for (const i of pool) {
    const load = loads?.get(profiles[i].adapterType) ?? 0;
    const score = headroomPerHour(profiles[i], quotas, thresholds, nowMs) / (1 + load);
    if (score > bestScore + 1e-9) {
      best = i;
      bestScore = score;
    }
  }
  return best;
}

/** Simpler rule: the peer whose subscription is least used right now (chain order breaks ties). */
export function pickLeastUsed(candidates, profiles, quotas) {
  const used = (i) => {
    const pcts = (profiles[i].buckets ?? []).map((b) => quotas?.[b]?.worstUsedPct).filter((v) => typeof v === "number");
    return pcts.length ? Math.max(...pcts) : Infinity;
  };
  let best = candidates[0];
  for (const i of candidates) if (used(i) < used(best)) best = i;
  return best;
}

export function selectProfileForAgent({
  agentPolicy,
  currentAgent,
  quotas,
  thresholds,
  previousState = null,
  reactiveBuckets = null,
  commands,
  cwd,
  balance = null,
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

  // Load spreading: when the agent has to fail over within a rank, choose the
  // peer by headroom instead of fixed order. Never hop between peers: an agent
  // already on a usable same-rank peer stays there (a switch resets its session).
  let balanced = false;
  if (balance?.enabled && targetIndex > 0) {
    const rank = profiles[targetIndex].qualityRank ?? targetIndex + 1;
    const usable = (i) => (profiles[i].qualityRank ?? i + 1) === rank && !evals[i].hardBlocked && !evals[i].unknown;
    const peers = profiles.map((_, i) => i).filter((i) => i > 0 && usable(i));
    const notSoft = peers.filter((i) => !evals[i].softBlocked);
    const candidates = notSoft.length > 0 ? notSoft : peers;
    if (candidates.length > 1) {
      if (currentIdx > 0 && candidates.includes(currentIdx)) {
        targetIndex = currentIdx;
      } else {
        const pick = pickBalancedPeer(candidates, profiles, { quotas, thresholds, ...balance });
        balanced = pick !== targetIndex;
        targetIndex = pick;
      }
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
        ? `${skippedReasons.length ? skippedReasons.join("; ") + "; " : ""}peer failover within quality rank ${chosenRank} -> ${targetProfile.model}${balanced ? (balance?.rule === "least_used" ? " (least used)" : " (most headroom)") : ""}`
        : `${skippedReasons.join("; ")} -> quality rank ${chosenRank} downgrade ${targetProfile.model}`;

  return {
    agentId: agentPolicy.id,
    name: agentPolicy.name,
    previousIndex: activeIdxFromConfig,
    currentIndex: currentIdx,
    allExhausted,
    balanced,
    evals,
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
      env: windowsShellEnv(),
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
