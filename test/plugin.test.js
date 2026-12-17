import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createTestHarness } from "@paperclipai/plugin-sdk/testing";

import manifest from "../plugin/manifest.js";
import { createQuotaRouterPlugin } from "../plugin/worker.js";
import { buildCleanAdapterConfig } from "../src/planner.js";
import { buildDashboardSnapshot } from "../src/router.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
const examplePolicy = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "config", "policy.example.json"), "utf8"),
);

function makeFakeAgentsMap(policy, profileIndices = {}, statuses = {}) {
  const map = new Map();
  for (const ap of policy.agents) {
    const idx = profileIndices[ap.id] ?? 0;
    const profile = ap.profiles[idx];
    map.set(ap.id, {
      id: ap.id,
      name: ap.name,
      status: statuses[ap.id] ?? "idle",
      adapterType: profile.adapterType,
      adapterConfig: buildCleanAdapterConfig({
        currentConfig: { timeoutSec: 3600 },
        profile,
        commands: policy.commands,
        cwd: policy.cwd,
      }),
    });
  }
  return map;
}

test("plugin manifest declares valid entrypoints, capabilities, job cron, and dashboardWidget slot", () => {
  assert.equal(manifest.id, "doubledlab.quota-router");
  assert.equal(manifest.apiVersion, 1);
  assert.match(manifest.version, /^\d+\.\d+\.\d+/);

  const workerPath = path.resolve(repoRoot, manifest.entrypoints.worker);
  const uiIndexPath = path.resolve(repoRoot, manifest.entrypoints.ui, "index.js");
  assert.equal(fs.existsSync(workerPath), true, "manifest worker entrypoint must exist");
  assert.equal(fs.existsSync(uiIndexPath), true, "manifest ui/index.js must exist");

  assert.equal(manifest.capabilities.includes("jobs.schedule"), true);
  assert.equal(manifest.capabilities.includes("events.subscribe"), true);
  assert.equal(manifest.capabilities.includes("ui.dashboardWidget.register"), true);

  assert.equal(manifest.jobs.length, 1);
  assert.equal(manifest.jobs[0].jobKey, "reconcile-quotas");
  assert.equal(manifest.jobs[0].schedule.trim().split(/\s+/).length, 5);

  assert.equal(manifest.ui.slots.length, 2);
  assert.equal(manifest.ui.slots[0].type, "dashboardWidget");
  assert.equal(manifest.ui.slots[0].exportName, "QuotaRouterDashboardWidget");
  assert.equal(manifest.capabilities.includes("ui.page.register"), true);
  const page = manifest.ui.slots.find((s) => s.type === "page");
  assert.equal(page.exportName, "QuotaRouterSettingsPage");
  assert.match(page.routePath, /^[a-z0-9][a-z0-9-]*$/);
});

