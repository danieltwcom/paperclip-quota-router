import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  affectedAgents,
  applyChanges,
  applyGroupChanges,
  buildChain,
  chainsEqual,
  expandPolicy,
  migrateLegacyPolicy,
  validateModelTable,
} from "../src/catalog.js";
import {
  advanceRollout,
  approveSuggestion,
  buildSuggestion,
  analyzeOnce,
  buildAdvisorPrompt,
  diffDiscovery,
  enrollUnmanaged,
  normalizeAdvisorChanges,
  normalizeCatalogState,
  parseCodexTokens,
  rollbackTable,
  runCatalogCycle,
  smokeTestModel,
  startRollout,
  undoLastChange,
  updateSettings,
} from "../src/catalog-cycle.js";
import { buildDashboardSnapshot } from "../src/router.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
const legacyExample = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "policy.example.json"), "utf8"));
const NOW = Date.parse("2026-12-15T09:00:00Z");
const HOUR = 3600_000;

function catalogPolicy() {
  return migrateLegacyPolicy(legacyExample).policy;
}

const noSave = async () => {};

test("migration reproduces every legacy chain exactly", () => {
  const { policy, mismatches } = migrateLegacyPolicy(legacyExample);
  assert.deepEqual(mismatches, []);
  assert.equal(chainsEqual(legacyExample, policy).equal, true);
  assert.ok(policy.models.every((m) => ["claude", "codex", "gemini"].includes(m.provider)));
  assert.equal(policy.catalog.mode, "manual", "manual approval is the default");
  for (const a of policy.agents) assert.equal(a.profiles, undefined, `${a.name} has no hand-written chain`);
});

test("migration also reproduces the live-style policy (orchestrator swarm overrides, soft shift)", () => {
  const live = path.join(repoRoot, "config", "policy.live.json");
  if (!fs.existsSync(live)) return; // only present in a developer checkout
  const legacy = JSON.parse(fs.readFileSync(live, "utf8"));
  const { policy, mismatches } = migrateLegacyPolicy(legacy);
  assert.deepEqual(mismatches, []);
  assert.equal(chainsEqual(legacy, policy).equal, true);
});

test("a new model is a one-row edit: adding a better rank-1 Codex model changes only chains that use Codex rank 1", () => {
  const policy = catalogPolicy();
  const after = applyChanges(policy.models, [
    { op: "add", provider: "codex", model: "gpt-6.4-astra", rank: 1 },
    { op: "retire", provider: "codex", model: "gpt-6.3-astra" },
  ]);
  const affected = affectedAgents(policy, { models: policy.models }, { models: after });
  assert.ok(affected.length > 0);
  for (const a of affected) {
    assert.ok(a.after.includes("gpt-6.4-astra"));
    assert.ok(!a.after.includes("gpt-6.3-astra"));
  }
  const codexPeak = affected.find((a) => a.before[0] === "gpt-6.3-astra");
  assert.equal(codexPeak.after[0], "gpt-6.4-astra");
  assert.equal(codexPeak.peakChanged, true);
});

test("hard rules: last model of a group, pins, protected models and smoke tests", () => {
  const policy = catalogPolicy();
  policy.agents[0].pin = policy.models.find((m) => m.provider === "claude").id;
  policy.catalog.protectedModels = ["gemini-4-neon-high"];
  const allGeminiRetired = policy.models.map((m) => (m.provider === "gemini" ? { ...m, status: "retired" } : m));
  const errors = validateModelTable(policy, allGeminiRetired);
  assert.ok(errors.some((e) => /protected/.test(e)));

  const pinnedGone = policy.models.map((m) => (m.id === policy.agents[0].pin ? { ...m, status: "retired" } : m));
  assert.ok(validateModelTable(policy, pinnedGone).some((e) => /pinned/.test(e)));

  const onlyRank3 = policy.models.map((m) => (Number(m.rank) === 3 ? { ...m, status: "retired" } : m));
  if (Object.values(policy.roleGroups).some((g) => g.ranks["3"])) {
    assert.ok(validateModelTable(policy, onlyRank3).some((e) => /no active model at rank 3/.test(e)));
  }

  const added = applyChanges(policy.models, [{ op: "add", provider: "codex", model: "gpt-6.4-astra", rank: 1 }]);
  assert.ok(validateModelTable(policy, added, { smoke: {} }).some((e) => /smoke test/.test(e)));
  assert.deepEqual(validateModelTable(policy, added, { smoke: { "codex:gpt-6.4-astra": { ok: true } } }), []);
});

