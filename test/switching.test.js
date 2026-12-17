import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { explainDecision, formatDuration } from "../src/explain.js";
import { buildCleanAdapterConfig, pickLeastUsed, selectProfileForAgent, switchingMode, tierThresholds } from "../src/planner.js";
import { applyConfig, checkConfig, describeConfigChanges, editableConfig } from "../src/config-edit.js";
import { buildDashboardSnapshot, compareSwitching, planAgents, runCatalogAction } from "../src/router.js";
import { expandPolicy } from "../src/catalog.js";

const BASE = { softPct: 80, hardPct: 93, restorePct: 70, reactiveCooldownMin: 20 };
const COMMANDS = { agy: "agy", claude: "claude", codex: "codex" };
const NOW = Date.now();
const reset = new Date(NOW + 30 * 3600e3).toISOString();
const q = (pct, extra = {}) => ({ ok: true, worstUsedPct: pct, resetAt: reset, ...extra });

function policy(extra = {}) {
  return {
    paperclipBaseUrl: "http://x",
    companyId: "c1",
    cwd: "/work",
    commands: COMMANDS,
    thresholds: BASE,
    catalog: { mode: "manual" },
    models: [
      { id: "claude-fable-5-2", provider: "claude", rank: 1, status: "active" },
      { id: "gpt-6.3-astra", provider: "codex", rank: 1, status: "active" },
      { id: "gemini-4-neon-xhigh", provider: "gemini", rank: 1, status: "active" },
      { id: "claude-opus-5-5", provider: "claude", rank: 2, status: "active" },
    ],
    roleGroups: {
      frontier: { ranks: { 1: ["claude", "codex", "gemini"], 2: ["claude"] } },
      claude_only: { ranks: { 1: ["claude"], 2: ["claude"] } },
    },
    agents: [
      { id: "a1", name: "CTO", roleGroup: "frontier" },
      { id: "a2", name: "Writer", roleGroup: "claude_only" },
    ],
    ...extra,
  };
}

function agentsOn(expanded, overrides = {}) {
  return new Map(
    expanded.agents.map((a) => {
      const p = a.profiles[overrides[a.id] ?? 0];
      return [a.id, { id: a.id, name: a.name, status: "idle", adapterType: p.adapterType, adapterConfig: buildCleanAdapterConfig({ profile: p, commands: COMMANDS, cwd: "/work" }) }];
    }),
  );
}

function decide(raw, quotas, { agentId = "a1", on = 0, status = "idle" } = {}) {
  const expanded = expandPolicy(raw);
  const agentsById = agentsOn(expanded, { [agentId]: on });
  agentsById.get(agentId).status = status;
  const row = planAgents({ rawPolicy: raw, policy: expanded, quotas, agentsById }).find((x) => x.agentPolicy.id === agentId);
  return row.decision;
}

test("explains a same-rank move in plain words, with when it returns", () => {
  const d = decide(policy(), { claude_fable: q(97), claude_all: q(40), codex: q(30), gemini: q(50) });
  assert.equal(d.targetProfile.model, "gpt-6.3-astra");
  assert.match(d.explain.summary, /^Claude Fable is 97% used \(full at 93%\), so it uses gpt-6\.3-astra/);
  assert.match(d.explain.summary, /It goes back to claude-fable-5-2 when Claude Fable drops to 70% or less\./);
  assert.deepEqual(d.explain.steps.map((s) => s.state), ["full", "target", "later", "later"]);
});

test("explains a move one quality step down", () => {
  const d = decide(policy(), { claude_fable: q(97), claude_all: q(40) }, { agentId: "a2" });
  assert.equal(d.targetProfile.model, "claude-opus-5-5");
  assert.match(d.explain.summary, /no other rank-1 model is usable, so it uses claude-opus-5-5, one quality step down/);
});