test("buildDashboardSnapshot aggregates quotas, failovers, downgrades, deferred, and newest-first history", () => {
  const cto = examplePolicy.agents.find((a) => a.name === "CTO");
  const qa = examplePolicy.agents.find((a) => a.name === "QA Engineer");
  const agentsById = makeFakeAgentsMap(
    examplePolicy,
    {
      [cto.id]: 1, // Rank 1 peer failover (codex gpt-6.3-astra)
      [qa.id]: 3, // Rank 2 downgrade (gpt-6.2-sol)
    },
    {
      [qa.id]: "running",
    },
  );

  const savedState = {
    lastCheckedAt: "2026-12-14T18:00:00.000Z",
    agentProfiles: {
      [cto.id]: { deferred: false, reason: "peer failover within quality rank 1 -> gpt-6.3-astra" },
      [qa.id]: { deferred: true, reason: "all rank-1 peers blocked -> quality rank 2 downgrade" },
    },
    history: [
      { at: "2026-12-14T17:00:00.000Z", agentId: cto.id, name: "CTO", reason: "older" },
      { at: "2026-12-14T18:00:00.000Z", agentId: qa.id, name: "QA Engineer", reason: "newer" },
    ],
  };

  const quotas = {
    gemini: { ok: true, bucket: "gemini", fiveHourUsedPct: 1, weeklyUsedPct: 23, worstUsedPct: 23 },
    codex: { ok: true, bucket: "codex", planType: "pro", fiveHourUsedPct: 2, weeklyUsedPct: 0, worstUsedPct: 2 },
    claude_all: { ok: true, bucket: "claude_all", fiveHourUsedPct: null, weeklyUsedPct: 78.7, worstUsedPct: 78.7 },
    claude_fable: { ok: true, bucket: "claude_fable", fiveHourUsedPct: null, weeklyUsedPct: 100, worstUsedPct: 100 },
  };

  const snap = buildDashboardSnapshot({
    policy: examplePolicy,
    quotas,
    agentsById,
    savedState,
    policyPath: "/tmp/policy.json",
  });

  assert.equal(snap.ok, true);
  assert.equal(snap.quotas.length, 4);
  assert.equal(snap.quotas[1].planType, "pro");
  assert.equal(snap.summary.total, examplePolicy.agents.length);
  assert.equal(snap.summary.failover, 1);
  assert.equal(snap.summary.downgrade, 1);
  assert.equal(snap.summary.deferred, 1);
  assert.equal(snap.summary.running, 1);
  assert.equal(snap.summary.peak, examplePolicy.agents.length - 2);
  assert.equal(snap.history[0].reason, "newer");
  assert.equal(snap.history[1].reason, "older");
});

test("plugin worker handles setup, snapshot, dry-run, reconcile, config change, health, and shutdown", async () => {
  const agentsById = makeFakeAgentsMap(examplePolicy);
  const quotas = {
    gemini: { ok: true, bucket: "gemini", fiveHourUsedPct: 1, weeklyUsedPct: 20, worstUsedPct: 20 },
    codex: { ok: true, bucket: "codex", planType: "pro", fiveHourUsedPct: 2, weeklyUsedPct: 0, worstUsedPct: 2 },
    claude_all: { ok: true, bucket: "claude_all", fiveHourUsedPct: null, weeklyUsedPct: 40, worstUsedPct: 40 },
    claude_fable: { ok: true, bucket: "claude_fable", fiveHourUsedPct: null, weeklyUsedPct: 40, worstUsedPct: 40 },
  };
  const savedState = {
    lastCheckedAt: new Date().toISOString(),
    quotas,
    agentProfiles: {},
    history: [],
  };

  const plugin = createQuotaRouterPlugin({
    defaultPolicyPath: "/mock/policy.json",
    // Never touch the real single-router lock file from tests.
    acquireLock: async () => ({ ok: true }),
    releaseLock: async () => {},
    codeChanged: () => false,
    loadPolicy: async (p) => {
      if (p === "/missing/policy.json") {
        throw new Error('Policy file not found at "/missing/policy.json"');
      }
      return examplePolicy;
    },
    loadState: async () => savedState,
    fetchAgents: async () => [...agentsById.values()],
    inspectStatus: async ({ policyPath }) => {
      if (policyPath === "/missing/policy.json") {
        throw new Error('Policy file not found at "/missing/policy.json"');
      }
      return { policy: examplePolicy, quotas, agentsById, savedState };
    },
    runReconcileOnce: async ({ dryRun }) => ({
      policy: examplePolicy,
      quotas,
      decisions: examplePolicy.agents.map((ap) => ({
        agentId: ap.id,
        name: ap.name,
        changed: false,
        deferred: false,
        adapterChanged: false,
        targetProfile: ap.profiles[0],
        reason: "peak quality active",
      })),
      dryRun,
    }),
    appendLog: async () => {},
  });

  const harness = createTestHarness({ manifest });
  await plugin.definition.setup(harness.ctx);

  try {
    const snap = await harness.getData("snapshot", {});
    assert.equal(snap.ok, true);
    assert.equal(snap.agents.length, examplePolicy.agents.length);

    const dry = await harness.performAction("dry-run", {});
    assert.equal(dry.planned.total, examplePolicy.agents.length);
    assert.equal(dry.planned.wouldChange, 0);

    const reconciled = await harness.performAction("reconcile", {});
    assert.equal(reconciled.applied.trigger, "manual");
    assert.equal(reconciled.applied.error, null);

    const healthOk = await plugin.definition.onHealth();
    assert.equal(healthOk.status, "ok");

    // Missing policy returns structured error snapshot instead of throwing
    await plugin.definition.onConfigChanged({ policyPath: "/missing/policy.json" });
    const errSnap = await harness.getData("snapshot", { fresh: true });
    assert.equal(errSnap.ok, false);
    assert.match(errSnap.error, /Policy file not found/);

    const healthDegraded = await plugin.definition.onHealth();
    assert.equal(healthDegraded.status, "degraded");
  } finally {
    await plugin.definition.onShutdown();
  }
});