test("keepOnModel: suggestions can't move a kept agent off its model or retire that model", () => {
  const policy = catalogPolicy();
  const fableAgent = policy.agents.find((a) => buildChain({ agent: a, roleGroups: policy.roleGroups, models: policy.models })[0].model.startsWith("claude-"));
  const model = buildChain({ agent: fableAgent, roleGroups: policy.roleGroups, models: policy.models })[0].model;
  policy.catalog.keepOnModel = { [model]: [fableAgent.id] };
  assert.deepEqual(validateModelTable(policy, policy.models), []);
  const retired = policy.models.map((m) => (m.id === model ? { ...m, status: "retired" } : m));
  const errs = validateModelTable(policy, retired);
  assert.ok(errs.some((e) => /must stay on/.test(e)));
  assert.ok(errs.some((e) => /protected/.test(e)));
  const group = fableAgent.roleGroup;
  const reordered = applyGroupChanges(policy.roleGroups, [{ op: "set_group_order", group, rank: 1, providers: ["codex", "claude", "gemini"] }]);
  assert.ok(validateModelTable(policy, policy.models, { roleGroups: reordered }).some((e) => /must stay on/.test(e)));
});

test("fallback-strategy changes reorder a group's providers and always need approval", () => {
  const policy = catalogPolicy();
  const group = Object.keys(policy.roleGroups).find((g) => policy.roleGroups[g].ranks["2"]?.length === 3);
  const order = [...policy.roleGroups[group].ranks["2"]].reverse();
  const roleGroups = applyGroupChanges(policy.roleGroups, [{ op: "set_group_order", group, rank: 2, providers: order }]);
  assert.deepEqual(roleGroups[group].ranks["2"], order);
  const s = buildSuggestion({
    policy,
    changes: [{ op: "set_group_order", group, rank: 2, providers: order }],
    source: "ai:manual",
    summary: "reorder",
    catalog: normalizeCatalogState(),
    nowMs: NOW,
  });
  assert.equal(s.valid, true);
  assert.equal(s.needsApproval, true);
  assert.ok(s.affected.length > 0);
  assert.ok(validateModelTable(policy, policy.models, { roleGroups: { x: { ranks: { 1: ["codex", "codex"] } } } }).length > 0);
});

test("advisor output is sanitised", () => {
  const out = normalizeAdvisorChanges([
    { op: "add", provider: "codex", model: "gpt-6.4-astra", rank: 1, group: "", providers: [], reason: "new" },
    { op: "add", provider: "codex", model: "x", rank: 0, group: "", providers: [], reason: "bad rank" },
    { op: "explode", provider: "codex", model: "x", rank: 1 },
    { op: "set_group_order", provider: "", model: "", rank: 2, group: "qa", providers: ["gemini", "nope", "codex"], reason: "r" },
  ]);
  assert.deepEqual(out.map((c) => c.op), ["add", "set_group_order"]);
  assert.deepEqual(out[1].providers, ["gemini", "codex"]);
  assert.equal(parseCodexTokens("…\ntokens used\n10,768\n"), 10768);
});

test("discovery: first scan records, later scans flag new and gone models", () => {
  const first = diffDiscovery({ seen: null, available: { codex: ["a", "b"] }, models: [] });
  assert.deepEqual(first.newModels, []);
  const later = diffDiscovery({
    seen: { codex: ["a", "b"] },
    available: { codex: ["b", "c"] },
    models: [{ provider: "codex", id: "z", status: "active", rank: 1 }],
  });
  assert.deepEqual(later.newModels, [{ provider: "codex", id: "c" }]);
  assert.deepEqual(later.goneModels, [{ provider: "codex", id: "a" }]);
  assert.deepEqual(later.notListed, [{ provider: "codex", id: "z" }]);
});

