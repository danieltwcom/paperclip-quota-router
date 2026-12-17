import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { buildCleanAdapterConfig, selectProfileForAgent, windowsShellEnv } from "../src/planner.js";
import {
  detectReactiveQuotaFailures,
  parseAgyUsageOutput,
  parseClaudeUsageResponse,
  parseCodexUsageResponse,
} from "../src/probes.js";

const policyPath = path.resolve(import.meta.dirname, "..", "config", "policy.example.json");
const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));

function fakeAgentFromPolicy(agentPolicy, profileIdx = 0, status = "idle") {
  const profile = agentPolicy.profiles[profileIdx];
  return {
    id: agentPolicy.id,
    name: agentPolicy.name,
    status,
    adapterType: profile.adapterType,
    adapterConfig: buildCleanAdapterConfig({
      currentConfig: { timeoutSec: 3600, graceSec: 15 },
      profile,
      commands: policy.commands,
      cwd: policy.cwd,
    }),
  };
}

function makeHealthyQuotas() {
  return {
    gemini: { ok: true, bucket: "gemini", fiveHourUsedPct: 3, weeklyUsedPct: 22, worstUsedPct: 22 },
    codex: { ok: true, bucket: "codex", fiveHourUsedPct: 2, weeklyUsedPct: 0, worstUsedPct: 2 },
    claude_all: { ok: true, bucket: "claude_all", fiveHourUsedPct: null, weeklyUsedPct: 30, worstUsedPct: 30 },
    claude_fable: { ok: true, bucket: "claude_fable", fiveHourUsedPct: null, weeklyUsedPct: 30, worstUsedPct: 30 },
  };
}

test("parsers handle agy usage, codex wham/usage, and claude oauth/usage with scoped Fable limit", () => {
  const agyParsed = parseAgyUsageOutput([
    "Gemini Models\tWeekly Limit Remaining\t78%\t2026-12-20T04:10:27Z",
    "Gemini Models\tFive Hour Limit Remaining\t97%\t2026-12-14T18:12:30Z",
    "Claude and GPT models\tWeekly Limit Remaining\t100%\t",
  ].join("\n"));
  assert.equal(agyParsed.ok, true);
  assert.equal(agyParsed.fiveHourUsedPct, 3);
  assert.equal(agyParsed.weeklyUsedPct, 22);
  assert.equal(agyParsed.worstUsedPct, 22);

  const codexParsed = parseCodexUsageResponse({
    plan_type: "plus",
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 2, reset_at: 1797282962 },
      secondary_window: { used_percent: 0, reset_at: 1797869762 },
    },
  });
  assert.equal(codexParsed.ok, true);
  assert.equal(codexParsed.planType, "plus");
  assert.equal(codexParsed.worstUsedPct, 2);

  const claudeParsed = parseClaudeUsageResponse({
    five_hour: null,
    seven_day: { utilization: 79, utilization_precise: 78.7, resets_at: "2026-12-15T13:00:00Z" },
    limits: [
      { kind: "weekly_all", percent: 79, percent_precise: 78.7, resets_at: "2026-12-15T13:00:00Z", scope: null },
      { kind: "weekly_scoped", percent: 100, percent_precise: 100, resets_at: "2026-12-15T13:00:00Z", scope: { model: { display_name: "Fable" } } },
    ],
  });
  assert.equal(claudeParsed.claude_all.ok, true);
  assert.equal(claudeParsed.claude_all.worstUsedPct, 78.7);
  assert.equal(claudeParsed.claude_fable.ok, true);
  assert.equal(claudeParsed.claude_fable.worstUsedPct, 100);
});

test("when all pools are healthy (<80%), all configured agents select Peak Quality (index 0)", () => {
  const quotas = makeHealthyQuotas();
  assert.equal(policy.agents.length, 7);
  for (const ap of policy.agents) {
    const decision = selectProfileForAgent({
      agentPolicy: ap,
      currentAgent: fakeAgentFromPolicy(ap, 0),
      quotas,
      thresholds: policy.thresholds,
      commands: policy.commands,
      cwd: policy.cwd,
    });
    assert.equal(decision.targetIndex, 0, `${ap.name} should pick index 0`);
    assert.equal(decision.changed, false);
  }
});

test("when claude_fable=100% and codex=2%, Claude Peak roles fail over to rank-1 peer gpt-6.3-astra without downgrading to opus-5-5", () => {
  const quotas = {
    ...makeHealthyQuotas(),
    claude_all: { ok: true, bucket: "claude_all", worstUsedPct: 78.7 },
    claude_fable: { ok: true, bucket: "claude_fable", worstUsedPct: 100 },
  };

  for (const name of ["CTO", "Lead Gameplay Engineer"]) {
    const ap = policy.agents.find((a) => a.name === name);
    const d = selectProfileForAgent({
      agentPolicy: ap,
      currentAgent: fakeAgentFromPolicy(ap, 0),
      quotas,
      thresholds: policy.thresholds,
      commands: policy.commands,
      cwd: policy.cwd,
    });
    assert.equal(d.targetProfile.qualityRank, 1, `${name} must stay in rank 1`);
    assert.equal(d.targetProfile.adapterType, "codex_local");
    assert.equal(d.targetProfile.model, "gpt-6.3-astra");
    assert.equal(d.adapterChanged, true);
  }
});