test("plugin UI bundle preserves unminified bare ESM imports and exports QuotaRouterDashboardWidget", () => {
  const uiSource = fs.readFileSync(path.join(repoRoot, "plugin", "ui", "index.js"), "utf8");
  assert.equal(uiSource.includes(' from "react"'), true);
  assert.equal(uiSource.includes(' from "@paperclipai/plugin-sdk/ui"'), true);
  assert.match(uiSource, /export\s+function\s+QuotaRouterDashboardWidget\s*\(/);
  assert.match(uiSource, /export\s+function\s+QuotaRouterSettingsPage\s*\(/);
  assert.match(uiSource, /linkProps\(href\)/);
  assert.match(uiSource, /const SETTINGS_ROUTE = "\/quota-router";/);
});

test("plugin worker serves the settings page: config data, preview and apply (apply schedules a reconcile)", async () => {
  const calls = [];
  const plugin = createQuotaRouterPlugin({
    defaultPolicyPath: "/mock/policy.json",
    acquireLock: async () => ({ ok: true }),
    releaseLock: async () => {},
    codeChanged: () => false,
    loadPolicy: async () => examplePolicy,
    loadState: async () => ({ quotas: {}, history: [] }),
    fetchAgents: async () => [],
    runReconcileOnce: async () => ({ policy: examplePolicy, quotas: {}, decisions: [] }),
    runCatalogAction: async (kind, params, opts) => {
      calls.push({ kind, params, policyPath: opts.policyPath });
      if (kind === "config-apply") return { result: { saved: true, summary: "x" } };
      return { result: { kind } };
    },
    appendLog: async () => {},
  });
  const harness = createTestHarness({ manifest });
  await plugin.definition.setup(harness.ctx);
  try {
    assert.deepEqual(await harness.getData("config", {}), { kind: "config-read" });
    assert.deepEqual(await harness.performAction("config", { kind: "preview", view: { a: 1 }, baseVersion: "v1" }), { kind: "config-preview" });
    assert.deepEqual(await harness.performAction("config", { kind: "apply", view: { a: 1 }, baseVersion: "v1", confirmWarnings: true }), { saved: true, summary: "x" });
    await assert.rejects(harness.performAction("config", { kind: "delete" }), /Unknown config action/);
    assert.deepEqual(calls.map((c) => c.kind), ["config-read", "config-preview", "config-apply"]);
    assert.deepEqual(calls[2].params, { view: { a: 1 }, baseVersion: "v1", confirmWarnings: true });
    assert.equal(calls[0].policyPath, "/mock/policy.json");
  } finally {
    await plugin.definition.onShutdown();
  }
});

test("plugin snapshot carries the company's URL prefix for the Configure link (looked up once)", async () => {
  let lookups = 0;
  const plugin = createQuotaRouterPlugin({
    defaultPolicyPath: "/mock/policy.json",
    acquireLock: async () => ({ ok: true }),
    releaseLock: async () => {},
    codeChanged: () => false,
    loadPolicy: async () => examplePolicy,
    loadState: async () => ({ lastCheckedAt: new Date().toISOString(), quotas: { codex: { ok: true, worstUsedPct: 1 } }, history: [] }),
    fetchAgents: async () => [],
    inspectStatus: async () => ({ policy: examplePolicy, quotas: {}, agentsById: new Map(), savedState: {} }),
    runReconcileOnce: async () => ({ policy: examplePolicy, quotas: {}, decisions: [] }),
    fetchCompany: async () => {
      lookups += 1;
      return { id: examplePolicy.companyId, issuePrefix: "dus" };
    },
    appendLog: async () => {},
  });
  const harness = createTestHarness({ manifest });
  await plugin.definition.setup(harness.ctx);
  try {
    const a = await harness.getData("snapshot", {});
    const b = await harness.getData("snapshot", {});
    assert.equal(a.companyPrefix, "DUS");
    assert.equal(b.companyPrefix, "DUS");
    assert.equal(lookups, 1);
  } finally {
    await plugin.definition.onShutdown();
  }
});

test("Refresh reuses a reading under a minute old instead of re-reading the providers", async () => {
  let probes = 0;
  let checkedAt = new Date().toISOString();
  const plugin = createQuotaRouterPlugin({
    defaultPolicyPath: "/mock/policy.json",
    acquireLock: async () => ({ ok: true }),
    releaseLock: async () => {},
    codeChanged: () => false,
    startupDelays: [60_000],
    loadPolicy: async () => examplePolicy,
    loadState: async () => ({ lastCheckedAt: checkedAt, quotas: { codex: { ok: true, worstUsedPct: 1 } }, history: [] }),
    fetchAgents: async () => [],
    inspectStatus: async () => {
      probes += 1;
      return { policy: examplePolicy, quotas: {}, agentsById: new Map(), savedState: { lastCheckedAt: checkedAt } };
    },
    runReconcileOnce: async () => ({ policy: examplePolicy, quotas: {}, decisions: [] }),
    fetchCompany: async () => null,
    catalogWorkStatus: () => ({ kind: "analyze", trigger: "manual", startedAt: checkedAt }),
    appendLog: async () => {},
  });
  const harness = createTestHarness({ manifest });
  await plugin.definition.setup(harness.ctx);
  try {
    const recent = await harness.performAction("refresh", {});
    assert.equal(probes, 0);
    assert.equal(recent.ok, true);
    assert.equal(recent.catalogWork.kind, "analyze");

    // Later: the last reading is five minutes old.
    checkedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    await plugin.definition.onConfigChanged({}); // forget the in-memory reading
    await harness.performAction("refresh", {});
    assert.equal(probes, 1);
  } finally {
    await plugin.definition.onShutdown();
  }
});

test("while a check is running, the widget shows the saved reading instead of probing again", async () => {
  let probes = 0;
  let finishCheck;
  const plugin = createQuotaRouterPlugin({
    defaultPolicyPath: "/mock/policy.json",
    acquireLock: async () => ({ ok: true }),
    releaseLock: async () => {},
    codeChanged: () => false,
    startupDelays: [60_000],
    loadPolicy: async () => examplePolicy,
    // Saved 10 minutes ago: normally too old to show without a fresh probe.
    loadState: async () => ({ lastCheckedAt: new Date(Date.now() - 600_000).toISOString(), quotas: { codex: { ok: true, worstUsedPct: 1 } }, history: [] }),
    fetchAgents: async () => [],
    inspectStatus: async () => {
      probes += 1;
      return { policy: examplePolicy, quotas: {}, agentsById: new Map(), savedState: {} };
    },
    runReconcileOnce: () => new Promise((r) => (finishCheck = () => r({ policy: examplePolicy, quotas: {}, decisions: [] }))),
    fetchCompany: async () => null,
    appendLog: async () => {},
  });
  const harness = createTestHarness({ manifest });
  await plugin.definition.setup(harness.ctx);
  try {
    const running = harness.performAction("reconcile", {});
    await new Promise((r) => setImmediate(r));
    const snap = await harness.getData("snapshot", {});
    assert.equal(snap.ok, true);
    assert.equal(snap.reconciling, true);
    assert.equal(probes, 0);
    finishCheck();
    await running;
  } finally {
    await plugin.definition.onShutdown();
  }
});
