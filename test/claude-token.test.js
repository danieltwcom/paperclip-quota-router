import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveClaudeQuotas, signInExpiryWarning } from "../src/claude-gate.js";
import { probeClaudeQuota, renewClaudeToken } from "../src/probes.js";

const T0 = Date.parse("2026-12-15T04:00:00.000Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

const USAGE_BODY = {
  five_hour: { utilization: 12, resets_at: "2026-12-15T08:00:00Z" },
  seven_day: { utilization: 40, resets_at: "2026-12-20T00:00:00Z" },
};

function tempCreds({ token = "old-token", expiresAt = T0 + 60 * MIN, refreshTokenExpiresAt = T0 + 20 * DAY } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-creds-"));
  const file = path.join(dir, ".credentials.json");
  const write = (fields) =>
    fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt, refreshTokenExpiresAt, ...fields } }));
  write({});
  return { file, write, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function response(status, body = null) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    body: { cancel: async () => {} },
    json: async () => body,
  };
}

/** fetch stub that only accepts `validToken`. */
function fetchAccepting(validToken) {
  const calls = [];
  const impl = async (_url, init) => {
    const token = init.headers.Authorization.replace("Bearer ", "");
    calls.push(token);
    return token === validToken ? response(200, USAGE_BODY) : response(401);
  };
  impl.calls = calls;
  return impl;
}

test("a valid, unexpired token is used without running `claude auth status`", async () => {
  const creds = tempCreds();
  let renewals = 0;
  try {
    const r = await probeClaudeQuota({
      credPath: creds.file,
      fetchImpl: fetchAccepting("old-token"),
      claudeCommand: "claude",
      renew: async () => { renewals += 1; return { ok: true }; },
      nowMs: T0,
    });
    assert.equal(renewals, 0);
    assert.equal(r.claude_all.ok, true);
    assert.equal(r.tokenRenewed, false);
    assert.equal(r.refreshTokenExpiresAt, new Date(T0 + 20 * DAY).toISOString());
  } finally {
    creds.cleanup();
  }
});

test("an expired token is renewed through Claude Code before the usage call", async () => {
  const creds = tempCreds({ expiresAt: T0 - MIN });
  const fetchImpl = fetchAccepting("new-token");
  try {
    const r = await probeClaudeQuota({
      credPath: creds.file,
      fetchImpl,
      claudeCommand: "claude",
      renew: async () => { creds.write({ accessToken: "new-token", expiresAt: T0 + 8 * 60 * MIN }); return { ok: true }; },
      nowMs: T0,
    });
    assert.deepEqual(fetchImpl.calls, ["new-token"], "only the renewed token is sent");
    assert.equal(r.claude_all.ok, true);
    assert.equal(r.tokenRenewed, true);
  } finally {
    creds.cleanup();
  }
});

test("a 401 with an apparently valid token triggers one renewal and one retry", async () => {
  const creds = tempCreds();
  const fetchImpl = fetchAccepting("new-token");
  let renewals = 0;
  try {
    const r = await probeClaudeQuota({
      credPath: creds.file,
      fetchImpl,
      claudeCommand: "claude",
      renew: async () => { renewals += 1; creds.write({ accessToken: "new-token" }); return { ok: true }; },
      nowMs: T0,
    });
    assert.equal(renewals, 1);
    assert.deepEqual(fetchImpl.calls, ["old-token", "new-token"]);
    assert.equal(r.claude_all.ok, true);
  } finally {
    creds.cleanup();
  }
});

test("a persistent 401 does not loop and reports the renewal failure", async () => {
  const creds = tempCreds();
  const fetchImpl = fetchAccepting("never");
  let renewals = 0;
  try {
    const r = await probeClaudeQuota({
      credPath: creds.file,
      fetchImpl,
      claudeCommand: "claude",
      renew: async () => { renewals += 1; return { ok: false, error: "spawn claude ENOENT" }; },
      nowMs: T0,
    });
    assert.equal(renewals, 1);
    assert.equal(fetchImpl.calls.length, 1, "no retry when renewal failed");
    assert.equal(r.httpStatus, 401);
    assert.equal(r.claude_all.ok, false);
    assert.match(r.claude_all.error, /HTTP 401 \(token renewal failed: spawn claude ENOENT\)/);
  } finally {
    creds.cleanup();
  }
});

