import assert from "node:assert/strict";
import test from "node:test";

import { attachForecasts, burnRatePerHour, forecastBucket, recordUsageSamples, sparkline, DEFAULT_FORECAST } from "../src/forecast.js";
import { buildCleanAdapterConfig, selectProfileForAgent } from "../src/planner.js";

const T0 = Date.parse("2026-12-15T06:00:00Z");
const MIN = 60_000;
const H = 60 * MIN;
const thresholds = { softPct: 80, hardPct: 93, restorePct: 70 };

/** Feed readings every 10 minutes through recordUsageSamples. */
function feed(bucket, readings, { resetAt = new Date(T0 + 48 * H).toISOString(), start = T0 } = {}) {
  let history = {};
  readings.forEach((pct, i) => {
    history = recordUsageSamples(history, { [bucket]: { ok: true, worstUsedPct: pct, resetAt } }, start + i * 10 * MIN);
  });
  return history;
}

test("burn rate is the least-squares slope in points per hour", () => {
  const s = [0, 1, 2, 3].map((i) => ({ t: T0 + i * 30 * MIN, pct: 10 + i * 2 })); // +2 per 30 min
  assert.ok(Math.abs(burnRatePerHour(s) - 4) < 1e-9);
});

test("history: samples at most every 5 minutes, a window reset starts a new series", () => {
  let h = recordUsageSamples({}, { codex: { ok: true, worstUsedPct: 10, resetAt: "A" } }, T0);
  h = recordUsageSamples(h, { codex: { ok: true, worstUsedPct: 11, resetAt: "A" } }, T0 + 2 * MIN);
  assert.equal(h.codex.samples.length, 1, "too soon");
  h = recordUsageSamples(h, { codex: { ok: true, worstUsedPct: 12, resetAt: "A" } }, T0 + 6 * MIN);
  assert.equal(h.codex.samples.length, 2);
  h = recordUsageSamples(h, { codex: { ok: true, worstUsedPct: 1, resetAt: "B" } }, T0 + 12 * MIN);
  assert.deepEqual(h.codex.samples.map((s) => s.pct), [1], "reset clears the old series");
  const skipped = recordUsageSamples(h, { codex: { ok: true, worstUsedPct: 100, reactiveExhausted: true } }, T0 + 20 * MIN);
  assert.equal(skipped.codex.samples.length, 1, "reactive 100% is not a real reading");
});

test("cached Claude readings are recorded at the time they were read, once", () => {
  const read = new Date(T0).toISOString();
  let h = recordUsageSamples({}, { claude_all: { ok: true, worstUsedPct: 70, stale: true, readingAt: read } }, T0 + 3 * MIN);
  h = recordUsageSamples(h, { claude_all: { ok: true, worstUsedPct: 70, stale: true, readingAt: read } }, T0 + 9 * MIN);
  assert.equal(h.claude_all.samples.length, 1);
  assert.equal(h.claude_all.samples[0].t, T0);
});

test("projection: fast burn hits the limit soon; slow or flat burn does not", () => {
  const fast = feed("claude_all", [60, 63, 66, 69, 72, 75, 78]); // +18%/h
  const now = T0 + 60 * MIN;
  const f = forecastBucket({ series: fast.claude_all, current: 78, resetAt: new Date(T0 + 48 * H).toISOString(), hardPct: 93, nowMs: now });
  assert.ok(Math.abs(f.ratePerHour - 18) < 0.01);
  assert.ok(f.hoursToHard < 1 && f.soon && f.beforeReset);

  const slow = feed("codex", [4, 4, 4.1, 4.1, 4.2, 4.2, 4.3]);
  const g = forecastBucket({ series: slow.codex, current: 4.3, resetAt: new Date(T0 + 48 * H).toISOString(), hardPct: 93, nowMs: now });
  assert.equal(g.soon, false);
});

test("projection: resetting before the limit is not a problem; too little data gives no forecast", () => {
  const h = feed("gemini", [80, 82, 84, 86, 88, 90, 91]);
  const now = T0 + 60 * MIN;
  const resetSoon = forecastBucket({ series: h.gemini, current: 91, resetAt: new Date(now + 10 * MIN).toISOString(), hardPct: 93, nowMs: now });
  assert.equal(resetSoon.beforeReset, false);
  assert.equal(resetSoon.soon, false);
  const two = feed("gemini", [80, 90]);
  assert.equal(forecastBucket({ series: two.gemini, current: 90, resetAt: null, hardPct: 93, nowMs: T0 + 10 * MIN }), null);
});

const profiles = [
  { qualityRank: 1, adapterType: "claude_local", model: "claude-fable-5-2", effort: "high", tier: "peak", buckets: ["claude_all"] },
  { qualityRank: 1, adapterType: "codex_local", model: "gpt-6.3-astra", modelReasoningEffort: "high", tier: "peer", buckets: ["codex"] },
  { qualityRank: 2, adapterType: "claude_local", model: "claude-opus-5-5", effort: "high", tier: "downgrade", buckets: ["claude_all"] },
];
const commands = { codex: "codex", claude: "claude", agy: "agy" };
const cwd = "C:/work";
const onPeak = {
  id: "a",
  name: "A",
  status: "idle",
  adapterType: "claude_local",
  adapterConfig: buildCleanAdapterConfig({ currentConfig: {}, profile: profiles[0], commands, cwd }),
};

test("an agent moves to a healthy peer before its pool hits the limit, without dropping a rank", () => {
  const history = feed("claude_all", [60, 63, 66, 69, 72, 75, 78]);
  const now = T0 + 60 * MIN;
  const raw = {
    claude_all: { ok: true, worstUsedPct: 78, resetAt: new Date(T0 + 48 * H).toISOString() },
    codex: { ok: true, worstUsedPct: 5, resetAt: new Date(T0 + 100 * H).toISOString() },
  };
  const quotas = attachForecasts(raw, history, thresholds, now, DEFAULT_FORECAST);
  assert.equal(quotas.claude_all.forecast.soon, true);
  const d = selectProfileForAgent({ agentPolicy: { id: "a", name: "A", profiles }, currentAgent: onPeak, quotas, thresholds, commands, cwd });
  assert.equal(d.targetProfile.model, "gpt-6.3-astra");
  assert.equal(d.targetProfile.qualityRank, 1);

  // No healthy peer: stay (forecast never forces a rank drop).
  const codexFull = { ...quotas, codex: { ok: true, worstUsedPct: 95 } };
  const stay = selectProfileForAgent({ agentPolicy: { id: "a", name: "A", profiles }, currentAgent: onPeak, quotas: codexFull, thresholds, commands, cwd });
  assert.equal(stay.targetProfile.model, "claude-fable-5-2");

  // Forecasting off: no early move.
  const off = attachForecasts(raw, history, thresholds, now, { ...DEFAULT_FORECAST, enabled: false });
  const d2 = selectProfileForAgent({ agentPolicy: { id: "a", name: "A", profiles }, currentAgent: onPeak, quotas: off, thresholds, commands, cwd });
  assert.equal(d2.targetProfile.model, "claude-fable-5-2");
});

test("sparkline keeps the last 24 h and at most 48 points, ending on the latest reading", () => {
  const samples = Array.from({ length: 300 }, (_, i) => ({ t: T0 + i * 5 * MIN, pct: i % 100 }));
  const now = samples.at(-1).t;
  const pts = sparkline({ samples }, now);
  assert.equal(pts.length, 48);
  assert.deepEqual(pts.at(-1), [samples.at(-1).t, samples.at(-1).pct]);
  assert.ok(pts[0][0] >= now - 24 * H);
});
