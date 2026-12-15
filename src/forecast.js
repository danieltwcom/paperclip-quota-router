/**
 * Usage forecasting. The router samples each subscription's usage on every
 * check, fits a burn rate over the last few hours, and projects when it would
 * reach the hard limit. A pool projected to hit the limit within `leadHours`
 * (and before it resets) is treated like soft pressure: agents move to a
 * healthy same-rank peer before the limit, instead of failing at it.
 */

export const DEFAULT_FORECAST = {
  enabled: true,
  leadHours: 2, // act when the limit is this close
  windowHours: 3, // burn rate is fitted over this window
  minSamples: 3,
  minSpanMinutes: 30,
  sampleEveryMinutes: 5,
  keepHours: 48,
  minRatePerHour: 0.2, // slower than this counts as flat
};

export function forecastSettings(policy) {
  return { ...DEFAULT_FORECAST, ...(policy?.forecast ?? {}) };
}

/** When this reading was actually taken (Claude readings are cached between probes). */
function readingTime(q, nowMs) {
  if (q?.stale && q.readingAt) {
    const t = Date.parse(q.readingAt);
    if (Number.isFinite(t)) return t;
  }
  return nowMs;
}

/**
 * Add this check's readings to the history. A drop of more than 5 points, or a
 * new reset time, starts a fresh series (the window reset).
 * history: { [bucket]: { resetAt, samples: [{ t, pct }] } }
 */
export function recordUsageSamples(history, quotas, nowMs = Date.now(), cfg = DEFAULT_FORECAST) {
  const next = { ...(history ?? {}) };
  for (const [bucket, q] of Object.entries(quotas ?? {})) {
    if (!q?.ok || q.reactiveExhausted || typeof q.worstUsedPct !== "number") continue;
    const t = readingTime(q, nowMs);
    const prev = next[bucket] ?? { resetAt: q.resetAt ?? null, samples: [] };
    let samples = prev.samples ?? [];
    const last = samples.at(-1);
    const resetChanged = prev.resetAt && q.resetAt && prev.resetAt !== q.resetAt;
    if (resetChanged || (last && q.worstUsedPct < last.pct - 5)) samples = [];
    else if (last && t - last.t < cfg.sampleEveryMinutes * 60_000) continue;
    samples = [...samples, { t, pct: q.worstUsedPct }].filter((s) => nowMs - s.t <= cfg.keepHours * 3600_000);
    next[bucket] = { resetAt: q.resetAt ?? prev.resetAt ?? null, samples };
  }
  return next;
}

/** Least-squares slope in percentage points per hour. */
export function burnRatePerHour(samples) {
  if (samples.length < 2) return 0;
  const xs = samples.map((s) => s.t / 3600_000);
  const ys = samples.map((s) => s.pct);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i += 1) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  return den > 0 ? num / den : 0;
}

/**
 * Project one bucket. Returns null when there is not enough recent data.
 * { ratePerHour, hoursToHard, hitsHardAt, beforeReset, soon }
 */
export function forecastBucket({ series, current, resetAt, hardPct, nowMs = Date.now(), cfg = DEFAULT_FORECAST }) {
  const recent = (series?.samples ?? []).filter((s) => nowMs - s.t <= cfg.windowHours * 3600_000);
  if (recent.length < cfg.minSamples) return null;
  if (recent.at(-1).t - recent[0].t < cfg.minSpanMinutes * 60_000) return null;
  const rate = burnRatePerHour(recent);
  const resetMs = Date.parse(resetAt ?? "");
  if (rate < cfg.minRatePerHour || current >= hardPct) {
    return { ratePerHour: Math.max(0, rate), hoursToHard: null, hitsHardAt: null, beforeReset: false, soon: false };
  }
  const hoursToHard = (hardPct - current) / rate;
  const hitsHardAt = nowMs + hoursToHard * 3600_000;
  const beforeReset = !Number.isFinite(resetMs) || hitsHardAt < resetMs;
  return {
    ratePerHour: rate,
    hoursToHard,
    hitsHardAt: new Date(hitsHardAt).toISOString(),
    beforeReset,
    soon: beforeReset && hoursToHard <= cfg.leadHours,
  };
}

/** Attach `forecast` to every bucket in place-safe copies. */
export function attachForecasts(quotas, history, thresholds, nowMs = Date.now(), cfg = DEFAULT_FORECAST) {
  const out = {};
  for (const [bucket, q] of Object.entries(quotas ?? {})) {
    if (!cfg.enabled || !q?.ok || q.reactiveExhausted || typeof q.worstUsedPct !== "number") {
      out[bucket] = q;
      continue;
    }
    const forecast = forecastBucket({
      series: history?.[bucket],
      current: q.worstUsedPct,
      resetAt: q.resetAt,
      hardPct: thresholds?.hardPct ?? 93,
      nowMs,
      cfg,
    });
    out[bucket] = forecast ? { ...q, forecast } : q;
  }
  return out;
}

/** Downsample a series for the dashboard sparkline (last 24 h, at most `points`). */
export function sparkline(series, nowMs = Date.now(), points = 48) {
  const recent = (series?.samples ?? []).filter((s) => nowMs - s.t <= 24 * 3600_000);
  if (recent.length <= points) return recent.map((s) => [s.t, s.pct]);
  const step = recent.length / points;
  const out = [];
  for (let i = 0; i < points; i += 1) {
    const s = recent[Math.min(recent.length - 1, Math.round(i * step))];
    out.push([s.t, s.pct]);
  }
  out[out.length - 1] = [recent.at(-1).t, recent.at(-1).pct];
  return out;
}
