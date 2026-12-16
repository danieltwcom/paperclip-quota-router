import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { advisorCommand, parseStructuredCliOutput, runAdvisor, updateSettings } from "../src/catalog-cycle.js";

const commands = { codex: "codex.exe", claude: "claude.exe", agy: "agy.exe" };
const settingsFor = (provider, model) => ({ advisor: { provider, model, timeoutSec: 240 } });
const ANSWER = { summary: "Add a model", changes: [] };

test("each provider gets a structured-output command", () => {
  const base = { prompt: "P", schemaPath: "s.json", outPath: "o.json", timeoutSec: 240 };
  const codex = advisorCommand({ ...base, provider: "codex", model: "gpt-6-luna", commands });
  assert.equal(codex.command, "codex.exe");
  assert.ok(codex.args.includes("--output-schema") && codex.input === "P");
  const claude = advisorCommand({ ...base, provider: "claude", model: "claude-sonnet-5-5", commands });
  assert.equal(claude.command, "claude.exe");
  assert.deepEqual(claude.args.slice(0, 5), ["-p", "--model", "claude-sonnet-5-5", "--output-format", "json"]);
  assert.ok(claude.args.includes("--json-schema") && claude.input === "P");
  const gem = advisorCommand({ ...base, provider: "gemini", model: "gemini-4-neon-high", commands });
  assert.deepEqual(gem.args.slice(0, 6), ["--print", "P", "--agent", "quota-router-advisor", "--model", "gemini-4-neon-high"]);
  assert.equal(gem.input, null);
  assert.throws(() => advisorCommand({ ...base, provider: "mistral", model: "x", commands }), /supports codex, claude, gemini/);
});

test("Claude Code and Antigravity JSON output are parsed, with token counts", () => {
  const claude = parseStructuredCliOutput(
    JSON.stringify({ type: "result", is_error: false, result: "{}", structured_output: ANSWER, usage: { input_tokens: 2, cache_creation_input_tokens: 900, output_tokens: 98 } }),
  );
  assert.deepEqual(claude, { data: ANSWER, tokens: 1000 });
  const agy = parseStructuredCliOutput(`Loading...\n${JSON.stringify({ status: "SUCCESS", response: JSON.stringify(ANSWER), usage: { total_tokens: 2345 } })}`);
  assert.deepEqual(agy, { data: ANSWER, tokens: 2345 });
  assert.throws(() => parseStructuredCliOutput(JSON.stringify({ is_error: true, result: "usage limit reached" })), /usage limit/);
});

test("runAdvisor runs the chosen provider and reads its answer", async () => {
  for (const [provider, model, stdout] of [
    ["claude", "claude-sonnet-5-5", JSON.stringify({ is_error: false, structured_output: ANSWER, usage: { input_tokens: 10, output_tokens: 5 } })],
    ["gemini", "gemini-4-neon-high", JSON.stringify({ status: "SUCCESS", structured_output: ANSWER, usage: { total_tokens: 42 } })],
  ]) {
    let seen = null;
    const res = await runAdvisor({
      prompt: "P",
      settings: settingsFor(provider, model),
      commands,
      run: async (cmd, args) => {
        seen = [cmd, args];
        return { code: 0, stdout, stderr: "" };
      },
    });
    assert.equal(res.ok, true, provider);
    assert.equal(res.summary, "Add a model");
    assert.ok(seen[1].includes(model));
    assert.ok(res.tokens > 0);
  }
  const failed = await runAdvisor({ prompt: "P", settings: settingsFor("claude", "x"), commands, run: async () => ({ code: 1, stdout: "", stderr: "boom" }) });
  assert.deepEqual([failed.ok, failed.error], [false, "claude exited 1: boom"]);
});

test("the AI model setting is validated against the models on this PC and saved", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-adv-"));
  const policyPath = path.join(dir, "policy.json");
  const policy = { models: [], roleGroups: {}, agents: [], catalog: { advisor: { model: "gpt-6-luna" } } };
  let saved = null;
  const save = async (p) => {
    saved = p;
  };
  const available = { claude: ["claude-sonnet-5-5"], codex: ["gpt-6-luna"] };
  await updateSettings({ policy, policyPath, patch: { advisorProvider: "claude", advisorModel: "claude-sonnet-5-5" }, save, available });
  assert.deepEqual(saved.catalog.advisor, { model: "claude-sonnet-5-5", provider: "claude" });
  await assert.rejects(updateSettings({ policy, policyPath, patch: { advisorProvider: "claude", advisorModel: "claude-nope" }, save, available }), /not in the claude models/);
  await assert.rejects(updateSettings({ policy, policyPath, patch: { advisorProvider: "openrouter", advisorModel: "x1" }, save, available }), /provider must be/);
});

test("Gemini gets a schema without empty enum values (its API rejects them)", async () => {
  const { advisorSchemaFor, ADVISOR_SCHEMA } = await import("../src/catalog-cycle.js");
  const hasEmptyEnum = (node) =>
    node && typeof node === "object" && ((Array.isArray(node.enum) && node.enum.includes("")) || Object.values(node).some(hasEmptyEnum));
  assert.equal(hasEmptyEnum(ADVISOR_SCHEMA), true);
  assert.equal(hasEmptyEnum(advisorSchemaFor("gemini")), false);
  assert.equal(advisorSchemaFor("claude"), ADVISOR_SCHEMA);
});

test("Gemini runs as a no-tools agent written into the run folder, so it cannot web-search", async () => {
  const { AGY_ADVISOR_AGENT } = await import("../src/catalog-cycle.js");
  let agentFile = null;
  const res = await runAdvisor({
    prompt: "P",
    settings: settingsFor("gemini", "gemini-pro-orchestrator-neon"),
    commands,
    run: async (cmd, args, opts) => {
      assert.equal(args[args.indexOf("--agent") + 1], AGY_ADVISOR_AGENT);
      agentFile = fs.readFileSync(path.join(opts.cwd, ".agents", "agents", `${AGY_ADVISOR_AGENT}.md`), "utf8");
      return { code: 0, stdout: JSON.stringify({ status: "SUCCESS", structured_output: ANSWER, usage: { total_tokens: 7 } }), stderr: "" };
    },
  });
  assert.equal(res.ok, true);
  assert.match(agentFile, new RegExp(`^---\\nname: ${AGY_ADVISOR_AGENT}\\n`));
  assert.match(agentFile, /excludeDefaultComponents: true\ntools:\n  - finish\n/);
  assert.doesNotMatch(agentFile, /search_web|read_url/);
});

test("AI analysis allows 10 minutes by default (Gemini's Orchestrator model alone thinks for ~4)", async () => {
  let seen = null;
  await runAdvisor({
    prompt: "P",
    settings: { advisor: { provider: "gemini", model: "gemini-pro-orchestrator-neon" } },
    commands,
    run: async (cmd, args, opts) => {
      seen = { timeoutMs: opts.timeoutMs, printTimeout: args[args.indexOf("--print-timeout") + 1] };
      return { code: 0, stdout: JSON.stringify({ status: "SUCCESS", structured_output: ANSWER }), stderr: "" };
    },
  });
  assert.deepEqual(seen, { timeoutMs: 600_000, printTimeout: "585s" });
});
