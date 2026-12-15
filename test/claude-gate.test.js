import assert from "node:assert/strict";
import test from "node:test";

import {
  CLAUDE_LAST_GOOD_MAX_AGE_MS,
  CLAUDE_PROBE_INTERVAL_MS,
  claudeBackoffMs,
  resolveClaudeQuotas,
} from "../src/claude-gate.js";
import { collectQuotaSnapshotWithState, parseRetryAfterSec } from "../src/probes.js";

const T0 = Date.parse("2026-12-15T04:00:00.000Z");
const MIN = 60_000;

function good(pct) {
  return {
    claude_all: { ok: true, bucket: "claude_all", fiveHourUsedPct: pct, weeklyUsedPct: pct, worstUsedPct: pct, resetAt: null },
    claude_fable: { ok: true, bucket: "claude_fable", fiveHourUsedPct: pct, weeklyUsedPct: pct, worstUsedPct: pct, resetAt: null },
  };
}

function http429(retryAfterSec = null) {
  const bad = { ok: false, fiveHourUsedPct: null, weeklyUsedPct: null, worstUsedPct: null, resetAt: null, error: "Claude usage HTTP 429" };
  return {
    httpStatus: 429,
    retryAfterSec,
    claude_all: { ...bad, bucket: "claude_all" },
    claude_fable: { ...bad, bucket: "claude_fable" },
  };
}

function countingProbe(result) {
  const probe = async () => {
    probe.calls += 1;
    return typeof result === "function" ? result() : result;
  };
  probe.calls = 0;
  return probe;
}

test("Claude is probed at most once per interval; in between the last good reading is reused", async () => {
  const probe = countingProbe(good(40));
  const first = await resolveClaudeQuotas({ state: null, probe, nowMs: T0 });
  assert.equal(probe.calls, 1);
  assert.equal(first.quotas.claude_all.worstUsedPct, 40);
  assert.equal(first.state.lastGood.at, new Date(T0).toISOString());

  const soon = await resolveClaudeQuotas({ state: first.state, probe, nowMs: T0 + CLAUDE_PROBE_INTERVAL_MS - MIN });
  assert.equal(probe.calls, 1, "no probe before the interval elapses");
  assert.equal(soon.quotas.claude_all.ok, true);
  assert.equal(soon.quotas.claude_all.worstUsedPct, 40);
  assert.equal(soon.quotas.claude_all.stale, true);

  await resolveClaudeQuotas({ state: first.state, probe, nowMs: T0 + CLAUDE_PROBE_INTERVAL_MS });
  assert.equal(probe.calls, 2, "probes again once the interval has elapsed");
  assert.ok(CLAUDE_PROBE_INTERVAL_MS >= 15 * MIN && CLAUDE_PROBE_INTERVAL_MS <= 30 * MIN);
});

test("a 429 starts exponential backoff and keeps serving the last good reading", async () => {
  const ok = await resolveClaudeQuotas({ state: null, probe: countingProbe(good(55)), nowMs: T0 });
  const limited = countingProbe(http429(0)); // retry-after: 0 is bogus on this endpoint

  const t1 = T0 + CLAUDE_PROBE_INTERVAL_MS;
  const r1 = await resolveClaudeQuotas({ state: ok.state, probe: limited, nowMs: t1 });
  assert.equal(limited.calls, 1);
  assert.equal(r1.state.consecutive429, 1);
  assert.equal(r1.state.backoffUntil, new Date(t1 + 10 * MIN).toISOString());
  assert.equal(r1.quotas.claude_fable.ok, true, "last good reading (20 min old) still used");
  assert.equal(r1.quotas.claude_fable.worstUsedPct, 55);

  // Inside the backoff window: no probe at all.
  await resolveClaudeQuotas({ state: r1.state, probe: limited, nowMs: t1 + 5 * MIN });
  assert.equal(limited.calls, 1);

  // Backoff grows 10 -> 20 -> 40 -> 60 min on repeated 429s.
  const r2 = await resolveClaudeQuotas({ state: r1.state, probe: limited, nowMs: t1 + 20 * MIN });
  assert.equal(r2.state.consecutive429, 2);
  assert.equal(r2.state.backoffUntil, new Date(t1 + 20 * MIN + 20 * MIN).toISOString());
  assert.deepEqual([1, 2, 3, 4, 9].map((n) => claudeBackoffMs(n) / MIN), [10, 20, 40, 60, 60]);
});

