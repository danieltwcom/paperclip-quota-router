import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { agentTier, buildCleanAdapterConfig, selectProfileForAgent, tierThresholds } from "../src/planner.js";
import { runCatalogAction } from "../src/router.js";

const base = { softPct: 80, hardPct: 93, restorePct: 70 };
const commands = { codex: "codex", claude: "claude", agy: "agy" };
const cwd = "C:/work";
const profiles = [
  { qualityRank: 1, adapterType: "claude_local", model: "claude-fable-5-2", effort: "high", tier: "peak", buckets: ["claude_all"], softShiftToPeer: true },
  { qualityRank: 1, adapterType: "codex_local", model: "gpt-6.3-astra", modelReasoningEffort: "high", tier: "peer", buckets: ["codex"] },
  { qualityRank: 2, adapterType: "claude_local", model: "claude-opus-5-5", effort: "high", tier: "downgrade", buckets: ["claude_all"] },
  { qualityRank: 3, adapterType: "codex_local", model: "gpt-6.3-luna", modelReasoningEffort: "medium", tier: "downgrade", buckets: ["codex"] },
];
const agentOn = (idx) => ({
  id: "a",
  name: "A",
  status: "idle",
  adapterType: profiles[idx].adapterType,
  adapterConfig: buildCleanAdapterConfig({ currentConfig: {}, profile: profiles[idx], commands, cwd }),
});
const pick = (tier, quotas, idx = 0) =>
  selectProfileForAgent({
    agentPolicy: { id: "a", name: "A", profiles },
    currentAgent: agentOn(idx),
    quotas,
    thresholds: tierThresholds(base, tier),
    commands,
    cwd,
  }).targetProfile.model;

test("tier comes from the agent, then its role group, else standard", () => {
  const groups = { claude_frontier: { priority: "critical" } };
  assert.equal(agentTier({ roleGroup: "claude_frontier" }, groups), "critical");
  assert.equal(agentTier({ roleGroup: "claude_frontier", priority: "flexible" }, groups), "flexible");
  assert.equal(agentTier({ roleGroup: "other" }, groups), "standard");
  assert.equal(agentTier({ priority: "bogus" }, groups), "standard");
});

test("flexible thresholds are lower; critical ignores soft and forecast pressure", () => {
  assert.deepEqual(tierThresholds(base, "flexible"), { softPct: 70, hardPct: 80, restorePct: 60 });
  const c = tierThresholds(base, "critical");
  assert.equal(c.hardPct, 93);
  assert.equal(c.ignoreSoft, true);
  assert.equal(c.useForecast, false);
  assert.deepEqual(tierThresholds(base, "standard"), base);
});

test("under soft pressure a critical agent keeps its peak model while others shift", () => {
  const quotas = { claude_all: { ok: true, worstUsedPct: 85 }, codex: { ok: true, worstUsedPct: 10 } };
  assert.equal(pick("critical", quotas), "claude-fable-5-2");
  assert.equal(pick("standard", quotas), "gpt-6.3-astra");
});

test("at 82% a flexible agent gives the pool up; critical keeps it", () => {
  const quotas = { claude_all: { ok: true, worstUsedPct: 82 }, codex: { ok: true, worstUsedPct: 10 } };
  assert.equal(pick("flexible", quotas), "gpt-6.3-astra");
  assert.equal(pick("critical", quotas), "claude-fable-5-2");
});

test("flexible agents leave a busy pool that standard agents stay on", () => {
  const noShift = profiles.map(({ softShiftToPeer, ...p }) => p);
  const quotas = { claude_all: { ok: true, worstUsedPct: 85 }, codex: { ok: true, worstUsedPct: 10 } };
  const run = (tier) =>
    selectProfileForAgent({
      agentPolicy: { id: "a", name: "A", profiles: noShift },
      currentAgent: agentOn(0),
      quotas,
      thresholds: tierThresholds(base, tier),
      commands,
      cwd,
    }).targetProfile.model;
  assert.equal(run("standard"), "claude-fable-5-2");
  assert.equal(run("flexible"), "gpt-6.3-astra");
});

test("everyone leaves at the hard limit, critical included", () => {
  const quotas = { claude_all: { ok: true, worstUsedPct: 95 }, codex: { ok: true, worstUsedPct: 10 } };
  assert.equal(pick("critical", quotas), "gpt-6.3-astra");
});

test("forecast pressure moves standard agents early but not critical ones", () => {
  const quotas = { claude_all: { ok: true, worstUsedPct: 60, forecast: { soon: true } }, codex: { ok: true, worstUsedPct: 10 } };
  assert.equal(pick("standard", quotas), "gpt-6.3-astra");
  assert.equal(pick("critical", quotas), "claude-fable-5-2");
});

test("set-priority saves the tier to policy.json (standard removes it)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-prio-"));
  const policyPath = path.join(dir, "policy.json");
  const statePath = path.join(dir, "state.json");
  const logPath = path.join(dir, "router.log");
  const example = JSON.parse(fs.readFileSync(new URL("../config/policy.catalog.example.json", import.meta.url), "utf8"));
  fs.writeFileSync(policyPath, JSON.stringify(example, null, 2));
  const agentId = example.agents[0].id;

  await runCatalogAction("set-priority", { agentId, priority: "critical" }, { policyPath, statePath, logPath });
  let saved = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  assert.equal(saved.agents[0].priority, "critical");
  assert.match(fs.readFileSync(logPath, "utf8"), /PRIORITY .* set to critical/);

  await runCatalogAction("set-priority", { agentId, priority: "standard" }, { policyPath, statePath, logPath });
  saved = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  assert.equal("priority" in saved.agents[0], false);

  await assert.rejects(runCatalogAction("set-priority", { agentId, priority: "vip" }, { policyPath, statePath, logPath }), /one of critical/);
});
