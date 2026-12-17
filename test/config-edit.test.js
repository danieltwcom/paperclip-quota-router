import assert from "node:assert/strict";
import test from "node:test";

import {
  applyConfig,
  chainDiff,
  checkConfig,
  describeConfigChanges,
  editableConfig,
  policyVersion,
} from "../src/config-edit.js";

const A = {
  ceo: "00000000-0000-0000-0000-0000000000a1",
  cto: "00000000-0000-0000-0000-0000000000a2",
  visual: "00000000-0000-0000-0000-0000000000a3",
  qa: "00000000-0000-0000-0000-0000000000a4",
  legacy: "00000000-0000-0000-0000-0000000000a5",
};

/** A small policy shaped like a real studio policy (models table + role groups). */
export function fixturePolicy() {
  return {
    paperclipBaseUrl: "http://localhost:3100",
    companyId: "company-1",
    cwd: "/work",
    commands: { agy: "agy", claude: "claude", codex: "codex" },
    pollIntervalSec: 180,
    thresholds: { softPct: 80, hardPct: 93, restorePct: 70, reactiveCooldownMin: 20 },
    catalog: {
      mode: "manual",
      keepOnModel: { "claude-fable-5-2": [A.cto] },
      advisor: { provider: "gemini", model: "gemini-pro-orchestrator-neon" },
    },
    models: [
      { id: "claude-fable-5-2", provider: "claude", rank: 1, status: "active" },
      { id: "gpt-6.3-astra", provider: "codex", rank: 1, status: "active" },
      { id: "gemini-pro-orchestrator-neon", provider: "gemini", rank: 1, status: "active", groups: ["orchestrator"] },
      { id: "gemini-4-neon-xhigh", provider: "gemini", rank: 1, status: "active" },
      { id: "claude-opus-5-5", provider: "claude", rank: 2, status: "active" },
      { id: "gpt-6.2-sol", provider: "codex", rank: 2, status: "active" },
      { id: "gemini-4-neon-high", provider: "gemini", rank: 2, status: "active" },
    ],
    roleGroups: {
      orchestrator: { ranks: { 1: ["gemini", "codex", "claude"], 2: ["claude", "codex", "gemini"] } },
      claude_frontier: { ranks: { 1: ["claude", "codex", "gemini"], 2: ["claude", "codex", "gemini"] } },
      claude_visual: { ranks: { 1: ["claude", "gemini"], 2: ["claude", "gemini"] } },
      codex_throughput: { ranks: { 1: ["codex", "claude", "gemini"], 2: ["codex", "claude", "gemini"] }, softShiftPeak: true },
    },
    agents: [
      {
        id: A.ceo,
        name: "CEO",
        roleGroup: "orchestrator",
        skipTimerWhenNoActionableWork: true,
        overrides: { "gemini-pro-orchestrator-neon": { swarmMode: "on_demand", swarmMaxWorkers: 3 } },
      },
      { id: A.cto, name: "CTO", roleGroup: "claude_frontier", priority: "critical" },
      {
        id: A.visual,
        name: "Visual & Game Feel Consultant",
        roleGroup: "claude_visual",
        priority: "flexible",
        pin: "gpt-6.3-astra",
        overrides: { "gpt-6.3-astra": { modelReasoningEffort: "high" } },
      },
      { id: A.qa, name: "QA Engineer", roleGroup: "codex_throughput", autoAdded: "2026-12-15T00:00:00Z" },
      {
        id: A.legacy,
        name: "Legacy Agent",
        profiles: [{ qualityRank: 1, adapterType: "codex_local", model: "gpt-6.3-astra", buckets: ["codex"] }],
      },
    ],
  };
}

const clone = (x) => JSON.parse(JSON.stringify(x));
const agentView = (view, id) => view.agents.find((a) => a.id === id);

test("round trip: applying the unchanged view leaves the policy exactly as it was", () => {
  const policy = fixturePolicy();
  const next = applyConfig(policy, editableConfig(policy));
  assert.deepEqual(next, policy);
  assert.equal(policyVersion(next), policyVersion(policy));
});

test("the view hides file-only settings and shows agents with their effective settings", () => {
  const view = editableConfig(fixturePolicy());
  assert.deepEqual(Object.keys(view).sort(), ["agents", "guards", "models", "roleGroups"]);
  assert.equal(JSON.stringify(view).includes("localhost:3100"), false);
  assert.equal(JSON.stringify(view).includes("company-1"), false);

  assert.deepEqual(agentView(view, A.cto), {
    id: A.cto, name: "CTO", editable: true, roleGroup: "claude_frontier", pin: null, priority: "critical", locked: true, overrides: {},
  });
  assert.equal(agentView(view, A.qa).priority, "standard");
  assert.equal(agentView(view, A.legacy).editable, false);

  assert.deepEqual(view.guards.thresholds, { softPct: 80, hardPct: 93, restorePct: 70, reactiveCooldownMin: 20 });
  assert.deepEqual(view.guards.flexible, { hardPct: 80, softPct: 70, restorePct: 60 });
  assert.equal(view.guards.forecast.enabled, true);
  assert.equal(view.guards.balance.maxShare, 0.6);
  assert.equal(view.guards.alerts.enabled, true);
  assert.deepEqual(view.guards.protectedModels, []);
  assert.equal(view.guards.rollout.canaryRuns, 3);
});

