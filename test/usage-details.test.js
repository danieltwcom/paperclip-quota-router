import assert from "node:assert/strict";
import test from "node:test";

import {
  parseAgyUsageOutput,
  parseClaudeUsageResponse,
  parseCodexUsageResponse,
  windowKeyFromSeconds,
} from "../src/probes.js";
import { buildDashboardSnapshot } from "../src/router.js";

test("Codex windows are labelled by their real length (Pro has only a weekly window)", () => {
  const pro = parseCodexUsageResponse({
    plan_type: "pro",
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 2, limit_window_seconds: 604800, reset_at: 1797882664 },
      secondary_window: null,
    },
    model_usage: { "gpt-6-astra": { available: true, available_at: null } },
    credits: { has_credits: false, unlimited: false, balance: "0" },
  });
  assert.equal(pro.ok, true);
  assert.equal(pro.fiveHourUsedPct, null, "no 5h window on Pro");
  assert.equal(pro.weeklyUsedPct, 2);
  assert.equal(pro.worstUsedPct, 2);
  assert.deepEqual(pro.windows.map((w) => w.key), ["7d"]);
  assert.equal(pro.windows[0].resetAt, new Date(1797882664 * 1000).toISOString());
  assert.deepEqual(pro.details.models, [{ id: "gpt-6-astra", available: true, availableAt: null }]);
  assert.deepEqual(pro.details.credits, { hasCredits: false, unlimited: false, balance: "0" });

  const plus = parseCodexUsageResponse({
    rate_limit: {
      primary_window: { used_percent: 40, limit_window_seconds: 18000, reset_at: 1797282962 },
      secondary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: 1797869762 },
    },
  });
  assert.deepEqual(plus.windows.map((w) => [w.key, w.usedPct]), [["5h", 40], ["7d", 10]]);

  assert.equal(windowKeyFromSeconds(undefined, "5h"), "5h");
  assert.equal(windowKeyFromSeconds(86400, "x"), "24h");
});

test("Gemini keeps per-window resets and reports other Antigravity pools separately", () => {
  const g = parseAgyUsageOutput([
    "Gemini Models\tWeekly Limit Remaining\t75%\t2026-12-20T04:10:27Z",
    "Gemini Models\tFive Hour Limit Remaining\t99%\t2026-12-15T09:12:30Z",
    "Claude and GPT models\tWeekly Limit Remaining\t60%\t",
    "Claude and GPT models\tFive Hour Limit Remaining\t100%\t",
  ].join("\n"));
  assert.equal(g.worstUsedPct, 25, "other pools do not change the Gemini bucket");
  assert.deepEqual(
    g.windows.map((w) => [w.key, w.usedPct, w.resetAt]),
    [
      ["5h", 1, "2026-12-15T09:12:30.000Z"],
      ["7d", 25, "2026-12-20T04:10:27.000Z"],
    ],
  );
  assert.equal(g.details.pools[0].name, "Claude and GPT models");
  assert.deepEqual(g.details.pools[0].windows.map((w) => [w.key, w.usedPct]), [["5h", 0], ["7d", 40]]);
});