test("a positive Retry-After is honoured within sane bounds", () => {
  assert.equal(claudeBackoffMs(1, 471), 10 * MIN, "short Retry-After is raised to the 10 min floor");
  assert.equal(claudeBackoffMs(1, 30 * 60), 30 * MIN);
  assert.equal(claudeBackoffMs(1, 24 * 3600), 120 * MIN, "capped at 2 h");
  assert.equal(parseRetryAfterSec("471"), 471);
  assert.equal(parseRetryAfterSec("Tue, 15 Dec 2026 04:10:00 GMT", T0), 600);
  assert.equal(parseRetryAfterSec(null), null);
});

test("a successful probe clears the backoff", async () => {
  const state = {
    lastAttemptAt: new Date(T0 - 60 * MIN).toISOString(),
    lastGood: null,
    backoffUntil: new Date(T0 - MIN).toISOString(),
    consecutive429: 3,
    lastError: "Claude usage HTTP 429",
  };
  const r = await resolveClaudeQuotas({ state, probe: countingProbe(good(12)), nowMs: T0 });
  assert.equal(r.state.backoffUntil, null);
  assert.equal(r.state.consecutive429, 0);
  assert.equal(r.state.lastError, null);
  assert.equal(r.quotas.claude_all.worstUsedPct, 12);
});

test("a last good reading older than the max age is not trusted (bucket becomes unknown)", async () => {
  const ok = await resolveClaudeQuotas({ state: null, probe: countingProbe(good(20)), nowMs: T0 });
  const later = T0 + CLAUDE_LAST_GOOD_MAX_AGE_MS + MIN;
  const r = await resolveClaudeQuotas({ state: ok.state, probe: countingProbe(http429()), nowMs: later });
  assert.equal(r.quotas.claude_all.ok, false);
  assert.match(r.quotas.claude_all.error, /older than 60 min/);
});

test("read-only refreshes never probe Claude", async () => {
  const probe = countingProbe(good(5));
  const r = await resolveClaudeQuotas({ state: null, probe, nowMs: T0, allowProbe: false });
  assert.equal(probe.calls, 0);
  assert.equal(r.quotas.claude_all.ok, false);
});

test("collectQuotaSnapshotWithState gates Claude but still probes Gemini and Codex, and reactive flags still win", async () => {
  const claude = countingProbe(good(30));
  const probes = {
    gemini: async () => ({ ok: true, bucket: "gemini", worstUsedPct: 10 }),
    codex: async () => ({ ok: true, bucket: "codex", worstUsedPct: 2 }),
    claude,
  };
  const first = await collectQuotaSnapshotWithState({
    commands: {}, runs: [], agentsById: new Map(), probes, nowMs: T0,
  });
  assert.equal(claude.calls, 1);
  assert.equal(first.claudeProbed, true);

  const runs = [{
    agentId: "a1",
    status: "failed",
    errorCode: "provider_quota",
    error: "usage limit reached",
    createdAt: new Date(T0 + MIN).toISOString(),
    finishedAt: new Date(T0 + MIN).toISOString(),
  }];
  const agentsById = new Map([["a1", { id: "a1", name: "CTO", adapterType: "claude_local", adapterConfig: { model: "claude-fable-5-2" } }]]);
  const second = await collectQuotaSnapshotWithState({
    commands: {}, runs, agentsById, probes, nowMs: T0 + 2 * MIN, claudeProbeState: first.claudeProbe,
  });
  assert.equal(claude.calls, 1, "Claude not re-probed within the interval");
  assert.equal(second.claudeProbed, false);
  assert.equal(second.quotas.gemini.worstUsedPct, 10);
  assert.equal(second.quotas.claude_all.worstUsedPct, 30);
  assert.equal(second.quotas.claude_fable.reactiveExhausted, true, "failed Fable run still flags the bucket");
  assert.equal(second.quotas.claude_fable.worstUsedPct, 100);
});