test("smoke test passes only on exit 0 with OK in the reply", async () => {
  const commands = { codex: "codex", claude: "claude", agy: "agy" };
  const ok = await smokeTestModel({ provider: "gemini", model: "m", commands, run: async () => ({ code: 0, stdout: "OK\n", stderr: "" }) });
  assert.equal(ok.ok, true);
  const noOk = await smokeTestModel({ provider: "codex", model: "m", commands, run: async () => ({ code: 0, stdout: "hello", stderr: "tokens used\n500" }) });
  assert.equal(noOk.ok, false);
  assert.equal(noOk.tokens, 500);
  const timeout = await smokeTestModel({ provider: "claude", model: "m", commands, run: async () => ({ code: -1, stdout: "", stderr: "", timedOut: true }) });
  assert.match(timeout.detail, /no reply/);
});

function rolloutFixture() {
  const policy = catalogPolicy();
  const after = applyChanges(policy.models, [{ op: "add", provider: "codex", model: "gpt-6.4-astra", rank: 1 }]);
  const suggestion = { id: "s1", summary: "add 6.4", after: { models: after, roleGroups: policy.roleGroups } };
  const rollout = startRollout({ policy, suggestion, nowMs: NOW });
  const agentsById = new Map(policy.agents.map((a) => [a.id, { id: a.id, status: "idle" }]));
  return { policy, after, rollout, agentsById };
}

const settings = {
  rollout: { canaryRuns: 2, canaryMaxHours: 24, maxSwitchesPerCheck: 2, rollbackFailures: 2, rollbackWindow: 5 },
};

test("rollout: one canary per group first, capped switches, then the rest", () => {
  const { rollout, agentsById } = rolloutFixture();
  assert.ok(rollout.affected.length >= 2);
  const groups = new Set(rollout.affected.map((a) => a.roleGroup));

  const s1 = advanceRollout({ rollout, agentsById, runs: [], settings, nowMs: NOW });
  assert.equal(s1.outcome, "continue");
  assert.ok(Object.keys(s1.rollout.allowed).length <= settings.rollout.maxSwitchesPerCheck);
  assert.equal(s1.rollout.phase, "canary");

  // Canaries succeed twice -> rolling, until everyone is moved.
  let r = s1.rollout;
  let t = NOW;
  for (let i = 0; i < 20 && r.phase !== "done"; i += 1) {
    t += HOUR;
    const runs = Object.keys(r.allowed).flatMap((id) => [
      { agentId: id, status: "succeeded", finishedAt: new Date(t - 10_000).toISOString() },
      { agentId: id, status: "succeeded", finishedAt: new Date(t - 5_000).toISOString() },
    ]);
    const step = advanceRollout({ rollout: r, agentsById, runs, settings, nowMs: t });
    assert.notEqual(step.outcome, "rollback");
    r = step.rollout;
    if (step.outcome === "complete") break;
  }
  assert.equal(r.phase, "done");
  assert.equal(Object.keys(r.allowed).length, rollout.affected.length);
  assert.ok(r.canaries.length >= Math.min(groups.size, 1));
});

test("rollout: running agents are never moved; repeated failures roll back", () => {
  const { rollout, agentsById, policy } = rolloutFixture();
  for (const a of rollout.affected) agentsById.set(a.id, { id: a.id, status: "running" });
  const blocked = advanceRollout({ rollout, agentsById, runs: [], settings, nowMs: NOW });
  assert.equal(Object.keys(blocked.rollout.allowed).length, 0);

  for (const a of rollout.affected) agentsById.set(a.id, { id: a.id, status: "idle" });
  const s1 = advanceRollout({ rollout, agentsById, runs: [], settings, nowMs: NOW });
  const canary = Object.keys(s1.rollout.allowed)[0];
  const failing = [
    { agentId: canary, status: "failed", errorCode: "adapter_failed", finishedAt: new Date(NOW + 60_000).toISOString() },
    { agentId: canary, status: "failed", errorCode: "adapter_failed", finishedAt: new Date(NOW + 120_000).toISOString() },
  ];
  const s2 = advanceRollout({ rollout: s1.rollout, agentsById, runs: failing, settings, nowMs: NOW + HOUR });
  assert.equal(s2.outcome, "rollback");

  // Quota failures are not the model's fault and do not roll back.
  const quota = failing.map((r) => ({ ...r, errorCode: "provider_quota", error: "usage limit reached" }));
  assert.notEqual(advanceRollout({ rollout: s1.rollout, agentsById, runs: quota, settings, nowMs: NOW + HOUR }).outcome, "rollback");

  const rb = rollbackTable(s1.rollout, applyChanges(policy.models, [{ op: "add", provider: "codex", model: "gpt-6.4-astra", rank: 1 }]));
  assert.ok(rb.models.find((m) => m.id === "gpt-6.4-astra").status === "on_hold");
  assert.deepEqual(rb.held, ["codex:gpt-6.4-astra"]);
});

