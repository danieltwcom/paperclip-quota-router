import assert from "node:assert/strict";
import test from "node:test";

import {
  applyConfig,
  chainDiff,
  checkConfig,
  describeConfigChanges,
  EFFORTS,
  editableConfig,
  effortsFor,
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
  agentView(after, A.visual).overrides = {};
  const lines = describeConfigChanges(before, after);
  assert.ok(lines.includes("Visual & Game Feel Consultant: gpt-6.3-astra effort high → default"));
  assert.ok(lines.includes("Visual & Game Feel Consultant: pin gpt-6.3-astra → none"));
  assert.ok(lines.includes("CTO: tier critical → standard"));
  assert.ok(lines.includes("Hard limit: 93 → 90"));
  assert.ok(lines.includes("gpt-6.2-sol: rank 2 → 3"));
  assert.ok(lines.includes("codex_throughput rank 1: Codex → Claude → Gemini ⇒ Claude → Codex → Gemini"));
  assert.deepEqual(describeConfigChanges(before, clone(before)), []);
});

// ---------------------------------------------------------------------------
// Dashboard actions: read, preview, apply, undo
// ---------------------------------------------------------------------------

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runCatalogAction } from "../src/router.js";

async function sandbox(policy = fixturePolicy(), state = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-config-"));
  const paths = { policyPath: path.join(dir, "policy.json"), statePath: path.join(dir, "state.json"), logPath: path.join(dir, "router.log") };
  fs.writeFileSync(paths.policyPath, JSON.stringify(policy, null, 2));
  fs.writeFileSync(paths.statePath, JSON.stringify(state));
  const smokeCalls = [];
  const opts = (smokeOk = true) => ({
    ...paths,
    catalogOverrides: {
      smoke: async ({ provider, model }) => {
        smokeCalls.push(`${provider}:${model}`);
        return { ok: smokeOk, at: new Date().toISOString(), detail: smokeOk ? "OK" : "exit 1" };
      },
    },
  });
  const readPolicy = () => JSON.parse(fs.readFileSync(paths.policyPath, "utf8"));
  const readState = () => JSON.parse(fs.readFileSync(paths.statePath, "utf8"));
  return { dir, paths, opts, smokeCalls, readPolicy, readState };
}

test("config-read returns the view, a version and each agent's chain", async () => {
  const sb = await sandbox();
  const { result } = await runCatalogAction("config-read", {}, sb.opts());
  assert.equal(result.version, policyVersion(fixturePolicy()));
  assert.equal(result.chains[A.visual][0], "gpt-6.3-astra (high)");
  assert.equal(result.chains[A.legacy], undefined);
  assert.deepEqual(result.options.tiers, ["critical", "standard", "flexible"]);
  assert.equal(result.rolloutActive, false);
});

test("config-preview reports changes and affected agents without saving", async () => {
  const sb = await sandbox();
  const { result: read } = await runCatalogAction("config-read", {}, sb.opts());
  agentView(read.view, A.visual).pin = null;
  const { result } = await runCatalogAction("config-preview", { view: read.view, baseVersion: read.version }, sb.opts());
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.changes, ["Visual & Game Feel Consultant: pin gpt-6.3-astra → none"]);
  assert.equal(result.affected[0].name, "Visual & Game Feel Consultant");
  assert.equal(result.chains[A.visual][0], "claude-fable-5-2 (high)");
  assert.deepEqual(sb.readPolicy(), fixturePolicy());
});

test("config-apply saves with a backup and a history entry; undo restores it and keeps agents added since", async () => {
  const sb = await sandbox();
  const { result: read } = await runCatalogAction("config-read", {}, sb.opts());
  agentView(read.view, A.visual).pin = null;
  agentView(read.view, A.visual).overrides = {}; // its Astra effort would be left over
  read.view.guards.thresholds.hardPct = 90;
  const { result } = await runCatalogAction("config-apply", { view: read.view, baseVersion: read.version }, sb.opts());
  assert.equal(result.saved, true);
  assert.equal(result.config.version, policyVersion(sb.readPolicy()));
  const saved = sb.readPolicy();
  assert.equal(saved.agents.find((a) => a.id === A.visual).pin, undefined);
  assert.equal(saved.thresholds.hardPct, 90);
  assert.equal(fs.readdirSync(path.join(sb.dir, "backups")).length, 1);
  const entry = sb.readState().catalog.audit.at(-1);
  assert.equal(entry.by, "you (dashboard)");
  assert.equal(entry.configEdit, true);
  assert.match(entry.summary, /Visual & Game Feel Consultant: pin gpt-6.3-astra → none \(\+2 more\)/);
  assert.match(fs.readFileSync(sb.paths.logPath, "utf8"), /CONFIG you \(dashboard\): .*Hard limit: 93 → 90/);

  // An agent is auto-added after the edit; undo must not drop it.
  const withNew = sb.readPolicy();
  withNew.agents.push({ id: "new-agent", name: "New Agent", roleGroup: "codex_throughput", autoAdded: "2026-12-17T00:00:00Z" });
  fs.writeFileSync(sb.paths.policyPath, JSON.stringify(withNew, null, 2));

  await runCatalogAction("undo", {}, sb.opts());
  const undone = sb.readPolicy();
  assert.equal(undone.agents.find((a) => a.id === A.visual).pin, "gpt-6.3-astra");
  assert.deepEqual(undone.agents.find((a) => a.id === A.visual).overrides, { "gpt-6.3-astra": { modelReasoningEffort: "high" } });
  assert.equal(undone.thresholds.hardPct, 93);
  assert.ok(undone.agents.some((a) => a.id === "new-agent"));
});

