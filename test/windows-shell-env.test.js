import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCleanAdapterConfig, needsConfigHygiene, windowsShellEnv } from "../src/planner.js";

const commands = { codex: "codex.exe", claude: "claude.exe", agy: "agy.exe" };
const cwd = "C:\\work";
const codexProfile = { adapterType: "codex_local", model: "gpt-6.3-astra", modelReasoningEffort: "high" };

test("windowsShellEnv is empty off Windows", () => {
  assert.deepEqual(windowsShellEnv({ SystemRoot: "C:\\WINDOWS" }, "linux", "/home/x"), {});
});

test("windowsShellEnv copies system vars case-insensitively and leaves PSModulePath out", () => {
  const env = windowsShellEnv({ SYSTEMROOT: "D:\\Win", USERPROFILE: "D:\\Users\\u", PSModulePath: "x", Path: "p" }, "win32", "D:\\Users\\u");
  assert.equal(env.SystemRoot, "D:\\Win");
  assert.equal(env.windir, "D:\\Win");
  assert.equal(env.SystemDrive, "D:");
  assert.equal(env.ComSpec, "D:\\Win\\system32\\cmd.exe");
  assert.equal(env.APPDATA, "D:\\Users\\u\\AppData\\Roaming");
  assert.equal(env.LOCALAPPDATA, "D:\\Users\\u\\AppData\\Local");
  assert.equal("PSModulePath" in env, false);
  assert.equal("Path" in env, false);
});

test("windowsShellEnv falls back when the process env is thin", () => {
  const env = windowsShellEnv({}, "win32", "C:\\Users\\u");
  assert.equal(env.SystemRoot, "C:\\WINDOWS");
  assert.equal(env.USERPROFILE, "C:\\Users\\u");
  assert.equal(env.ProgramFiles, "C:\\Program Files");
});

test("codex_local config carries the Windows env; other adapters keep an empty env", () => {
  const cfg = buildCleanAdapterConfig({ currentConfig: {}, profile: codexProfile, commands, cwd });
  assert.deepEqual(cfg.env, windowsShellEnv());
  const claude = buildCleanAdapterConfig({ currentConfig: {}, profile: { adapterType: "claude_local", model: "claude-opus-5-5" }, commands, cwd });
  assert.deepEqual(claude.env, {});
});

test("a codex agent without the Windows env needs config hygiene (only on Windows)", () => {
  const cfg = buildCleanAdapterConfig({ currentConfig: {}, profile: codexProfile, commands, cwd });
  const fresh = { adapterType: "codex_local", adapterConfig: cfg };
  assert.equal(needsConfigHygiene(fresh, codexProfile, commands, cwd), false);
  const old = { adapterType: "codex_local", adapterConfig: { ...cfg, env: {} } };
  assert.equal(needsConfigHygiene(old, codexProfile, commands, cwd), process.platform === "win32");
  // Values stored as {type:"plain"} bindings count as present.
  const bound = { adapterType: "codex_local", adapterConfig: { ...cfg, env: Object.fromEntries(Object.entries(cfg.env).map(([k, v]) => [k, { type: "plain", value: v }])) } };
  assert.equal(needsConfigHygiene(bound, codexProfile, commands, cwd), false);
});

test("redacted env values from Paperclip's API count as set (no re-apply loop)", () => {
  const cfg = buildCleanAdapterConfig({ currentConfig: {}, profile: codexProfile, commands, cwd });
  const redacted = { adapterType: "codex_local", adapterConfig: { ...cfg, env: Object.fromEntries(Object.keys(cfg.env).map((k) => [k, { type: "plain", value: "***REDACTED***" }])) } };
  assert.equal(needsConfigHygiene(redacted, codexProfile, commands, cwd), false);
  if (process.platform === "win32") {
    const missingOne = { ...redacted, adapterConfig: { ...redacted.adapterConfig, env: { ...redacted.adapterConfig.env } } };
    delete missingOne.adapterConfig.env.SystemRoot;
    assert.equal(needsConfigHygiene(missingOne, codexProfile, commands, cwd), true);
  }
});