test("during a rollout, agents not yet let through keep their old chain", () => {
  const { policy, after, rollout } = rolloutFixture();
  const live = { ...policy, models: after };
  const first = rollout.affected[0];
  const before = expandPolicy(live, { rollout }).agents.find((a) => a.id === first.id);
  assert.ok(!before.profiles.some((p) => p.model === "gpt-6.4-astra"));
  const moved = expandPolicy(live, { rollout: { ...rollout, allowed: { [first.id]: new Date(NOW).toISOString() } } }).agents.find((a) => a.id === first.id);
  assert.ok(moved.profiles.some((p) => p.model === "gpt-6.4-astra"));
});

test("auto-enrol keeps the agent's current model and flags it for review", () => {
  const policy = catalogPolicy();
  const neonHigh = policy.models.find((m) => m.provider === "gemini" && m.rank === 2 && !m.groups);
  const { policy: next, added, skipped } = enrollUnmanaged({
    policy,
    agents: [
      { id: "new1", name: "New Gemini QA", status: "idle", adapterType: "agy_local", adapterConfig: { model: neonHigh.id } },
      { id: "new2", name: "Odd one", status: "idle", adapterType: "agy_local", adapterConfig: { model: "gemini-9-unknown" } },
      { id: "new3", name: "HTTP bot", status: "idle", adapterType: "http", adapterConfig: {} },
    ],
    nowMs: NOW,
  });
  assert.equal(added.length, 1);
  const entry = next.agents.find((a) => a.id === "new1");
  assert.equal(entry.roleGroup, "gemini_core");
  assert.ok(entry.autoAdded);
  const chain = buildChain({ agent: entry, roleGroups: next.roleGroups, models: next.models });
  assert.equal(chain[0].model, neonHigh.id, "keeps its current model as peak");
  assert.deepEqual(skipped.map((s) => s.name), ["Odd one", "HTTP bot"]);
});

function tmpPolicyFile(policy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-catalog-"));
  const file = path.join(dir, "policy.json");
  fs.writeFileSync(file, JSON.stringify(policy));
  return { file, dir, read: () => JSON.parse(fs.readFileSync(file, "utf8")) };
}

test("manual mode: AI suggestion waits; approve writes the table with a backup and starts a rollout; undo restores", async () => {
  const policy = catalogPolicy();
  const tmp = tmpPolicyFile(policy);
  const smokeCalls = [];
  const deps = {
    discover: async () => ({ available: { codex: ["gpt-6.3-astra", "gpt-6.4-astra"] }, errors: [] }),
    smoke: async ({ provider, model }) => {
      smokeCalls.push(`${provider}:${model}`);
      return { ok: true, at: new Date(NOW).toISOString(), detail: "replied OK" };
    },
    advisor: async () => ({
      ok: true,
      summary: "Add gpt-6.4-astra at rank 1",
      changes: [{ op: "add", provider: "codex", model: "gpt-6.4-astra", rank: 1, reason: "newer" }],
      tokens: 12000,
    }),
    save: (await import("../src/catalog-cycle.js")).savePolicy,
    log: async () => {},
  };
  const agents = policy.agents.map((a) => ({ id: a.id, name: a.name, status: "idle" }));
  const agentsById = new Map(agents.map((a) => [a.id, a]));
  // First scan just records what exists.
  let cycle = await runCatalogCycle({ policy, policyPath: tmp.file, catalog: { sourcesVersion: 2, seen: { codex: ["gpt-6.3-astra"] } }, agents: [], agentsById, runs: [], quotas: {}, deps, nowMs: NOW });
  const pending = cycle.catalog.suggestions.at(-1);
  assert.equal(pending.status, "pending", "manual mode never applies by itself");
  assert.deepEqual(smokeCalls, ["codex:gpt-6.4-astra"]);
  assert.equal(cycle.catalog.advisorRuns.at(-1).tokens, 12000);
  assert.ok(!tmp.read().models.some((m) => m.id === "gpt-6.4-astra"));

  const approved = await approveSuggestion({ policy: cycle.policy, policyPath: tmp.file, catalog: cycle.catalog, id: pending.id, nowMs: NOW });
  assert.ok(tmp.read().models.some((m) => m.id === "gpt-6.4-astra"));
  assert.ok(fs.readdirSync(path.join(tmp.dir, "backups")).length >= 1, "a backup of the old policy was written");
  assert.ok(approved.catalog.rollout);
  assert.equal(approved.catalog.audit.at(-1).kind, "apply");

  const undone = await undoLastChange({ policy: approved.policy, policyPath: tmp.file, catalog: approved.catalog, nowMs: NOW + 1000 });
  assert.ok(!tmp.read().models.some((m) => m.id === "gpt-6.4-astra"));
  assert.equal(undone.catalog.rollout, null);
});