test("agent edits land in policy.json; unknown keys and legacy agents are left alone", () => {
  const policy = fixturePolicy();
  const view = editableConfig(policy);
  const visual = agentView(view, A.visual);
  visual.pin = null;
  visual.priority = "standard";
  visual.overrides = {};
  const qa = agentView(view, A.qa);
  qa.roleGroup = "claude_frontier";
  qa.overrides = { "claude-fable-5-2": { effort: "xhigh" } };
  agentView(view, A.legacy).roleGroup = "claude_frontier"; // read-only: ignored

  const next = applyConfig(policy, view);
  const byId = (id) => next.agents.find((a) => a.id === id);
  assert.deepEqual(byId(A.visual), { id: A.visual, name: "Visual & Game Feel Consultant", roleGroup: "claude_visual" });
  assert.equal(byId(A.qa).roleGroup, "claude_frontier");
  assert.equal(byId(A.qa).autoAdded, "2026-12-15T00:00:00Z");
  assert.deepEqual(byId(A.qa).overrides, { "claude-fable-5-2": { effort: "xhigh" } });
  assert.deepEqual(byId(A.legacy), policy.agents.find((a) => a.id === A.legacy));
  assert.equal(byId(A.ceo).skipTimerWhenNoActionableWork, true);
  assert.equal(next.paperclipBaseUrl, policy.paperclipBaseUrl);
  assert.notEqual(policyVersion(next), policyVersion(policy));
});

test("a locked agent stays locked on its new first model when its pin changes", () => {
  const policy = fixturePolicy();
  const view = editableConfig(policy);
  agentView(view, A.cto).pin = "gpt-6.3-astra";
  let next = applyConfig(policy, view);
  assert.deepEqual(next.catalog.keepOnModel, { "gpt-6.3-astra": [A.cto] });

  const v2 = editableConfig(next);
  agentView(v2, A.cto).locked = false;
  next = applyConfig(next, v2);
  assert.deepEqual(next.catalog.keepOnModel, {});

  const v3 = editableConfig(next);
  agentView(v3, A.qa).locked = true;
  next = applyConfig(next, v3);
  assert.deepEqual(next.catalog.keepOnModel, { "gpt-6.3-astra": [A.qa] });
});

test("guards: only changed sections are written, and defaults are not copied into the file", () => {
  const policy = fixturePolicy();
  const view = editableConfig(policy);
  view.guards.thresholds.hardPct = 90;
  view.guards.balance.maxShare = 0.5;
  view.guards.protectedModels = ["claude-fable-5-2"];
  const next = applyConfig(policy, view);
  assert.deepEqual(next.thresholds, { softPct: 80, hardPct: 90, restorePct: 70, reactiveCooldownMin: 20 });
  assert.deepEqual(next.balance, { enabled: true, maxShare: 0.5 });
  assert.deepEqual(next.catalog.protectedModels, ["claude-fable-5-2"]);
  assert.equal(next.forecast, undefined);
  assert.equal(next.alerts, undefined);
  assert.equal(next.priorities, undefined);
  assert.equal(next.catalog.rollout, undefined);
});

test("models and role groups are replaced from the view", () => {
  const policy = fixturePolicy();
  const view = editableConfig(policy);
  view.models.find((m) => m.id === "gpt-6.2-sol").effort = "xhigh";
  view.roleGroups.codex_throughput.ranks["1"] = ["claude", "codex", "gemini"];
  view.roleGroups.codex_throughput.priority = "flexible";
  const next = applyConfig(policy, view);
  assert.equal(next.models.find((m) => m.id === "gpt-6.2-sol").effort, "xhigh");
  assert.deepEqual(next.roleGroups.codex_throughput.ranks["1"], ["claude", "codex", "gemini"]);
  assert.equal(next.roleGroups.codex_throughput.priority, "flexible");
});

test("checkConfig: the unchanged policy has no problems", () => {
  const policy = fixturePolicy();
  assert.deepEqual(checkConfig(policy, policy), { errors: [], warnings: [] });
});

test("checkConfig: broken agents, groups and models are errors", () => {
  const policy = fixturePolicy();
  const view = editableConfig(policy);
  agentView(view, A.qa).roleGroup = "nope";
  agentView(view, A.visual).pin = "gpt-6.2-sol-retired";
  agentView(view, A.ceo).priority = "vip";
  view.models.push({ id: "bad", provider: "mistral", rank: 1, status: "active" });
  delete view.roleGroups.claude_frontier; // CTO still uses it
  const { errors } = checkConfig(applyConfig(policy, view), policy);
  const all = errors.join("\n");
  assert.match(all, /QA Engineer.*unknown role group "nope"/);
  assert.match(all, /CTO.*unknown role group "claude_frontier"/);
  assert.match(all, /Visual & Game Feel Consultant.*gpt-6.2-sol-retired/);
  assert.match(all, /CEO.*tier "vip"/);
  assert.match(all, /unknown provider "mistral"/);
});

