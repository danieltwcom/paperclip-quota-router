import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { acquireRouterLock, describeHolder, releaseRouterLock } from "../src/instance-lock.js";
import { collectQuotaSnapshotWithState, detectReactiveAuthFailures, detectReactiveQuotaFailures, isAuthFailure } from "../src/probes.js";
import { isModelChange, saveState } from "../src/router.js";
import { codeChangedSince } from "../plugin/worker.js";

const NOW = Date.parse("2026-12-15T10:00:00Z");
const agentsById = new Map([
  ["cto", { id: "cto", name: "CTO", adapterType: "codex_local", adapterConfig: { model: "gpt-6.3-astra" } }],
  ["qa", { id: "qa", name: "QA", adapterType: "codex_local", adapterConfig: { model: "gpt-6.3-astra" } }],
  ["writer", { id: "writer", name: "Writer", adapterType: "claude_local", adapterConfig: { model: "claude-opus-5-5" } }],
]);
const failed = (agentId, minsAgo, errorCode, error = "") => ({
  agentId,
  status: "failed",
  errorCode,
  error,
  finishedAt: new Date(NOW - minsAgo * 60_000).toISOString(),
});

test("login failures are recognised (codes and the Windows auth.json EPERM message)", () => {
  assert.equal(isAuthFailure(failed("cto", 1, "refresh_token_invalidated")), true);
  assert.equal(isAuthFailure(failed("cto", 1, "adapter_failed", "EPERM: operation not permitted, symlink 'C:\\Users\\user\\.codex\\auth.json' -> 'x'")), true);
  assert.equal(isAuthFailure(failed("cto", 1, "claude_auth_required")), true);
  assert.equal(isAuthFailure(failed("cto", 1, "adapter_failed", "Godot crashed")), false);
  assert.equal(isAuthFailure(failed("cto", 1, "provider_quota", "usage limit reached")), false);
});

test("two login failures within the window flag the provider; one does not", () => {
  const one = detectReactiveAuthFailures([failed("cto", 2, "refresh_token_invalidated")], agentsById, NOW);
  assert.equal(one.size, 0);
  const two = detectReactiveAuthFailures(
    [failed("cto", 2, "refresh_token_invalidated"), failed("qa", 5, "adapter_failed", "EPERM symlink .codex\\auth.json")],
    agentsById,
    NOW,
  );
  assert.equal(two.get("codex").kind, "auth");
  assert.equal(two.get("codex").count, 2);
  const old = detectReactiveAuthFailures([failed("cto", 30, "refresh_token_invalidated"), failed("qa", 31, "refresh_token_invalidated")], agentsById, NOW);
  assert.equal(old.size, 0, "outside the 20-minute window");
});

test("a Claude login failure blocks both Claude buckets; auth errors are not counted as quota", () => {
  const runs = [failed("writer", 1, "claude_auth_required"), failed("writer", 3, "claude_auth_required")];
  const auth = detectReactiveAuthFailures(runs, agentsById, NOW);
  assert.ok(auth.has("claude_all") && auth.has("claude_fable"));
  assert.equal(detectReactiveQuotaFailures(runs, agentsById, NOW).size, 0);
});

test("login failures mark the bucket exhausted in the quota snapshot so agents fail over", async () => {
  const { quotas } = await collectQuotaSnapshotWithState({
    commands: {},
    runs: [failed("cto", 2, "refresh_token_invalidated"), failed("qa", 4, "refresh_token_invalidated")],
    agentsById,
    probes: {
      gemini: async () => ({ ok: true, bucket: "gemini", worstUsedPct: 10 }),
      codex: async () => ({ ok: true, bucket: "codex", worstUsedPct: 2 }),
      claude: async () => ({ claude_all: { ok: true, worstUsedPct: 5 }, claude_fable: { ok: true, worstUsedPct: 5 } }),
    },
    nowMs: NOW,
  });
  assert.equal(quotas.codex.reactiveExhausted, true);
  assert.equal(quotas.codex.worstUsedPct, 100);
  assert.equal(quotas.codex.reactiveInfo.kind, "auth");
  assert.equal(quotas.gemini.reactiveExhausted, undefined);
});

test("only a different adapter or model counts as a switch", () => {
  const agent = { adapterType: "agy_local", adapterConfig: { model: "gemini-4-neon-xhigh", cwd: null } };
  assert.equal(isModelChange(agent, { adapterType: "agy_local", model: "gemini-4-neon-xhigh" }), false);
  assert.equal(isModelChange(agent, { adapterType: "agy_local", model: "gemini-4-neon-high" }), true);
  assert.equal(isModelChange(agent, { adapterType: "codex_local", model: "gemini-4-neon-xhigh" }), true);
});

test("state is written atomically and leaves no temp file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-state-"));
  const file = path.join(dir, "state.json");
  await saveState({ a: 1 }, file);
  await saveState({ a: 2 }, file);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { a: 2 });
  assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
});

test("single-router lock: held by a live process blocks others; stale locks are taken over", async () => {
  const lockPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "qr-lock-")), "router.lock");
  const alive = new Set([111]);
  const isAlive = (pid) => alive.has(pid);
  const daemon = await acquireRouterLock({ kind: "daemon", lockPath, pid: 111, isAlive });
  assert.equal(daemon.ok, true);
  const plugin = await acquireRouterLock({ kind: "plugin", lockPath, pid: 222, isAlive });
  assert.equal(plugin.ok, false);
  assert.match(describeHolder(plugin.holder), /CLI daemon \(pid 111/);
  assert.equal((await acquireRouterLock({ kind: "daemon", lockPath, pid: 111, isAlive })).ok, true, "re-acquire by the holder");
  alive.delete(111); // daemon died without releasing
  assert.equal((await acquireRouterLock({ kind: "plugin", lockPath, pid: 222, isAlive })).ok, true);
  await releaseRouterLock({ lockPath, pid: 999 }); // not the holder: no effect
  assert.ok(fs.existsSync(lockPath));
  await releaseRouterLock({ lockPath, pid: 222 });
  assert.equal(fs.existsSync(lockPath), false);
});

test("reload detection: code changed on disk after the worker loaded", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qr-code-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, "plugin"));
  for (const f of ["src/router.js", "plugin/worker.js", "plugin/manifest.js"]) fs.writeFileSync(path.join(root, f), "x");
  const loadedAt = Date.now() + 5_000; // files are older than "load time"
  assert.equal(codeChangedSince(loadedAt, root), false);
  assert.equal(codeChangedSince(Date.now() - 60_000, root), true);
});