test("Claude keeps both windows, every scoped limit and the usage breakdown", () => {
  const c = parseClaudeUsageResponse({
    five_hour: null,
    seven_day: { utilization: 79, utilization_precise: 78.9, resets_at: "2026-12-15T13:00:00Z" },
    limits: [
      { kind: "weekly_all", percent: 79, percent_precise: 78.9, resets_at: "2026-12-15T13:00:00Z", scope: null },
      { kind: "weekly_scoped", percent: 100, percent_precise: 100, severity: "critical", resets_at: "2026-12-15T13:00:00Z", scope: { model: { display_name: "Fable" } } },
      { kind: "weekly_scoped", percent: 30, resets_at: "2026-12-15T13:00:00Z", scope: { model: { display_name: "Opus" } } },
    ],
    seven_day_breakdown: {
      rows: [
        { key: "claude_code", display_name: "Claude Code", percent: 99, percent_of_limit: 78 },
        { key: "chat", display_name: "Chats", percent: 1, percent_of_limit: 1 },
        { key: "cowork", display_name: "Cowork", percent: 0, percent_of_limit: 0 },
      ],
    },
    extra_usage: { is_enabled: false },
  });
  const all = c.claude_all;
  assert.deepEqual(all.windows.map((w) => [w.key, w.usedPct, Boolean(w.idle)]), [["5h", 0, true], ["7d", 78.9, false]]);
  assert.equal(all.fiveHourUsedPct, null, "an idle 5h window does not count toward worst");
  assert.equal(all.worstUsedPct, 78.9);
  assert.deepEqual(all.details.scoped.map((s) => [s.name, s.usedPct]), [["Fable", 100], ["Opus", 30]]);
  assert.deepEqual(all.details.breakdown.map((r) => r.name), ["Claude Code", "Chats"], "zero rows dropped");
  assert.equal(all.details.extraUsageEnabled, false);
  assert.equal(c.claude_fable.worstUsedPct, 100);
  assert.equal(c.claude_fable.cappedByAllPct, 78.9);
  assert.deepEqual(c.claude_fable.windows.map((w) => w.key), ["7d"]);
});

test("dashboard snapshot carries windows, Claude probe status and unmanaged agents, and hides no-op history", () => {
  const policy = {
    thresholds: { softPct: 80, hardPct: 93, restorePct: 70 },
    agents: [
      {
        id: "a1",
        name: "CTO",
        profiles: [{ adapterType: "codex_local", model: "gpt-6.3-astra", qualityRank: 1 }],
      },
    ],
  };
  const agentsById = new Map([
    ["a1", { id: "a1", name: "CTO", status: "idle", adapterType: "codex_local", adapterConfig: { model: "gpt-6.3-astra" } }],
    ["a2", { id: "a2", name: "New QA", status: "idle", adapterType: "agy_local", adapterConfig: { model: "gemini-4-neon-xhigh" } }],
  ]);
  const now = Date.now();
  const savedState = {
    claudeProbe: {
      lastAttemptAt: new Date(now - 5 * 60_000).toISOString(),
      lastGood: { at: new Date(now - 5 * 60_000).toISOString() },
      backoffUntil: null,
      refreshTokenExpiresAt: "2027-01-04T18:19:19.373Z",
    },
    history: [
      { at: "2026-12-14T17:00:00Z", agentId: "a1", name: "CTO", fromAdapter: "claude_local", fromModel: "claude-fable-5-2", toAdapter: "codex_local", toModel: "gpt-6.3-astra" },
      { at: "2026-12-14T18:00:00Z", agentId: "a1", name: "CTO", fromAdapter: "codex_local", fromModel: "gpt-6.3-astra", toAdapter: "codex_local", toModel: "gpt-6.3-astra" },
    ],
  };
  const quotas = {
    codex: { ok: true, worstUsedPct: 2, weeklyUsedPct: 2, windows: [{ key: "7d", usedPct: 2, resetAt: "2026-12-21T19:51:04Z" }], details: { credits: null } },
  };
  const snap = buildDashboardSnapshot({ policy, quotas, agentsById, savedState });
  const codex = snap.quotas.find((q) => q.key === "codex");
  assert.deepEqual(codex.windows, [{ key: "7d", usedPct: 2, resetAt: "2026-12-21T19:51:04Z", idle: false }]);
  assert.equal(codex.sublabel, "ChatGPT");
  assert.deepEqual(snap.unmanaged.map((u) => u.name), ["New QA"]);
  assert.equal(snap.claudeProbe.signInExpiresAt, "2027-01-04T18:19:19.373Z");
  assert.ok(Date.parse(snap.claudeProbe.nextCheckAt) > now, "next Claude check is in the future");
  assert.equal(snap.history.length, 1, "no-op switch hidden");
  assert.equal(snap.history[0].fromModel, "claude-fable-5-2");
});
