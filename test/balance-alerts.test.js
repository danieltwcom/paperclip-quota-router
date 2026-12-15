import assert from "node:assert/strict";
import test from "node:test";

import { computeAlerts, syncAlertIssues, ALERT_ORIGIN_KIND } from "../src/alerts.js";
import { headroomPerHour, pickBalancedPeer, selectProfileForAgent, buildCleanAdapterConfig } from "../src/planner.js";

const NOW = Date.parse("2026-12-15T09:30:00Z");
const H = 3600_000;
const thresholds = { softPct: 80, hardPct: 93, restorePct: 70 };
const commands = { codex: "codex", claude: "claude", agy: "agy" };
const cwd = "C:/work";

const profiles = [
  { qualityRank: 1, adapterType: "claude_local", model: "claude-fable-5-2", effort: "high", tier: "peak", buckets: ["claude_fable", "claude_all"] },
  { qualityRank: 1, adapterType: "codex_local", model: "gpt-6.3-astra", modelReasoningEffort: "high", tier: "peer", buckets: ["codex"] },
  { qualityRank: 1, adapterType: "agy_local", model: "gemini-4-neon-xhigh", tier: "peer", buckets: ["gemini"], swarmMode: "off" },
  { qualityRank: 2, adapterType: "claude_local", model: "claude-opus-5-5", effort: "high", tier: "downgrade", buckets: ["claude_all"] },
];
const quotas = {
  claude_fable: { ok: true, worstUsedPct: 100, resetAt: new Date(NOW + 3.5 * H).toISOString() },
  claude_all: { ok: true, worstUsedPct: 80, resetAt: new Date(NOW + 3.5 * H).toISOString() },
  codex: { ok: true, worstUsedPct: 4, resetAt: new Date(NOW + 154 * H).toISOString() },
  gemini: { ok: true, worstUsedPct: 28, resetAt: new Date(NOW + 115 * H).toISOString() },
};

function agentOn(idx, status = "idle") {
  const p = profiles[idx];
  return { id: "a", name: "Agent", status, adapterType: p.adapterType, adapterConfig: buildCleanAdapterConfig({ currentConfig: {}, profile: p, commands, cwd }) };
}

test("headroom per hour: plenty left and resetting soon scores high; blocked scores zero", () => {
  const claudeOpus = headroomPerHour(profiles[3], quotas, thresholds, NOW); // 13% over 3.5h
  const codex = headroomPerHour(profiles[1], quotas, thresholds, NOW); // 89% over 154h
  assert.ok(claudeOpus > codex, "use it or lose it: Claude resets soon with allowance left");
  assert.equal(headroomPerHour(profiles[0], quotas, thresholds, NOW), 0, "Fable is at its limit");
  assert.equal(headroomPerHour(profiles[1], { codex: { ok: false } }, thresholds, NOW), 0);
});

test("balanced pick discounts busy providers and respects the share cap", () => {
  const loads = new Map([["codex_local", 13], ["agy_local", 6]]);
  const pick = pickBalancedPeer([1, 2], profiles, { quotas, thresholds, loads, total: 24, maxShare: 0.6, nowMs: NOW });
  assert.equal(profiles[pick].adapterType, "agy_local", "Gemini: similar headroom, far fewer agents");
  const capped = pickBalancedPeer([1, 2], profiles, { quotas, thresholds, loads: new Map([["agy_local", 15]]), total: 24, maxShare: 0.6, nowMs: NOW });
  assert.equal(profiles[capped].adapterType, "codex_local", "Gemini is at its 60% cap");
});

test("failover with balancing: new failovers spread, agents already on a peer stay put", () => {
  const balance = { enabled: true, loads: new Map([["codex_local", 13], ["agy_local", 6]]), total: 24, maxShare: 0.6, nowMs: NOW };
  const agentPolicy = { id: "a", name: "Agent", profiles };
  const fromPeak = selectProfileForAgent({ agentPolicy, currentAgent: agentOn(0), quotas, thresholds, commands, cwd, balance });
  assert.equal(fromPeak.targetProfile.adapterType, "agy_local");
  assert.match(fromPeak.reason, /most headroom/);

  const onCodex = selectProfileForAgent({ agentPolicy, currentAgent: agentOn(1), quotas, thresholds, commands, cwd, balance });
  assert.equal(onCodex.targetProfile.model, "gpt-6.3-astra", "no peer-to-peer hop");
  assert.equal(onCodex.changed, false);

  const fixed = selectProfileForAgent({ agentPolicy, currentAgent: agentOn(0), quotas, thresholds, commands, cwd, balance: null });
  assert.equal(fixed.targetProfile.model, "gpt-6.3-astra", "without balancing: fixed order");
});

