/**
 * Rate-limit-safe access to Claude usage.
 *
 * Anthropic's `api/oauth/usage` endpoint rate-limits hard (HTTP 429) and the
 * limit is shared with every Claude Code session on the account. So:
 *   1. probe Claude at most once per CLAUDE_PROBE_INTERVAL_MS (20 min),
 *   2. after a 429, back off (Retry-After, else 10 -> 20 -> 40 -> 60 min),
 *   3. between probes and after a failed probe, reuse the last good reading
 *      while it is at most CLAUDE_LAST_GOOD_MAX_AGE_MS (60 min) old.
 *
 * State is persisted in quota-router-state.json under `claudeProbe`:
 *   { lastAttemptAt, lastGood: { at, claude_all, claude_fable },
 *     backoffUntil, consecutive429, lastError }
 */

export const CLAUDE_PROBE_INTERVAL_MS = 20 * 60_000;
export const CLAUDE_LAST_GOOD_MAX_AGE_MS = 60 * 60_000;
export const CLAUDE_BACKOFF_STEPS_MS = [10, 20, 40, 60].map((m) => m * 60_000);
export const CLAUDE_BACKOFF_MIN_MS = 10 * 60_000;
export const CLAUDE_BACKOFF_MAX_MS = 2 * 60 * 60_000;

function iso(ms) {
  return new Date(ms).toISOString();
}

function parseMs(value) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function emptyClaudeProbeState() {
  return {
    lastAttemptAt: null,
    lastGood: null,
    backoffUntil: null,
    consecutive429: 0,
    lastError: null,
  };
}

/** Backoff after the nth consecutive 429 (n >= 1), honouring a usable Retry-After. */
export function claudeBackoffMs(consecutive429, retryAfterSec = null) {
  const step = CLAUDE_BACKOFF_STEPS_MS[Math.min(Math.max(consecutive429, 1), CLAUDE_BACKOFF_STEPS_MS.length) - 1];
  if (typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    // Retry-After of 0 is known to be bogus on this endpoint, so only trust positive values.
    return Math.min(Math.max(retryAfterSec * 1000, CLAUDE_BACKOFF_MIN_MS), CLAUDE_BACKOFF_MAX_MS);
  }
  return step;
}

function unknownBucket(bucket, error) {
  return {
    ok: false,
    bucket,
    fiveHourUsedPct: null,
    weeklyUsedPct: null,
    worstUsedPct: null,
    resetAt: null,
    error,
  };
}

/** Quotas from the last good reading if fresh enough, else explicit "unknown" buckets. */
export function claudeQuotasFromState(state, nowMs, reason) {
  const lastGood = state?.lastGood;
  const goodAt = parseMs(lastGood?.at);
  if (lastGood && goodAt !== null && nowMs - goodAt <= CLAUDE_LAST_GOOD_MAX_AGE_MS) {
    const mark = (q) => ({ ...q, stale: true, readingAt: lastGood.at, note: reason });
    return { claude_all: mark(lastGood.claude_all), claude_fable: mark(lastGood.claude_fable) };
  }
  const why = lastGood
    ? `${reason}; last good Claude reading (${lastGood.at}) is older than ${CLAUDE_LAST_GOOD_MAX_AGE_MS / 60_000} min`
    : `${reason}; no good Claude reading yet`;
  return { claude_all: unknownBucket("claude_all", why), claude_fable: unknownBucket("claude_fable", why) };
}

/**
 * Decide whether to probe Claude now, probe if allowed, and return the
 * Claude quota buckets plus the next persisted probe state.
 */
export async function resolveClaudeQuotas({
  state,
  probe,
  nowMs = Date.now(),
  allowProbe = true,
}) {
  const prev = { ...emptyClaudeProbeState(), ...(state ?? {}) };
  const backoffUntilMs = parseMs(prev.backoffUntil);
  const lastAttemptMs = parseMs(prev.lastAttemptAt);

  if (!allowProbe) {
    return { quotas: claudeQuotasFromState(prev, nowMs, "Claude probe skipped (read-only refresh)"), state: prev, probed: false };
  }
  if (backoffUntilMs !== null && nowMs < backoffUntilMs) {
    return {
      quotas: claudeQuotasFromState(prev, nowMs, `Claude usage rate-limited; backing off until ${prev.backoffUntil}`),
      state: prev,
      probed: false,
    };
  }
  if (lastAttemptMs !== null && nowMs - lastAttemptMs < CLAUDE_PROBE_INTERVAL_MS) {
    return {
      quotas: claudeQuotasFromState(prev, nowMs, "Claude probe interval not elapsed"),
      state: prev,
      probed: false,
    };
  }

  const result = await probe();
  const next = { ...prev, lastAttemptAt: iso(nowMs) };

  if (result?.claude_all?.ok) {
    next.lastGood = { at: iso(nowMs), claude_all: result.claude_all, claude_fable: result.claude_fable };
    next.backoffUntil = null;
    next.consecutive429 = 0;
    next.lastError = null;
    return { quotas: { claude_all: result.claude_all, claude_fable: result.claude_fable }, state: next, probed: true };
  }

  const error = result?.claude_all?.error ?? "Claude usage probe failed";
  next.lastError = error;
  if (result?.httpStatus === 429) {
    next.consecutive429 = (prev.consecutive429 ?? 0) + 1;
    next.backoffUntil = iso(nowMs + claudeBackoffMs(next.consecutive429, result.retryAfterSec));
  }
  return { quotas: claudeQuotasFromState(next, nowMs, error), state: next, probed: true };
}
