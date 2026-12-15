import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { resolveClaudeQuotas } from "./claude-gate.js";

const execFileAsync = promisify(execFile);

const QUOTA_ERROR_RE =
  /quota|429|rate[_\s-]?limit|resource[_\s]exhausted|usage[_\s]+limit|limit[_\s]+reached|too\s+many\s+requests/i;

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isoFromEpochOrString(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const d = new Date(value.trim());
    return Number.isFinite(d.getTime()) ? d.toISOString() : value.trim();
  }
  return null;
}

function maxUsed(fiveHourUsedPct, weeklyUsedPct) {
  const vals = [fiveHourUsedPct, weeklyUsedPct].filter((v) => typeof v === "number" && Number.isFinite(v));
  return vals.length > 0 ? Math.max(...vals) : null;
}

function pickEarliestReset(...candidates) {
  const parsed = candidates
    .map((c) => {
      const iso = isoFromEpochOrString(c);
      return iso ? { iso, ms: Date.parse(iso) } : null;
    })
    .filter((x) => x && Number.isFinite(x.ms));
  parsed.sort((a, b) => a.ms - b.ms);
  return parsed[0]?.iso ?? null;
}

/**
 * Parse `agy usage` TSV output for the Gemini Models bucket.
 */
export function parseAgyUsageOutput(text) {
  if (typeof text !== "string" || text.trim().length === 0) {
    return {
      ok: false,
      bucket: "gemini",
      fiveHourUsedPct: null,
      weeklyUsedPct: null,
      worstUsedPct: null,
      resetAt: null,
      error: "Empty agy usage output",
    };
  }

  let fiveHourUsedPct = null;
  let weeklyUsedPct = null;
  let fiveReset = null;
  let weeklyReset = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split("\t").map((c) => c.trim());
    if (cols.length < 3) continue;
    const [bucketLabel, windowLabel, valRaw, resetRaw] = cols;
    if (!/^gemini\b/i.test(bucketLabel)) continue;
    if (/disabled/i.test(valRaw)) continue;
    const match = /(\d+(?:\.\d+)?)\s*%/.exec(valRaw);
    if (!match) continue;
    const remainingPct = Math.max(0, Math.min(100, Number(match[1])));
    const usedPct = Math.round((100 - remainingPct) * 10) / 10;

    if (/five\s*hour/i.test(windowLabel)) {
      fiveHourUsedPct = usedPct;
      if (resetRaw) fiveReset = resetRaw;
    } else if (/weekly/i.test(windowLabel)) {
      weeklyUsedPct = usedPct;
      if (resetRaw) weeklyReset = resetRaw;
    }
  }

  const worstUsedPct = maxUsed(fiveHourUsedPct, weeklyUsedPct);
  if (worstUsedPct === null) {
    return {
      ok: false,
      bucket: "gemini",
      fiveHourUsedPct: null,
      weeklyUsedPct: null,
      worstUsedPct: null,
      resetAt: null,
      error: "Could not parse Gemini Models rows from agy usage",
    };
  }

  return {
    ok: true,
    bucket: "gemini",
    fiveHourUsedPct,
    weeklyUsedPct,
    worstUsedPct,
    resetAt: pickEarliestReset(
      fiveHourUsedPct !== null && fiveHourUsedPct >= 93 ? fiveReset : null,
      weeklyUsedPct !== null && weeklyUsedPct >= 93 ? weeklyReset : null,
      weeklyReset,
      fiveReset,
    ),
  };
}