test("auto mode applies table-only suggestions, but fallback-strategy changes still wait; off switch stops everything", async () => {
  const base = catalogPolicy();
  const group = Object.keys(base.roleGroups)[0];
  const ranks = Object.keys(base.roleGroups[group].ranks);
  const providers = [...base.roleGroups[group].ranks[ranks[0]]].reverse();
  const make = (changes) => ({
    discover: async () => ({ available: { codex: ["gpt-6.3-astra", "gpt-6.4-astra"] }, errors: [] }),
    smoke: async () => ({ ok: true, at: new Date(NOW).toISOString(), detail: "ok" }),
    advisor: async () => ({ ok: true, summary: "s", changes, tokens: 1 }),
    save: noSave,
    log: async () => {},
  });
  const auto = { ...base, catalog: { ...base.catalog, mode: "auto" } };
  const runs = { agents: [], agentsById: new Map(), runs: [], quotas: {} };
  const seen = { sourcesVersion: 2, seen: { codex: ["gpt-6.3-astra"] } };

  const c1 = await runCatalogCycle({ policy: auto, policyPath: "x", catalog: seen, ...runs, deps: make([{ op: "add", provider: "codex", model: "gpt-6.4-astra", rank: 1, reason: "" }]), nowMs: NOW });
  assert.equal(c1.catalog.suggestions.at(-1).status, "applied");

  const c2 = await runCatalogCycle({ policy: auto, policyPath: "x", catalog: seen, ...runs, deps: make([{ op: "set_group_order", group, rank: Number(ranks[0]), providers, reason: "" }]), nowMs: NOW });
  assert.equal(c2.catalog.suggestions.at(-1).status, "pending");

  const off = { ...auto, catalog: { ...auto.catalog, enabled: false } };
  let called = false;
  const deps = { ...make([]), discover: async () => { called = true; return { available: {}, errors: [] }; } };
  await runCatalogCycle({ policy: off, policyPath: "x", catalog: seen, ...runs, deps, nowMs: NOW });
  assert.equal(called, false);
});

test("AI analysis respects its trigger: manual never runs on its own, schedule runs every N hours", async () => {
  const base = catalogPolicy();
  let calls = 0;
  const deps = {
    discover: async () => ({ available: { codex: ["gpt-6.3-astra", "brand-new"] }, errors: [] }),
    smoke: async () => ({ ok: true, at: new Date(NOW).toISOString() }),
    advisor: async () => {
      calls += 1;
      return { ok: true, summary: "none", changes: [], tokens: 5 };
    },
    save: noSave,
    log: async () => {},
  };
  const ctx = { policyPath: "x", agents: [], agentsById: new Map(), runs: [], quotas: {}, deps };
  const manual = { ...base, catalog: { ...base.catalog, advisor: { trigger: "manual" } } };
  await runCatalogCycle({ policy: manual, catalog: { sourcesVersion: 2, seen: { codex: ["gpt-6.3-astra"] } }, ...ctx, nowMs: NOW });
  assert.equal(calls, 0, "manual: discovery may find models, but no AI tokens are spent");

  const sched = { ...base, catalog: { ...base.catalog, advisor: { trigger: "schedule", everyHours: 12 } } };
  const c1 = await runCatalogCycle({ policy: sched, catalog: { sourcesVersion: 2, seen: { codex: ["gpt-6.3-astra", "brand-new"] } }, ...ctx, nowMs: NOW });
  assert.equal(calls, 1);
  await runCatalogCycle({ policy: sched, catalog: { ...c1.catalog, scannedAt: new Date(NOW).toISOString() }, ...ctx, nowMs: NOW + 2 * HOUR });
  assert.equal(calls, 1, "not again within 12 hours");
  await runCatalogCycle({ policy: sched, catalog: { ...c1.catalog, scannedAt: new Date(NOW).toISOString() }, ...ctx, nowMs: NOW + 13 * HOUR });
  assert.equal(calls, 2);
});