test("explains waiting to return, unreadable usage and a running agent", () => {
  // On the peer; Fable came down to 80%: still above 70%, so it waits.
  const waiting = decide(policy(), { claude_fable: q(80), claude_all: q(40), codex: q(30), gemini: q(50) }, { on: 1 });
  assert.equal(waiting.targetProfile.model, "gpt-6.3-astra");
  assert.equal(waiting.explain.steps[0].state, "waiting");
  assert.match(waiting.explain.steps[0].text, /needs 70% or less/);
  assert.match(waiting.explain.summary, /claude-fable-5-2 is its first choice, but Claude Fable is 80%, needs 70% or less, so it stays on gpt-6\.3-astra/);

  const unknown = decide(policy(), { claude_fable: { ok: false }, claude_all: q(40), codex: q(30) });
  assert.match(unknown.explain.summary, /usage can't be read right now, so it stays where it is/);

  const running = decide(policy(), { claude_fable: q(97), claude_all: q(40), codex: q(30), gemini: q(50) }, { status: "running" });
  assert.equal(running.deferred, true);
  assert.match(running.explain.summary, /It is running a task now, so it moves to gpt-6\.3-astra when that finishes\./);
});

test("shows the forecast on the agent's chain", () => {
  const forecast = { soon: true, hoursToHard: 1 + 40 / 60, beforeReset: true };
  const d = decide(policy({ priorities: {} }), { claude_fable: q(60, { forecast }), claude_all: q(40), codex: q(30), gemini: q(50) });
  assert.equal(d.targetProfile.model, "gpt-6.3-astra");
  assert.equal(d.explain.steps[0].state, "early");
  assert.equal(d.explain.steps[0].forecast, "forecast: full in 1 h 40 m");
  assert.equal(formatDuration(0.5), "30 m");
  assert.equal(formatDuration(50), "2 d 2 h");
});

test("simpler rules: the tier decides early moves; the peer is the least used", () => {
  assert.equal(switchingMode({}), "classic");
  assert.equal(switchingMode({ switching: { mode: "simple" } }), "simple");
  assert.equal(tierThresholds(BASE, "standard", {}, "simple").softShift, true);
  assert.equal(tierThresholds(BASE, "flexible", {}, "simple").softShift, true);
  assert.equal(tierThresholds(BASE, "critical", {}, "simple").softShift, undefined);
  assert.equal(tierThresholds(BASE, "standard").softShift, undefined);

  const quotas = { claude_fable: q(85), claude_all: q(40), codex: q(60), gemini: q(20) };
  // Classic: 85% is under the hard limit and the group has no soft shift: stays on Fable.
  assert.equal(decide(policy(), quotas).targetProfile.model, "claude-fable-5-2");
  // Simpler: standard tier moves early at the soft limit, to the least used peer (Gemini 20%).
  const simple = decide(policy({ switching: { mode: "simple" } }), quotas);
  assert.equal(simple.targetProfile.model, "gemini-4-neon-xhigh");
  assert.match(simple.explain.summary, /least used rank-1 option/);
  // Critical agents still only leave a full model.
  const critical = policy({ switching: { mode: "simple" } });
  critical.agents[0].priority = "critical";
  assert.equal(decide(critical, quotas).targetProfile.model, "claude-fable-5-2");

  const profiles = [{ buckets: ["codex"] }, { buckets: ["gemini"] }, { buckets: ["claude_all", "claude_fable"] }];
  assert.equal(pickLeastUsed([0, 1, 2], profiles, quotas), 1);
});

test("dry run lists exactly the agents the simpler rules would place differently", () => {
  const raw = policy();
  const expanded = expandPolicy(raw);
  const quotas = { claude_fable: q(85), claude_all: q(40), codex: q(60), gemini: q(20) };
  const out = compareSwitching({ policy: raw, nextPolicy: { ...raw, switching: { mode: "simple" } }, quotas, agentsById: agentsOn(expanded) });
  assert.equal(out.checked, 2);
  assert.deepEqual(out.moves.map((m) => [m.name, m.before, m.after]), [["CTO", "claude-fable-5-2", "gemini-4-neon-xhigh"]]);
  assert.match(out.moves[0].summary, /soft limit/);
  // No change, no moves.
  assert.deepEqual(compareSwitching({ policy: raw, nextPolicy: raw, quotas, agentsById: agentsOn(expanded) }).moves, []);
});

test("settings page edits the switching rules like any guard", () => {
  const raw = policy();
  const view = editableConfig(raw);
  assert.deepEqual(view.guards.switching, { mode: "classic" });
  assert.deepEqual(applyConfig(raw, view), raw);
  view.guards.switching.mode = "simple";
  const next = applyConfig(raw, view);
  assert.deepEqual(next.switching, { mode: "simple" });
  assert.deepEqual(describeConfigChanges(editableConfig(raw), editableConfig(next)), ["Switching rules: classic → simple"]);
  view.guards.switching.mode = "fast";
  assert.match(checkConfig(applyConfig(raw, view), raw).errors.join(), /Switching rules must be one of classic, simple/);
});

test("the dashboard shows why each agent is on its model", () => {
  const raw = policy();
  const expanded = expandPolicy(raw);
  const quotas = { claude_fable: q(97), claude_all: q(40), codex: q(30), gemini: q(50) };
  const snap = buildDashboardSnapshot({ policy: raw, quotas, agentsById: agentsOn(expanded), savedState: {} });
  const cto = snap.agents.find((a) => a.name === "CTO");
  assert.match(cto.why.summary, /so it uses gpt-6\.3-astra/);
  assert.equal(cto.why.nextModel, "gpt-6.3-astra");
  assert.equal(cto.reason, cto.why.summary);
  assert.equal(snap.switchingMode, "classic");
});

test("config-simulate runs the draft against the saved reading without the lock", async () => {
  const raw = policy({ paperclipBaseUrl: "" });
  const expanded = expandPolicy(raw);
  const agents = [...agentsOn(expanded).values()];
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url.includes("/agents") ? agents : []));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  raw.paperclipBaseUrl = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-sim-"));
  const paths = { policyPath: path.join(dir, "policy.json"), statePath: path.join(dir, "state.json"), logPath: path.join(dir, "log") };
  fs.writeFileSync(paths.policyPath, JSON.stringify(raw));
  fs.writeFileSync(paths.statePath, JSON.stringify({ lastCheckedAt: new Date().toISOString(), quotas: { claude_fable: q(85), claude_all: q(40), codex: q(60), gemini: q(20) } }));
  try {
    const { result: read } = await runCatalogAction("config-read", {}, paths);
    read.view.guards.switching.mode = "simple";
    const { result } = await runCatalogAction("config-simulate", { view: read.view }, paths);
    assert.deepEqual(result.moves.map((m) => m.after), ["gemini-4-neon-xhigh"]);
    assert.ok(result.readingAt);
    // Nothing was saved.
    assert.equal(JSON.parse(fs.readFileSync(paths.policyPath, "utf8")).switching, undefined);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("explainDecision copes with a decision that has no chain detail", () => {
  assert.deepEqual(explainDecision({ agentPolicy: { profiles: [] }, decision: { reason: "x" }, quotas: {}, thresholds: BASE }), { summary: "x", steps: [], onIndex: -1 });
  // selectProfileForAgent exposes what the explanation needs.
  const d = selectProfileForAgent({
    agentPolicy: { id: "z", name: "Z", profiles: expandPolicy(policy()).agents[0].profiles },
    currentAgent: { adapterType: "claude_local", adapterConfig: {}, status: "idle" },
    quotas: { claude_fable: q(10), claude_all: q(10) },
    thresholds: BASE,
    commands: COMMANDS,
    cwd: "/work",
  });
  assert.equal(d.evals.length, 4);
  assert.equal(d.allExhausted, false);
});
