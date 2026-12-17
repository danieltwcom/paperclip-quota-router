import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { catalogWorkStatus, runCatalogAction, startCatalogWork, withRouterLock } from "../src/router.js";
import { runCatalogCycle } from "../src/catalog-cycle.js";

// A Paperclip stand-in: no agents, no runs.
async function fakePaperclip() {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end("[]");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

function policyFor(baseUrl, catalog = {}) {
  return {
    paperclipBaseUrl: baseUrl,
    companyId: "company-1",
    cwd: "/work",
    commands: { agy: "agy", claude: "claude", codex: "codex" },
    thresholds: { softPct: 80, hardPct: 93, restorePct: 70, reactiveCooldownMin: 20 },
    catalog: { mode: "manual", advisor: { provider: "codex", model: "gpt-6.3-astra", trigger: "manual" }, ...catalog },
    models: [
      { id: "gpt-6.3-astra", provider: "codex", rank: 1, status: "active" },
      { id: "claude-opus-5-5", provider: "claude", rank: 1, status: "active" },
    ],
    roleGroups: { main: { ranks: { 1: ["codex", "claude"] } } },
    agents: [{ id: "00000000-0000-0000-0000-0000000000a1", name: "CEO", roleGroup: "main" }],
  };
}

function sandbox(policy, state = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-speed-"));
  const paths = { policyPath: path.join(dir, "policy.json"), statePath: path.join(dir, "state.json"), logPath: path.join(dir, "router.log") };
  fs.writeFileSync(paths.policyPath, JSON.stringify(policy, null, 2));
  fs.writeFileSync(paths.statePath, JSON.stringify(state));
  return { paths, readState: () => JSON.parse(fs.readFileSync(paths.statePath, "utf8")) };
}

/** An AI advisor that answers only when released. */
function gatedAdvisor(answer = { ok: true, changes: [], summary: "Nothing to change", tokens: 1200 }) {
  let release;
  const gate = new Promise((r) => (release = r));
  let calls = 0;
  return {
    advisor: async () => {
      calls += 1;
      await gate;
      return answer;
    },
    release: () => release(),
    calls: () => calls,
  };
}

const within = (ms, p) =>
  Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms))]);

test("settings page reads never wait for the router lock", async () => {
  const pc = await fakePaperclip();
  const sb = sandbox(policyFor(pc.url));
  let unlock;
  const held = withRouterLock(() => new Promise((r) => (unlock = r)));
  try {
    const { result: read } = await within(1000, runCatalogAction("config-read", {}, sb.paths));
    assert.ok(read.version);
    const { result: preview } = await within(1000, runCatalogAction("config-preview", { view: read.view, baseVersion: read.version }, sb.paths));
    assert.deepEqual(preview.errors, []);
    const { result: estimate } = await within(1000, runCatalogAction("estimate", {}, sb.paths));
    assert.ok(estimate.estimatedTokens > 0);
  } finally {
    unlock();
    await held;
    await pc.close();
  }
});

test("a router check leaves scans and AI analysis out of its locked part", async () => {
  const calls = [];
  const deps = {
    discover: async () => (calls.push("discover"), { available: {}, errors: [] }),
    advisor: async () => (calls.push("advisor"), { ok: true, changes: [], summary: "" }),
    smoke: async () => ({ ok: true }),
    save: async () => {},
    log: async () => {},
  };
  const policy = policyFor("http://x", { advisor: { provider: "codex", model: "gpt-6.3-astra", trigger: "schedule", everyHours: 1 } });
  const out = await runCatalogCycle({ policy, policyPath: "x", catalog: {}, agents: [], agentsById: new Map(), runs: [], quotas: {}, deps, skipSlow: true });
  assert.deepEqual(calls, []);
  assert.equal(out.policy, policy);
});

test("a long AI analysis runs in the background: saving settings goes through meanwhile, and both are kept", async () => {
  const pc = await fakePaperclip();
  const sb = sandbox(policyFor(pc.url));
  const ai = gatedAdvisor();
  const opts = { ...sb.paths, catalogOverrides: { advisor: ai.advisor, smoke: async () => ({ ok: true }) } };
  try {
    // The dashboard button returns quickly with "running" instead of waiting minutes.
    const { result: started } = await within(2000, runCatalogAction("analyze", {}, { ...opts, waitMs: 50 }));
    assert.equal(started.running, true);
    assert.equal(catalogWorkStatus()?.kind, "analyze");

    // A second press does not start another run.
    const { result: again } = await runCatalogAction("analyze", {}, { ...opts, waitMs: 50 });
    assert.equal(again.alreadyRunning, true);
    assert.equal(ai.calls(), 1);

    // Saving from the settings page is not stuck behind the analysis.
    const { result: read } = await runCatalogAction("config-read", {}, opts);
    read.view.agents[0].pin = "claude-opus-5-5";
    const { result: applied } = await within(2000, runCatalogAction("config-apply", { view: read.view, baseVersion: read.version }, opts));
    assert.equal(applied.saved, true);

    ai.release();
    const work = startCatalogWork(opts); // the job already running
    const out = await within(2000, work);
    assert.equal(out.analysis.run.outcome, "no_changes");
    assert.equal(catalogWorkStatus(), null);

    // The analysis result was added to what the settings save wrote, not over it.
    const state = sb.readState();
    assert.equal(state.catalog.advisorRuns.at(-1).summary, "Nothing to change");
    assert.equal(state.catalog.audit.at(-1).configEdit, true);
  } finally {
    ai.release();
    await pc.close();
  }
});

test("a quick scan returns its result directly; onBackgroundDone fires when it finishes", async () => {
  const pc = await fakePaperclip();
  const sb = sandbox(policyFor(pc.url), { catalog: { sourcesVersion: 2, seen: { codex: ["gpt-6.3-astra"] }, scannedAt: new Date().toISOString() } });
  let done = null;
  const opts = {
    ...sb.paths,
    onBackgroundDone: (out) => (done = out),
    catalogOverrides: {
      discover: async () => ({ available: { codex: ["gpt-6.3-astra", "gpt-6.4-astra"] }, errors: [], providerOnly: [] }),
    },
  };
  try {
    const { result } = await runCatalogAction("scan", {}, opts);
    assert.deepEqual(result.newModels.map((m) => m.id), ["gpt-6.4-astra"]);
    assert.ok(done?.scan);
    assert.equal(catalogWorkStatus(), null);
  } finally {
    await pc.close();
  }
});

test("analysis is refused while a change is rolling out", async () => {
  const pc = await fakePaperclip();
  const sb = sandbox(policyFor(pc.url), { catalog: { rollout: { id: "r1", summary: "x", phase: "canary" } } });
  try {
    await assert.rejects(runCatalogAction("analyze", {}, sb.paths), /still rolling out/);
    assert.equal(catalogWorkStatus(), null);
  } finally {
    await pc.close();
  }
});