test("config-apply refuses when policy.json changed since the page read it", async () => {
  const sb = await sandbox();
  const { result: read } = await runCatalogAction("config-read", {}, sb.opts());
  const changed = sb.readPolicy();
  changed.thresholds.softPct = 75;
  fs.writeFileSync(sb.paths.policyPath, JSON.stringify(changed, null, 2));
  agentView(read.view, A.visual).pin = null;
  await assert.rejects(runCatalogAction("config-apply", { view: read.view, baseVersion: read.version }, sb.opts()), /changed since you opened/);
  assert.equal(sb.readPolicy().agents.find((a) => a.id === A.visual).pin, "gpt-6.3-astra");
});

test("config-apply: errors block, warnings need a confirm", async () => {
  const sb = await sandbox({ ...fixturePolicy(), catalog: { ...fixturePolicy().catalog, protectedModels: ["gemini-4-neon-high"] } });
  const { result: read } = await runCatalogAction("config-read", {}, sb.opts());
  const bad = clone(read.view);
  agentView(bad, A.qa).roleGroup = "nope";
  await assert.rejects(runCatalogAction("config-apply", { view: bad, baseVersion: read.version }, sb.opts()), /Not saved: .*unknown role group/);

  read.view.models.find((m) => m.id === "gemini-4-neon-high").rank = 1;
  await assert.rejects(runCatalogAction("config-apply", { view: read.view, baseVersion: read.version }, sb.opts()), /Confirm the warnings/);
  const { result } = await runCatalogAction("config-apply", { view: read.view, baseVersion: read.version, confirmWarnings: true }, sb.opts());
  assert.equal(result.saved, true);
  assert.equal(sb.readPolicy().models.find((m) => m.id === "gemini-4-neon-high").rank, 1);
});

test("config-apply smoke-tests a model before it goes active, and saves nothing if it fails", async () => {
  const sb = await sandbox();
  const { result: read } = await runCatalogAction("config-read", {}, sb.opts());
  read.view.models.unshift({ id: "gpt-6.4-astra", provider: "codex", rank: 1, status: "active" });
  const { result: preview } = await runCatalogAction("config-preview", { view: read.view, baseVersion: read.version }, sb.opts());
  assert.deepEqual(preview.needsSmoke, ["codex:gpt-6.4-astra"]);

  await assert.rejects(runCatalogAction("config-apply", { view: read.view, baseVersion: read.version }, sb.opts(false)), /failed its smoke test/);
  assert.equal(sb.readPolicy().models.some((m) => m.id === "gpt-6.4-astra"), false);

  const { result } = await runCatalogAction("config-apply", { view: read.view, baseVersion: read.version }, sb.opts(true));
  assert.equal(result.saved, true);
  assert.deepEqual(sb.smokeCalls, ["codex:gpt-6.4-astra", "codex:gpt-6.4-astra"]);
  assert.equal(sb.readState().catalog.smoke["codex:gpt-6.4-astra"].ok, true);
});

test("config-apply: table edits wait for a running rollout; careful mode starts a canary rollout", async () => {
  const sb = await sandbox();
  const { result: read } = await runCatalogAction("config-read", {}, sb.opts());
  read.view.roleGroups.codex_throughput.ranks["1"] = ["claude", "codex", "gemini"];
  const { result } = await runCatalogAction("config-apply", { view: read.view, baseVersion: read.version, careful: true }, sb.opts());
  assert.equal(result.rollout, true);
  const rollout = sb.readState().catalog.rollout;
  assert.equal(rollout.phase, "canary");
  assert.deepEqual(rollout.affected.map((a) => a.name), ["QA Engineer"]);

  const { result: again } = await runCatalogAction("config-read", {}, sb.opts());
  assert.equal(again.rolloutActive, true);
  again.view.roleGroups.codex_throughput.ranks["2"] = ["claude", "codex", "gemini"];
  await assert.rejects(runCatalogAction("config-apply", { view: again.view, baseVersion: again.version }, sb.opts()), /still rolling out/);

  // Agent-level edits are still allowed during a rollout.
  const { result: third } = await runCatalogAction("config-read", {}, sb.opts());
  agentView(third.view, A.ceo).priority = "critical";
  const { result: ok } = await runCatalogAction("config-apply", { view: third.view, baseVersion: third.version }, sb.opts());
  assert.equal(ok.saved, true);
});