test("checkConfig: retiring a group's last model at a rank is an error", () => {
  const policy = fixturePolicy();
  const view = editableConfig(policy);
  for (const m of view.models) if (m.rank === 2) m.status = "retired";
  const { errors } = checkConfig(applyConfig(policy, view), policy);
  assert.ok(errors.some((e) => /no active model at rank 2/.test(e)));
});

test("checkConfig: protected and locked models give warnings, not errors, for your own edits", () => {
  const policy = fixturePolicy();
  policy.catalog.protectedModels = ["gemini-4-neon-high"];
  const view = editableConfig(policy);
  view.models.find((m) => m.id === "gemini-4-neon-high").rank = 1;
  view.models.find((m) => m.id === "claude-fable-5-2").status = "on_hold";
  agentView(view, A.cto).locked = false; // otherwise the lock would block retiring its model
  const { errors, warnings } = checkConfig(applyConfig(policy, view), policy);
  assert.deepEqual(errors, []);
  assert.ok(warnings.some((w) => /gemini-4-neon-high is protected/.test(w)));
});

test("checkConfig: threshold ranges and order", () => {
  const policy = fixturePolicy();
  const view = editableConfig(policy);
  view.guards.thresholds.softPct = 95; // above hard
  view.guards.thresholds.reactiveCooldownMin = 0;
  view.guards.flexible.restorePct = 75; // above flexible soft (70)
  view.guards.balance.maxShare = 1.5;
  view.guards.forecast.leadHours = 0;
  view.guards.rollout.rollbackFailures = 9; // more than the window (5)
  const { errors } = checkConfig(applyConfig(policy, view), policy);
  const all = errors.join("\n");
  assert.match(all, /restore < soft < hard/);
  assert.match(all, /cooldown/i);
  assert.match(all, /Flexible tier/);
  assert.match(all, /max share/i);
  assert.match(all, /lead time/i);
  assert.match(all, /rollback/i);
});

test("checkConfig: leftover per-model settings and unusual effort values are warnings", () => {
  const policy = fixturePolicy();
  const view = editableConfig(policy);
  agentView(view, A.qa).overrides = { "claude-haiku-9": { effort: "high" }, "gpt-6.3-astra": { modelReasoningEffort: "turbo" } };
  const { errors, warnings } = checkConfig(applyConfig(policy, view), policy);
  assert.deepEqual(errors, []);
  assert.ok(warnings.some((w) => /QA Engineer.*claude-haiku-9.*not in its chain/.test(w)));
  assert.ok(warnings.some((w) => /QA Engineer.*turbo/.test(w)));
});

test("chainDiff shows each agent's chain before and after, with effort", () => {
  const policy = fixturePolicy();
  const view = editableConfig(policy);
  agentView(view, A.visual).pin = null;
  agentView(view, A.qa).overrides = { "gpt-6.3-astra": { modelReasoningEffort: "xhigh" } };
  const diff = chainDiff(policy, applyConfig(policy, view));
  assert.deepEqual(diff.map((d) => d.name).sort(), ["QA Engineer", "Visual & Game Feel Consultant"]);
  const visual = diff.find((d) => d.id === A.visual);
  assert.equal(visual.before[0], "gpt-6.3-astra (high)");
  assert.equal(visual.after[0], "claude-fable-5-2 (high)");
  assert.equal(visual.peakChanged, true);
  const qa = diff.find((d) => d.id === A.qa);
  assert.equal(qa.before[0], "gpt-6.3-astra (high)");
  assert.equal(qa.after[0], "gpt-6.3-astra (xhigh)");
  assert.equal(qa.peakChanged, true);
});

test("describeConfigChanges lists edits in plain words", () => {
  const policy = fixturePolicy();
  const before = editableConfig(policy);
  const after = clone(before);
  agentView(after, A.visual).pin = null;
  agentView(after, A.cto).priority = "standard";
  after.guards.thresholds.hardPct = 90;
  after.models.find((m) => m.id === "gpt-6.2-sol").rank = 3;
  after.roleGroups.codex_throughput.ranks["1"] = ["claude", "codex", "gemini"];
  const lines = describeConfigChanges(before, after);
  assert.ok(lines.includes("Visual & Game Feel Consultant: pin gpt-6.3-astra → none"));
  assert.ok(lines.includes("CTO: tier critical → standard"));
  assert.ok(lines.includes("Hard limit: 93 → 90"));
  assert.ok(lines.includes("gpt-6.2-sol: rank 2 → 3"));
  assert.ok(lines.includes("codex_throughput rank 1: Codex → Claude → Gemini ⇒ Claude → Codex → Gemini"));
  assert.deepEqual(describeConfigChanges(before, clone(before)), []);
});