test("settings: mode, trigger and schedule are validated and saved", async () => {
  const policy = catalogPolicy();
  const next = await updateSettings({ policy, policyPath: "x", patch: { mode: "auto", trigger: "schedule", everyHours: 48 }, save: noSave });
  assert.equal(next.catalog.mode, "auto");
  assert.equal(next.catalog.advisor.trigger, "schedule");
  assert.equal(next.catalog.advisor.everyHours, 48);
  await assert.rejects(updateSettings({ policy, policyPath: "x", patch: { mode: "yolo" }, save: noSave }));
});

test("dashboard snapshot expands a raw catalog policy and includes the models view", () => {
  const policy = catalogPolicy();
  const snap = buildDashboardSnapshot({ policy, quotas: {}, agentsById: new Map(), savedState: { catalog: {} } });
  assert.equal(snap.agents.length, policy.agents.length);
  assert.equal(snap.catalog.settings.mode, "manual");
  assert.equal(snap.catalog.models.length, policy.models.length);
  assert.equal(snap.catalog.canUndo, false);
});

test("every AI analysis run is kept with its outcome and summary, including when nothing needs to change", async () => {
  const policy = catalogPolicy();
  const catalog = normalizeCatalogState({ sourcesVersion: 2 });
  const base = { policy, agentsById: new Map(), runs: [], quotas: {}, trigger: "manual", nowMs: NOW };
  const smoke = async () => ({ ok: true, at: new Date(NOW).toISOString(), detail: "ok" });

  const none = await analyzeOnce({
    ...base,
    catalog,
    deps: { smoke, advisor: async () => ({ ok: true, summary: "  Table is current; no new models beat rank 1.  ", changes: [], tokens: 900 }) },
  });
  assert.equal(none.suggestion, null);
  const r1 = none.catalog.advisorRuns.at(-1);
  assert.equal(r1.outcome, "no_changes");
  assert.equal(r1.summary, "Table is current; no new models beat rank 1.");
  assert.equal(r1.changeCount, 0);
  assert.equal(r1.tokens, 900);
  assert.deepEqual(none.run, r1);

  const failed = await analyzeOnce({ ...base, catalog: none.catalog, deps: { smoke, advisor: async () => ({ ok: false, error: "AI analysis timed out", tokens: null }) } });
  const r2 = failed.catalog.advisorRuns.at(-1);
  assert.equal(r2.outcome, "failed");
  assert.equal(r2.error, "AI analysis timed out");
  assert.equal(failed.catalog.advisorRuns.length, 2);

  const suggested = await analyzeOnce({
    ...base,
    catalog: failed.catalog,
    deps: { smoke, advisor: async () => ({ ok: true, summary: "Add gpt-6.4-astra", changes: [{ op: "add", provider: "codex", model: "gpt-6.4-astra", rank: 1, reason: "newer" }], tokens: 5 }) },
  });
  const r3 = suggested.catalog.advisorRuns.at(-1);
  assert.equal(r3.outcome, "suggested");
  assert.equal(r3.changeCount, 1);
  assert.equal(r3.suggestionId, suggested.suggestion.id);

  const view = buildDashboardSnapshot({ policy, quotas: {}, agentsById: new Map(), savedState: { catalog: suggested.catalog } }).catalog;
  assert.deepEqual(view.advisor.runs.map((r) => r.outcome), ["suggested", "failed", "no_changes"], "newest first");
  assert.equal(view.advisor.runs[0].suggestionStatus, "pending");
  assert.equal(view.advisor.runs[2].summary, "Table is current; no new models beat rank 1.");
});

test("the AI is asked to explain itself even when it suggests nothing", () => {
  const prompt = buildAdvisorPrompt({ policy: catalogPolicy(), available: {}, newModels: [], stats: {}, quotas: {} });
  assert.match(prompt, /Always write the summary/);
  assert.match(prompt, /even when changes is empty/);
});