test("soft pressure on softShiftToPeer shifts ONLY to healthy same-rank peer, NEVER downgrades when no same-rank peer is healthier", () => {
  const qa = policy.agents.find((a) => a.name === "QA Engineer");

  // Case 1: codex=85% (soft), claude_fable=100% (hard), gemini=22% (healthy) -> shifts to rank-1 gemini-4-neon-xhigh
  const shiftQuotas = {
    gemini: { ok: true, bucket: "gemini", worstUsedPct: 22 },
    codex: { ok: true, bucket: "codex", worstUsedPct: 85 },
    claude_all: { ok: true, bucket: "claude_all", worstUsedPct: 78.7 },
    claude_fable: { ok: true, bucket: "claude_fable", worstUsedPct: 100 },
  };
  const shifted = selectProfileForAgent({
    agentPolicy: qa,
    currentAgent: fakeAgentFromPolicy(qa, 0),
    quotas: shiftQuotas,
    thresholds: policy.thresholds,
    commands: policy.commands,
    cwd: policy.cwd,
  });
  assert.equal(shifted.targetProfile.qualityRank, 1);
  assert.equal(shifted.targetProfile.adapterType, "agy_local");
  assert.equal(shifted.targetProfile.model, "gemini-4-neon-xhigh");

  // Case 2: codex=85% (soft), claude_fable=100% (hard), gemini=95% (hard) -> NO rank-1 peer is under softPct,
  // so QA STAYS on rank-1 gpt-6.3-astra rather than prematurely downgrading to rank-2 gpt-6.2-sol!
  const holdRankQuotas = {
    gemini: { ok: true, bucket: "gemini", worstUsedPct: 95 },
    codex: { ok: true, bucket: "codex", worstUsedPct: 85 },
    claude_all: { ok: true, bucket: "claude_all", worstUsedPct: 78.7 },
    claude_fable: { ok: true, bucket: "claude_fable", worstUsedPct: 100 },
  };
  const held = selectProfileForAgent({
    agentPolicy: qa,
    currentAgent: fakeAgentFromPolicy(qa, 0),
    quotas: holdRankQuotas,
    thresholds: policy.thresholds,
    commands: policy.commands,
    cwd: policy.cwd,
  });
  assert.equal(held.targetProfile.qualityRank, 1);
  assert.equal(held.targetProfile.model, "gpt-6.3-astra");
  assert.equal(held.changed, false);
});

test("downgrades to rank 2 ONLY when EVERY rank-1 peer across all subscriptions is hard-blocked", () => {
  const cto = policy.agents.find((a) => a.name === "CTO");
  const allRank1Hard = {
    gemini: { ok: true, bucket: "gemini", worstUsedPct: 95 },
    codex: { ok: true, bucket: "codex", worstUsedPct: 95 },
    claude_fable: { ok: true, bucket: "claude_fable", worstUsedPct: 100 },
    claude_all: { ok: true, bucket: "claude_all", worstUsedPct: 78 },
  };
  const d = selectProfileForAgent({
    agentPolicy: cto,
    currentAgent: fakeAgentFromPolicy(cto, 0),
    quotas: allRank1Hard,
    thresholds: policy.thresholds,
    commands: policy.commands,
    cwd: policy.cwd,
  });
  assert.equal(d.targetProfile.qualityRank, 2);
  assert.equal(d.targetProfile.adapterType, "claude_local");
  assert.equal(d.targetProfile.model, "claude-opus-5-5");
});

test("reactive quota failures trigger peer failover without quality downgrade", () => {
  const quotas = makeHealthyQuotas();
  const apCeo = policy.agents.find((a) => a.name === "CEO");
  const runs = [
    {
      agentId: apCeo.id,
      status: "failed",
      errorCode: "agy_quota_exhausted",
      error: "RESOURCE_EXHAUSTED 429",
      finishedAt: new Date(Date.now() - 60_000).toISOString(),
    },
  ];
  const agentsById = new Map([[apCeo.id, fakeAgentFromPolicy(apCeo, 0)]]);
  const reactive = detectReactiveQuotaFailures(runs, agentsById, Date.now(), 20 * 60_000);
  assert.equal(reactive.has("gemini"), true);

  const dCeo = selectProfileForAgent({
    agentPolicy: apCeo,
    currentAgent: fakeAgentFromPolicy(apCeo, 0),
    quotas,
    thresholds: policy.thresholds,
    reactiveBuckets: reactive,
    commands: policy.commands,
    cwd: policy.cwd,
  });
  assert.equal(dCeo.targetProfile.qualityRank, 1);
  assert.equal(dCeo.targetProfile.adapterType, "codex_local");
  assert.equal(dCeo.targetProfile.model, "gpt-6.3-astra");
  assert.equal(dCeo.adapterChanged, true);
});