export async function probeGeminiQuota(agyExe) {
  try {
    const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
    const env = {
      ...process.env,
      ...(home ? { USERPROFILE: home, HOME: home } : {}),
    };
    const { stdout } = await execFileAsync(agyExe, ["usage"], {
      timeout: 20_000,
      maxBuffer: 1024 * 1024,
      env,
    });
    return parseAgyUsageOutput(stdout);
  } catch (err) {
    return {
      ok: false,
      bucket: "gemini",
      fiveHourUsedPct: null,
      weeklyUsedPct: null,
      worstUsedPct: null,
      resetAt: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Parse ChatGPT `backend-api/wham/usage` payload.
 */
export function parseCodexUsageResponse(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      bucket: "codex",
      planType: null,
      allowed: null,
      limitReached: null,
      fiveHourUsedPct: null,
      weeklyUsedPct: null,
      worstUsedPct: null,
      resetAt: null,
      error: "Invalid Codex usage payload",
    };
  }

  const rate = body.rate_limit && typeof body.rate_limit === "object" ? body.rate_limit : {};
  const fiveHourUsedPct = num(rate.primary_window?.used_percent);
  const weeklyUsedPct = num(rate.secondary_window?.used_percent);
  const allowed = typeof rate.allowed === "boolean" ? rate.allowed : null;
  const limitReached = typeof rate.limit_reached === "boolean" ? rate.limit_reached : null;

  let worstUsedPct = maxUsed(fiveHourUsedPct, weeklyUsedPct);
  if (limitReached === true || allowed === false) {
    worstUsedPct = Math.max(worstUsedPct ?? 0, 100);
  }

  if (worstUsedPct === null) {
    return {
      ok: false,
      bucket: "codex",
      planType: typeof body.plan_type === "string" ? body.plan_type : null,
      allowed,
      limitReached,
      fiveHourUsedPct,
      weeklyUsedPct,
      worstUsedPct: null,
      resetAt: null,
      error: "Missing primary/secondary usage percentages in Codex payload",
    };
  }

  return {
    ok: true,
    bucket: "codex",
    planType: typeof body.plan_type === "string" ? body.plan_type : null,
    allowed,
    limitReached,
    fiveHourUsedPct,
    weeklyUsedPct,
    worstUsedPct,
    resetAt: pickEarliestReset(rate.primary_window?.reset_at, rate.secondary_window?.reset_at),
  };
}

export async function probeCodexQuota(
  authPath = path.join(os.homedir(), ".codex", "auth.json"),
  fetchImpl = fetch,
) {
  try {
    const raw = await fs.readFile(authPath, "utf8");
    const auth = JSON.parse(raw);
    const token = auth?.tokens?.access_token ?? auth?.accessToken;
    const accountId = auth?.tokens?.account_id ?? auth?.accountId;
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new Error("Codex OAuth access token missing");
    }
    const headers = { Authorization: `Bearer ${token.trim()}` };
    if (typeof accountId === "string" && accountId.trim().length > 0) {
      headers["ChatGPT-Account-Id"] = accountId.trim();
    }
    const res = await fetchImpl("https://chatgpt.com/backend-api/wham/usage", {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await res.body?.cancel?.();
      throw new Error(`Codex usage HTTP ${res.status}`);
    }
    const body = await res.json();
    return parseCodexUsageResponse(body);
  } catch (err) {
    return {
      ok: false,
      bucket: "codex",
      planType: null,
      allowed: null,
      limitReached: null,
      fiveHourUsedPct: null,
      weeklyUsedPct: null,
      worstUsedPct: null,
      resetAt: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Parse Anthropic `api/oauth/usage` payload into `claude_all` and scoped `claude_fable`.
 */
export function parseClaudeUsageResponse(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    const err = {
      ok: false,
      fiveHourUsedPct: null,
      weeklyUsedPct: null,
      worstUsedPct: null,
      resetAt: null,
      error: "Invalid Claude usage payload",
    };
    return {
      claude_all: { ...err, bucket: "claude_all" },
      claude_fable: { ...err, bucket: "claude_fable" },
    };
  }

  const limits = Array.isArray(body.limits) ? body.limits : [];
  const weeklyAllEntry = limits.find((l) => l && l.kind === "weekly_all");
  const sessionEntry = limits.find((l) => l && l.kind === "session");

  const fiveHourUsedPct =
    num(body.five_hour?.utilization_precise) ??
    num(body.five_hour?.utilization) ??
    num(sessionEntry?.percent_precise) ??
    num(sessionEntry?.percent);

  const weeklyUsedPct =
    num(body.seven_day?.utilization_precise) ??
    num(body.seven_day?.utilization) ??
    num(weeklyAllEntry?.percent_precise) ??
    num(weeklyAllEntry?.percent);

  const allResetAt = pickEarliestReset(
    body.five_hour?.resets_at ?? sessionEntry?.resets_at,
    body.seven_day?.resets_at ?? weeklyAllEntry?.resets_at,
  );

  const allWorst = maxUsed(fiveHourUsedPct, weeklyUsedPct);
  const claudeAll =
    allWorst === null
      ? {
          ok: false,
          bucket: "claude_all",
          fiveHourUsedPct: null,
          weeklyUsedPct: null,
          worstUsedPct: null,
          resetAt: null,
          error: "Missing Claude utilization fields",
        }
      : {
          ok: true,
          bucket: "claude_all",
          fiveHourUsedPct,
          weeklyUsedPct,
          worstUsedPct: allWorst,
          resetAt: allResetAt,
        };

  const fableEntry = limits.find((l) => {
    if (!l || typeof l !== "object") return false;
    const modelName = `${l.scope?.model?.display_name ?? ""} ${l.scope?.model?.id ?? ""}`;
    return /fable/i.test(modelName);
  });

  const fablePct = num(fableEntry?.percent_precise) ?? num(fableEntry?.percent);
  const claudeFable =
    fablePct !== null
      ? {
          ok: true,
          bucket: "claude_fable",
          fiveHourUsedPct: null,
          weeklyUsedPct: fablePct,
          worstUsedPct: Math.max(fablePct, allWorst ?? 0),
          resetAt: isoFromEpochOrString(fableEntry?.resets_at) ?? allResetAt,
        }
      : claudeAll.ok
        ? {
            ok: true,
            bucket: "claude_fable",
            fiveHourUsedPct: claudeAll.fiveHourUsedPct,
            weeklyUsedPct: claudeAll.weeklyUsedPct,
            worstUsedPct: claudeAll.worstUsedPct,
            resetAt: claudeAll.resetAt,
          }
        : {
            ...claudeAll,
            bucket: "claude_fable",
          };

  return { claude_all: claudeAll, claude_fable: claudeFable };
}

/** Parse a Retry-After header (seconds or HTTP date) into whole seconds, or null. */
export function parseRetryAfterSec(value, nowMs = Date.now()) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

export const CLAUDE_CREDENTIALS_PATH = path.join(os.homedir(), ".claude", ".credentials.json");
/** Renew the access token this long before it expires. */
export const CLAUDE_TOKEN_RENEW_MARGIN_MS = 5 * 60_000;

/** Read the Claude Code OAuth credentials file (token + expiry times). */
export async function readClaudeCredentials(credPath = CLAUDE_CREDENTIALS_PATH) {
  const creds = JSON.parse(await fs.readFile(credPath, "utf8"));
  const oauth = creds?.claudeAiOauth ?? creds?.oauthAccount ?? creds ?? {};
  const token = oauth.accessToken ?? creds?.accessToken;
  return {
    token: typeof token === "string" && token.trim() ? token.trim() : null,
    expiresAtMs: num(oauth.expiresAt),
    refreshTokenExpiresAtMs: num(oauth.refreshTokenExpiresAt),
  };
}

/**
 * Ask Claude Code to renew its own OAuth token. `claude auth status` refreshes an
 * expired access token as a side effect and uses no model quota. The router never
 * refreshes the token itself, so Claude Code's refresh-token rotation is not disturbed.
 */
export async function renewClaudeToken(claudeCommand, runImpl = execFileAsync) {
  if (!claudeCommand) return { ok: false, error: "no Claude CLI path configured (policy.commands.claude)" };
  try {
    await runImpl(claudeCommand, ["auth", "status"], { timeout: 60_000, windowsHide: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function claudeProbeFailure(err, extra = {}) {
  const msg = err instanceof Error ? err.message : String(err);
  const bad = { ok: false, fiveHourUsedPct: null, weeklyUsedPct: null, worstUsedPct: null, resetAt: null, error: msg };
  return {
    httpStatus: typeof err?.httpStatus === "number" ? err.httpStatus : null,
    retryAfterSec: typeof err?.retryAfterSec === "number" ? err.retryAfterSec : null,
    ...extra,
    claude_all: { ...bad, bucket: "claude_all" },
    claude_fable: { ...bad, bucket: "claude_fable" },
  };
}

/**
 * Probe Anthropic `api/oauth/usage`.
 * - If the access token is expired (or within 5 min of it), renew it via
 *   `claude auth status` first.
 * - On HTTP 401, renew once and retry once.
 * The result carries `tokenRenewed`, `renewError` and `refreshTokenExpiresAt`.
 */
export async function probeClaudeQuota({
  credPath = CLAUDE_CREDENTIALS_PATH,
  fetchImpl = fetch,
  claudeCommand = null,
  renew = (cmd) => renewClaudeToken(cmd),
  nowMs = Date.now(),
} = {}) {
  let tokenRenewed = false;
  let renewAttempted = false;
  let renewError = null;
  let creds = null;

  const doRenew = async () => {
    renewAttempted = true;
    const r = await renew(claudeCommand);
    tokenRenewed = tokenRenewed || r.ok;
    if (!r.ok) renewError = r.error ?? "Claude token renewal failed";
    creds = await readClaudeCredentials(credPath);
    return r.ok;
  };
  const meta = () => ({
    tokenRenewed,
    renewError,
    refreshTokenExpiresAt: creds?.refreshTokenExpiresAtMs
      ? new Date(creds.refreshTokenExpiresAtMs).toISOString()
      : null,
  });
  const callUsage = () =>
    fetchImpl("https://api.anthropic.com/api/oauth/usage", {
      headers: {
        Authorization: `Bearer ${creds.token}`,
        "anthropic-beta": "oauth-2025-04-20",
      },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });

  try {
    creds = await readClaudeCredentials(credPath);
    const expiringSoon =
      creds.expiresAtMs !== null && nowMs >= creds.expiresAtMs - CLAUDE_TOKEN_RENEW_MARGIN_MS;
    if ((!creds.token || expiringSoon) && claudeCommand) {
      await doRenew();
    }
    if (!creds.token) throw new Error("Claude OAuth access token missing");

    let res = await callUsage();
    if (res.status === 401 && claudeCommand && !renewAttempted) {
      await res.body?.cancel?.();
      if (await doRenew()) res = await callUsage();
    }
    if (!res.ok) {
      await res.body?.cancel?.();
      const suffix = res.status === 401 && renewError ? ` (token renewal failed: ${renewError})` : "";
      const err = new Error(`Claude usage HTTP ${res.status}${suffix}`);
      err.httpStatus = res.status;
      err.retryAfterSec = parseRetryAfterSec(res.headers?.get?.("retry-after"));
      throw err;
    }
    const body = await res.json();
    return { ...meta(), ...parseClaudeUsageResponse(body) };
  } catch (err) {
    return claudeProbeFailure(err, meta());
  }
}

/**
 * Detect recent failed runs within the reactive cooldown window that indicate provider quota exhaustion.
 */
export function detectReactiveQuotaFailures(runs, agentsById, nowMs = Date.now(), cooldownMs = 20 * 60_000) {
  const flagged = new Map();
  if (!Array.isArray(runs)) return flagged;

  for (const run of runs) {
    if (!run || (run.status !== "failed" && run.status !== "timed_out")) continue;
    const ts = Date.parse(run.finishedAt ?? run.updatedAt ?? run.createdAt ?? "");
    if (!Number.isFinite(ts) || nowMs - ts > cooldownMs) continue;

    const code = String(run.errorCode ?? "");
    const text = `${code} ${run.error ?? ""}`;
    if (code !== "provider_quota" && code !== "agy_quota_exhausted" && !QUOTA_ERROR_RE.test(text)) {
      continue;
    }

    const agent = agentsById.get(run.agentId);
    const adapter = agent?.adapterType;
    const model = String(agent?.adapterConfig?.model ?? "");

    let bucket = null;
    if (adapter === "agy_local") bucket = "gemini";
    else if (adapter === "codex_local") bucket = "codex";
    else if (adapter === "claude_local") bucket = /fable/i.test(model) ? "claude_fable" : "claude_all";

    if (!bucket) continue;
    const existing = flagged.get(bucket);
    if (!existing || ts > existing.detectedAtMs) {
      flagged.set(bucket, {
        bucket,
        detectedAtMs: ts,
        cooldownUntil: new Date(ts + cooldownMs).toISOString(),
        agentName: agent?.name ?? run.agentId,
        errorCode: code || "quota_error",
      });
    }
  }
  return flagged;
}

/**
 * Probe all three subscriptions concurrently and merge reactive run failure flags.
 */
export async function collectQuotaSnapshot(args) {
  return (await collectQuotaSnapshotWithState(args)).quotas;
}

/**
 * Same as collectQuotaSnapshot, but Claude is gated (interval, 429 backoff,
 * last-good reuse) and the next `claudeProbe` state is returned for saving.
 */
export async function collectQuotaSnapshotWithState({
  commands,
  runs,
  agentsById,
  reactiveCooldownMin = 20,
  claudeProbeState = null,
  allowClaudeProbe = true,
  probes = {},
  nowMs = Date.now(),
}) {
  const probeGemini = probes.gemini ?? probeGeminiQuota;
  const probeCodex = probes.codex ?? probeCodexQuota;
  const probeClaude = probes.claude ?? probeClaudeQuota;
  const [gemini, codex, claudeResolved] = await Promise.all([
    probeGemini(commands.agy),
    probeCodex(),
    resolveClaudeQuotas({
      state: claudeProbeState,
      probe: () => probeClaude({ claudeCommand: commands?.claude ?? null, nowMs }),
      nowMs,
      allowProbe: allowClaudeProbe,
    }),
  ]);
  const claude = claudeResolved.quotas;

  const quotas = {
    gemini,
    codex,
    claude_all: claude.claude_all,
    claude_fable: claude.claude_fable,
  };

  const reactive = detectReactiveQuotaFailures(
    runs,
    agentsById,
    nowMs,
    reactiveCooldownMin * 60_000,
  );
  for (const [bucket, info] of reactive.entries()) {
    const q = quotas[bucket];
    if (!q) continue;
    q.reactiveExhausted = true;
    q.reactiveInfo = info;
    q.worstUsedPct = Math.max(q.worstUsedPct ?? 0, 100);
    q.ok = true;
  }

  return { quotas, claudeProbe: claudeResolved.state, claudeProbed: claudeResolved.probed };
}