test("balancing never blocks the return to the peak model", () => {
  const healthy = { ...quotas, claude_fable: { ok: true, worstUsedPct: 10 }, claude_all: { ok: true, worstUsedPct: 10 } };
  const d = selectProfileForAgent({
    agentPolicy: { id: "a", name: "Agent", profiles },
    currentAgent: agentOn(2),
    quotas: healthy,
    thresholds,
    commands,
    cwd,
    balance: { enabled: true, loads: new Map(), total: 24, maxShare: 0.6, nowMs: NOW },
  });
  assert.equal(d.targetIndex, 0);
});

test("alerts: login failure, exhausted agents, waiting suggestions, sign-in expiry, rollback and auto-added", () => {
  const alerts = computeAlerts({
    policy: { agents: [{ id: "n1", name: "New QA", roleGroup: "codex_throughput", autoAdded: new Date(NOW - H).toISOString() }] },
    quotas: { codex: { reactiveInfo: { kind: "auth", count: 2, errorCode: "refresh_token_invalidated", agentName: "CTO" } } },
    decisions: [{ name: "QA", reason: "all pools exhausted/unavailable (...); holding x" }],
    catalog: {
      suggestions: [{ status: "pending", summary: "Add gpt-6.4-astra", valid: true }],
      audit: [{ id: "r1", at: new Date(NOW - H).toISOString(), kind: "rollback", by: "router", summary: "Rolled back: x" }],
    },
    claudeProbe: { refreshTokenExpiresAt: new Date(NOW + 3 * 24 * H).toISOString(), lastGood: { at: new Date(NOW - 10 * 60_000).toISOString() }, lastAttemptAt: "x" },
    nowMs: NOW,
  });
  const keys = alerts.map((a) => a.key).sort();
  assert.deepEqual(keys, ["auth:codex", "enroll:n1", "exhausted", "rollback:r1", "signin:claude", "suggestions"]);
  assert.match(alerts.find((a) => a.key === "auth:codex").body, /codex login/);
});

function fakeIssues(initial = []) {
  const store = [...initial];
  const calls = { create: [], update: [], comment: [] };
  return {
    calls,
    store,
    async list({ originKind }) {
      return store.filter((i) => i.originKind === originKind);
    },
    async create(input) {
      calls.create.push(input.originId);
      const issue = { id: `i${store.length + 1}`, status: input.status, originKind: input.originKind, originId: input.originId };
      store.push(issue);
      return issue;
    },
    async update(id, patch) {
      calls.update.push([id, patch.status]);
      Object.assign(store.find((i) => i.id === id), patch, { completedAt: new Date(NOW).toISOString() });
    },
    async createComment(id) {
      calls.comment.push(id);
    },
  };
}

test("alert tasks: one per condition, closed when it clears, events once, user-closed conditions snoozed 24 h", async () => {
  const issues = fakeIssues();
  const alerts = [
    { key: "auth:codex", kind: "condition", priority: "high", title: "t", body: "b" },
    { key: "rollback:r1", kind: "event", priority: "high", title: "t", body: "b" },
  ];
  await syncAlertIssues({ issues, companyId: "c", alerts, assigneeUserId: "local-board", nowMs: NOW });
  assert.deepEqual(issues.calls.create, ["auth:codex", "rollback:r1"]);
  await syncAlertIssues({ issues, companyId: "c", alerts, nowMs: NOW + 60_000 });
  assert.equal(issues.calls.create.length, 2, "no duplicates while open");

  // Condition clears -> its task is closed; the event task is left for you.
  const out = await syncAlertIssues({ issues, companyId: "c", alerts: [], nowMs: NOW + 120_000 });
  assert.deepEqual(out.closed, ["auth:codex"]);
  assert.equal(issues.store.find((i) => i.originId === "rollback:r1").status, "todo");

  // Condition comes back within 24 h of being closed -> stays closed.
  await syncAlertIssues({ issues, companyId: "c", alerts: [alerts[0]], nowMs: NOW + 2 * H });
  assert.equal(issues.calls.create.length, 2);
  await syncAlertIssues({ issues, companyId: "c", alerts: [alerts[0]], nowMs: NOW + 25 * H });
  assert.equal(issues.calls.create.length, 3, "re-opened after the 24 h snooze");
  assert.equal(issues.store[0].originKind, ALERT_ORIGIN_KIND);
});