test("without a Claude CLI path the probe behaves as before (no renewal attempt)", async () => {
  const creds = tempCreds({ expiresAt: T0 - MIN });
  let renewals = 0;
  try {
    const r = await probeClaudeQuota({
      credPath: creds.file,
      fetchImpl: fetchAccepting("new-token"),
      claudeCommand: null,
      renew: async () => { renewals += 1; return { ok: true }; },
      nowMs: T0,
    });
    assert.equal(renewals, 0);
    assert.equal(r.httpStatus, 401);
  } finally {
    creds.cleanup();
  }
});

test("renewClaudeToken: auth status is enough when it refreshes the token", async () => {
  const creds = tempCreds({ expiresAt: T0 - MIN });
  const seen = [];
  const ok = await renewClaudeToken(
    "C:/x/claude.exe",
    async (cmd, args) => {
      seen.push([cmd, ...args]);
      creds.write({ accessToken: "new", expiresAt: T0 + 8 * 60 * MIN });
      return { stdout: "{}" };
    },
    { credPath: creds.file, nowMs: () => T0 },
  );
  assert.deepEqual(ok, { ok: true, method: "auth status" });
  assert.deepEqual(seen, [["C:/x/claude.exe", "auth", "status"]]);
  creds.cleanup();
});

test("renewClaudeToken: falls back to one tiny prompt when auth status leaves the token expired", async () => {
  const creds = tempCreds({ expiresAt: T0 - MIN });
  const seen = [];
  const ok = await renewClaudeToken(
    "claude",
    async (cmd, args) => {
      seen.push(args.slice(0, 2).join(" "));
      if (args[0] === "-p") creds.write({ accessToken: "new", expiresAt: T0 + 8 * 60 * MIN });
      return { stdout: "ok" };
    },
    { credPath: creds.file, nowMs: () => T0 },
  );
  assert.deepEqual(ok, { ok: true, method: "prompt" });
  assert.deepEqual(seen, ["auth status", "-p Reply with the single word ok"]);

  // Neither refreshes it: report failure instead of claiming a renewal.
  const stuck = tempCreds({ expiresAt: T0 - MIN });
  const bad = await renewClaudeToken("claude", async () => ({ stdout: "" }), { credPath: stuck.file, nowMs: () => T0 });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /claude auth login/);
  const err = await renewClaudeToken("claude", async () => { throw new Error("timed out"); }, { credPath: stuck.file, nowMs: () => T0 });
  assert.deepEqual(err, { ok: false, error: "timed out" });
  assert.equal((await renewClaudeToken(null)).ok, false);
  creds.cleanup();
  stuck.cleanup();
});

test("the gate records token renewals and the sign-in expiry", async () => {
  const r = await resolveClaudeQuotas({
    state: null,
    nowMs: T0,
    probe: async () => ({
      tokenRenewed: true,
      renewError: null,
      refreshTokenExpiresAt: "2027-01-04T18:19:19.373Z",
      claude_all: { ok: true, bucket: "claude_all", worstUsedPct: 40 },
      claude_fable: { ok: true, bucket: "claude_fable", worstUsedPct: 40 },
    }),
  });
  assert.equal(r.state.tokenRenewedAt, new Date(T0).toISOString());
  assert.equal(r.state.tokenRenewedAt, r.state.lastAttemptAt);
  assert.equal(r.state.refreshTokenExpiresAt, "2027-01-04T18:19:19.373Z");
});

test("sign-in expiry warning: only within 7 days, at most once a day", () => {
  const expires = new Date(T0 + 5 * DAY).toISOString();
  assert.equal(signInExpiryWarning({ refreshTokenExpiresAt: new Date(T0 + 20 * DAY).toISOString() }, T0), null);
  assert.match(signInExpiryWarning({ refreshTokenExpiresAt: expires }, T0), /in 5 days.*claude auth login/);
  assert.equal(
    signInExpiryWarning({ refreshTokenExpiresAt: expires, signInWarnedAt: new Date(T0 - 2 * 60 * MIN).toISOString() }, T0),
    null,
    "already warned in the last 24 h",
  );
  assert.match(
    signInExpiryWarning({ refreshTokenExpiresAt: new Date(T0 - MIN).toISOString() }, T0),
    /SIGN-IN EXPIRED/,
  );
  assert.equal(signInExpiryWarning(null, T0), null);
});