test("config-apply with no changes saves nothing", async () => {
  const sb = await sandbox();
  const { result: read } = await runCatalogAction("config-read", {}, sb.opts());
  const { result } = await runCatalogAction("config-apply", { view: read.view, baseVersion: read.version }, sb.opts());
  assert.equal(result.saved, false);
  assert.equal(fs.existsSync(path.join(sb.dir, "backups")), false);
});

test("warnings the saved policy already has don't need a confirm on later edits", async () => {
  const policy = fixturePolicy();
  policy.agents.find((a) => a.id === A.qa).overrides = { "claude-haiku-9": { effort: "high" } }; // leftover
  const sb = await sandbox(policy);
  const { result: read } = await runCatalogAction("config-read", {}, sb.opts());
  assert.equal(read.warnings.length, 1);
  agentView(read.view, A.ceo).priority = "critical";
  const { result: preview } = await runCatalogAction("config-preview", { view: read.view, baseVersion: read.version }, sb.opts());
  assert.deepEqual(preview.warnings, []);
  assert.equal(preview.existingWarnings.length, 1);
  const { result } = await runCatalogAction("config-apply", { view: read.view, baseVersion: read.version }, sb.opts());
  assert.equal(result.saved, true);
});

test("checkConfig: Codex max, ultra and persistent are known efforts; ultra and persistent warn about cost", () => {
  const policy = fixturePolicy();
  const view = editableConfig(policy);
  agentView(view, A.qa).overrides = { "gpt-6.3-astra": { modelReasoningEffort: "max" } };
  let res = checkConfig(applyConfig(policy, view), policy);
  assert.deepEqual(res.errors, []);
  assert.ok(!res.warnings.some((w) => /QA Engineer/.test(w)), "max needs no warning");

  agentView(view, A.qa).overrides = { "gpt-6.3-astra": { modelReasoningEffort: "ultra" } };
  res = checkConfig(applyConfig(policy, view), policy);
  assert.ok(res.warnings.some((w) => /QA Engineer: effort "ultra" for gpt-6.3-astra runs subagents/.test(w)));

  agentView(view, A.qa).overrides = { "gpt-6.3-astra": { modelReasoningEffort: "persistent" } };
  res = checkConfig(applyConfig(policy, view), policy);
  assert.ok(res.warnings.some((w) => /QA Engineer: effort "persistent" for gpt-6.3-astra keeps one run going for hours/.test(w)));
});

test("checkConfig: with the Codex cache's effort list, a level the model lacks is flagged", () => {
  const policy = fixturePolicy();
  const view = editableConfig(policy);
  const codexEfforts = { "gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] };
  agentView(view, A.qa).overrides = { "gpt-6.3-astra": { modelReasoningEffort: "minimal" } };
  const res = checkConfig(applyConfig(policy, view), policy, { codexEfforts });
  assert.ok(res.warnings.some((w) => /QA Engineer: effort "minimal" for gpt-6.3-astra is not one of low, medium, high, xhigh, max, ultra, persistent/.test(w)));
  // Without the cache list, minimal is still a known Codex effort.
  assert.ok(!checkConfig(applyConfig(policy, view), policy).warnings.some((w) => /minimal/.test(w)));
});

test("effortsFor: the model's own Codex list wins, else the provider list", () => {
  const codexEfforts = { "gpt-6-luna": ["low", "medium", "high", "xhigh", "max"] };
  assert.deepEqual(effortsFor("codex", "gpt-6-luna", codexEfforts), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(effortsFor("codex", "gpt-unknown", codexEfforts), EFFORTS.codex);
  assert.deepEqual(effortsFor("claude", "claude-fable-5-2", codexEfforts), EFFORTS.claude);
});

test("readConfig offers the dashboard each Codex model's own effort list", async () => {
  const { readConfig } = await import("../src/config-actions.js");
  const policy = fixturePolicy();
  const codexEfforts = { "gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] };
  const res = readConfig({ policy, catalog: { codexEfforts } });
  assert.deepEqual(res.options.modelEfforts.codex, codexEfforts);
  assert.ok(res.options.efforts.codex.includes("max"));
  assert.deepEqual(readConfig({ policy, catalog: {} }).options.modelEfforts.codex, {});
});
