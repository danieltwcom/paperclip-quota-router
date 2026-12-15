import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DISCOVERY_SOURCES_VERSION, discoverModels, normalizeCatalogState, recordDiscovery } from "../src/catalog-cycle.js";
import {
  fetchAnthropicModels,
  mergeModelLists,
  parseAgyModelsList,
  readCodexModelsCache,
  readProviderModelLists,
} from "../src/provider-sources.js";

const NOW = Date.parse("2026-12-15T09:00:00Z");

function tmpFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-src-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

test("Anthropic list uses the Claude sign-in and renews an expired token first", async () => {
  const creds = tmpFile(".credentials.json", { claudeAiOauth: { accessToken: "old", expiresAt: NOW - 1000 } });
  let renewed = 0;
  const seenTokens = [];
  const ids = await fetchAnthropicModels({
    credPath: creds,
    claudeCommand: "claude",
    nowMs: NOW,
    renew: async () => {
      renewed += 1;
      fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: "new", expiresAt: NOW + 3600_000 } }));
      return { ok: true };
    },
    fetchImpl: async (url, init) => {
      assert.match(url, /\/v1\/models/);
      seenTokens.push(init.headers.Authorization);
      return { ok: true, status: 200, json: async () => ({ data: [{ id: "claude-haiku-5-5" }, { id: "claude-fable-5-2" }] }) };
    },
  });
  assert.equal(renewed, 1);
  assert.deepEqual(seenTokens, ["Bearer new"]);
  assert.deepEqual(ids, ["claude-haiku-5-5", "claude-fable-5-2"]);
});

test("Codex list comes from the CLI cache and skips hidden models", async () => {
  const file = tmpFile("models_cache.json", {
    fetched_at: "2026-12-15T08:44:49Z",
    models: [
      { slug: "gpt-6.3-astra", visibility: "list" },
      { slug: "gpt-internal", visibility: "hide" },
      { slug: "gpt-6-luna" },
    ],
  });
  const res = await readCodexModelsCache(file);
  assert.deepEqual(res.ids, ["gpt-6.3-astra", "gpt-6-luna"]);
  assert.equal(res.fetchedAt, "2026-12-15T08:44:49Z");
});

test("agy models output is parsed (header lines and 'auto' ignored)", () => {
  assert.deepEqual(
    parseAgyModelsList("Fetching available models...\nauto\tdefault\ngemini-4-neon-high\tGemini 4 Neon (High)\r\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n"),
    ["gemini-4-neon-high", "gemini-4-neon-xhigh"],
  );
});

test("one failing provider source does not block the others", async () => {
  const res = await readProviderModelLists({
    deps: {
      anthropic: async () => ["claude-fable-5-2"],
      codex: async () => {
        throw new Error("no cache");
      },
      agy: async () => ["gemini-4-neon-high"],
    },
  });
  assert.deepEqual(res.lists, { claude: ["claude-fable-5-2"], gemini: ["gemini-4-neon-high"] });
  assert.equal(res.errors.length, 1);
});

test("merged lists label models only the provider offers", () => {
  const m = mergeModelLists({ codex: ["gpt-6.2-sol"], claude: ["claude-fable-5-2"] }, { codex: ["gpt-6.3-astra", "gpt-6.2-sol"] });
  assert.deepEqual(m.available.codex, ["gpt-6.2-sol", "gpt-6.3-astra"]);
  assert.deepEqual(m.providerOnly, [{ provider: "codex", id: "gpt-6.3-astra" }]);
});

test("discovery merges Paperclip and provider lists", async () => {
  const fetchImpl = async (url) => ({
    ok: true,
    json: async () => (url.includes("codex_local") ? [{ id: "gpt-6.2-sol" }] : []),
  });
  const found = await discoverModels({
    baseUrl: "http://x",
    companyId: "c",
    fetchImpl,
    providerLists: async () => ({ lists: { codex: ["gpt-6.3-astra"] }, errors: [], codexCacheAt: "t" }),
  });
  assert.ok(found.available.codex.includes("gpt-6.2-sol") && found.available.codex.includes("gpt-6.3-astra"));
  assert.deepEqual(found.providerOnly, [{ provider: "codex", id: "gpt-6.3-astra" }]);
});

test("first scan with the new sources records a baseline; later scans flag new models", () => {
  const models = [{ provider: "codex", id: "gpt-6.3-astra", rank: 1, status: "active" }];
  const old = normalizeCatalogState({ seen: { codex: ["gpt-6.2-sol"] } });
  const first = recordDiscovery(old, { available: { codex: ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-reserve"] }, providerOnly: [], errors: [] }, models, NOW);
  assert.equal(first.baseline, true);
  assert.deepEqual(first.fresh, [], "no AI run triggered by switching on the new sources");
  assert.equal(first.catalog.sourcesVersion, DISCOVERY_SOURCES_VERSION);
  assert.deepEqual(first.catalog.notListed, [], "gpt-6.3-astra is now found via the Codex list");

  const second = recordDiscovery(first.catalog, { available: { codex: ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-reserve", "gpt-6.4-astra"] }, errors: [] }, models, NOW + 1000);
  assert.equal(second.baseline, false);
  assert.deepEqual(second.fresh, [{ provider: "codex", id: "gpt-6.4-astra" }]);
});