test("hysteresis holds current profile between 71% and 92% and restores Peak Quality at <=70%", () => {
  const apCto = policy.agents.find((a) => a.name === "CTO");
  const onPeerAstra = fakeAgentFromPolicy(apCto, 1); // codex gpt-6.3-astra

  // At claude_fable=75% (> restorePct 70): hold codex gpt-6.3-astra instead of flapping back
  const midQuotas = {
    ...makeHealthyQuotas(),
    claude_all: { ok: true, bucket: "claude_all", worstUsedPct: 60 },
    claude_fable: { ok: true, bucket: "claude_fable", worstUsedPct: 75 },
  };
  const hold = selectProfileForAgent({
    agentPolicy: apCto,
    currentAgent: onPeerAstra,
    quotas: midQuotas,
    thresholds: policy.thresholds,
    commands: policy.commands,
    cwd: policy.cwd,
  });
  assert.equal(hold.targetProfile.adapterType, "codex_local");
  assert.equal(hold.changed, false);

  // At claude_fable=70% (<= restorePct 70): restore Peak claude-fable-5-2
  const recoveredQuotas = {
    ...makeHealthyQuotas(),
    claude_all: { ok: true, bucket: "claude_all", worstUsedPct: 60 },
    claude_fable: { ok: true, bucket: "claude_fable", worstUsedPct: 70 },
  };
  const restore = selectProfileForAgent({
    agentPolicy: apCto,
    currentAgent: onPeerAstra,
    quotas: recoveredQuotas,
    thresholds: policy.thresholds,
    commands: policy.commands,
    cwd: policy.cwd,
  });
  assert.equal(restore.targetProfile.adapterType, "claude_local");
  assert.equal(restore.targetProfile.model, "claude-fable-5-2");
  assert.equal(restore.changed, true);
});

test("running agents are deferred rather than patched mid-run", () => {
  const apCto = policy.agents.find((a) => a.name === "CTO");
  const quotas = {
    ...makeHealthyQuotas(),
    claude_fable: { ok: true, bucket: "claude_fable", worstUsedPct: 100 },
  };
  const d = selectProfileForAgent({
    agentPolicy: apCto,
    currentAgent: fakeAgentFromPolicy(apCto, 0, "running"),
    quotas,
    thresholds: policy.thresholds,
    commands: policy.commands,
    cwd: policy.cwd,
  });
  assert.equal(d.changed, true);
  assert.equal(d.deferred, true);
});

test("buildCleanAdapterConfig strips legacy keys and '***REDACTED***' while enforcing CLI mode", () => {
  const apCto = policy.agents.find((a) => a.name === "CTO");
  const dirtyConfig = {
    cwd: undefined,
    command: "/mock/bin/claude",
    effort: "high",
    dangerouslySkipPermissions: true,
    fallbackToGeminiApiKey: "***REDACTED***",
    env: { GEMINI_API_KEY: { type: "secret_ref" } },
    timeoutSec: 7200,
    paperclipSkillSync: { desiredSkills: ["x"] },
  };

  const codexCfg = buildCleanAdapterConfig({
    currentConfig: dirtyConfig,
    profile: apCto.profiles[1], // codex gpt-6.3-astra
    commands: policy.commands,
    cwd: policy.cwd,
  });
  assert.equal(codexCfg.cwd, policy.cwd);
  assert.equal(codexCfg.command, policy.commands.codex);
  assert.equal(codexCfg.engine, "cli");
  assert.equal(codexCfg.model, "gpt-6.3-astra");
  assert.equal(codexCfg.modelReasoningEffort, "high");
  assert.equal(codexCfg.dangerouslyBypassApprovalsAndSandbox, true);
  assert.equal(codexCfg.effort, undefined);
  assert.equal(codexCfg.dangerouslySkipPermissions, undefined);
  assert.equal(codexCfg.fallbackToGeminiApiKey, undefined);
  // Old env (the Gemini secret ref) is dropped; codex gets only the Windows shell vars (none off Windows).
  assert.deepEqual(codexCfg.env, windowsShellEnv());
  assert.equal(codexCfg.env.GEMINI_API_KEY, undefined);
  assert.equal(codexCfg.timeoutSec, 7200);

  const apCeo = policy.agents.find((a) => a.name === "CEO");
  const agyCfg = buildCleanAdapterConfig({
    currentConfig: dirtyConfig,
    profile: apCeo.profiles[0],
    commands: policy.commands,
    cwd: policy.cwd,
  });
  assert.equal(agyCfg.fallbackToGeminiApiKey, "");
  assert.equal(agyCfg.modelProvider, "");
  assert.equal(agyCfg.command, undefined);
  assert.equal(agyCfg.swarmMode, "on_demand");
  assert.equal(agyCfg.swarmWorkerModel, "gemini-4-hydrogen-low");
  assert.deepEqual(agyCfg.env, {});
});
