/**
 * Model lists straight from the providers, so new releases show up before
 * Paperclip adds them to its own adapter lists. None of these spend tokens.
 *  - Claude: Anthropic `GET /v1/models`, authorised with the Claude Code sign-in
 *    (renewed through `claude auth status` if the token has expired).
 *  - Codex:  `~/.codex/models_cache.json`, the plan-specific list the Codex CLI
 *    refreshes itself every time it runs.
 *  - Gemini: `agy models`, Antigravity's own list for your Google account.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { CLAUDE_CREDENTIALS_PATH, readClaudeCredentials, renewClaudeToken } from "./probes.js";
import { runCli } from "./catalog-cycle.js";

export const CODEX_MODELS_CACHE_PATH = path.join(os.homedir(), ".codex", "models_cache.json");

/** Anthropic model ids available to the signed-in Claude account. */
export async function fetchAnthropicModels({
  credPath = CLAUDE_CREDENTIALS_PATH,
  claudeCommand = null,
  fetchImpl = fetch,
  renew = (cmd) => renewClaudeToken(cmd),
  nowMs = Date.now(),
} = {}) {
  let creds = await readClaudeCredentials(credPath);
  if (claudeCommand && creds.expiresAtMs !== null && nowMs >= creds.expiresAtMs - 5 * 60_000) {
    await renew(claudeCommand);
    creds = await readClaudeCredentials(credPath);
  }
  if (!creds.token) throw new Error("Claude sign-in token missing");
  const call = () =>
    fetchImpl("https://api.anthropic.com/v1/models?limit=100", {
      headers: {
        Authorization: `Bearer ${creds.token}`,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "oauth-2025-04-20",
      },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  let res = await call();
  if (res.status === 401 && claudeCommand) {
    await res.body?.cancel?.();
    await renew(claudeCommand);
    creds = await readClaudeCredentials(credPath);
    res = await call();
  }
  if (!res.ok) {
    await res.body?.cancel?.();
    throw new Error(`Anthropic models HTTP ${res.status}`);
  }
  const body = await res.json();
  return (Array.isArray(body?.data) ? body.data : []).map((m) => m?.id).filter((id) => typeof id === "string" && id);
}

/**
 * Codex models from the CLI's own cache (skips entries marked hidden), plus the
 * reasoning efforts each model accepts (e.g. GPT-6.3 Astra: low..max, ultra, persistent).
 */
export async function readCodexModelsCache(cachePath = CODEX_MODELS_CACHE_PATH) {
  const raw = JSON.parse(await fs.readFile(cachePath, "utf8"));
  const list = Array.isArray(raw?.models) ? raw.models : [];
  const listed = list.filter((m) => m && (m.visibility === undefined || m.visibility === "list"));
  const idOf = (m) => m.slug ?? m.id;
  return {
    ids: listed.map(idOf).filter((id) => typeof id === "string" && id),
    efforts: codexEffortsByModel(listed),
    fetchedAt: typeof raw?.fetched_at === "string" ? raw.fetched_at : null,
  };
}

/** { modelId: ["low", "medium", ...] } from `supported_reasoning_levels`; models without that list are left out. */
export function codexEffortsByModel(models) {
  const out = {};
  for (const m of Array.isArray(models) ? models : []) {
    const id = m?.slug ?? m?.id;
    if (typeof id !== "string" || !id || !Array.isArray(m.supported_reasoning_levels)) continue;
    const levels = m.supported_reasoning_levels
      .map((l) => (typeof l === "string" ? l : l?.effort))
      .filter((e) => typeof e === "string" && /^[a-z]+$/.test(e));
    if (levels.length) out[id] = [...new Set(levels)];
  }
  return out;
}

/** `agy models` prints "id<TAB>label" lines. */
export function parseAgyModelsList(stdout) {
  const ids = [];
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    if (!line.includes("\t")) continue;
    const id = line.split("\t")[0].trim();
    if (id && id !== "auto" && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export async function listAgyModels(agyCommand, { run = runCli } = {}) {
  if (!agyCommand) throw new Error("no agy path configured (policy.commands.agy)");
  const res = await run(agyCommand, ["models"], { timeoutMs: 45_000 });
  if (res.code !== 0) throw new Error(res.timedOut ? "agy models timed out" : `agy models exited ${res.code}`);
  const ids = parseAgyModelsList(res.stdout);
  if (ids.length === 0) throw new Error("agy models returned no models");
  return ids;
}

/**
 * Read all three provider lists. Returns { lists: { claude?, codex?, gemini? }, errors, codexCacheAt, codexEfforts }.
 * A failing source is skipped (reported in errors); the others still count.
 */
export async function readProviderModelLists({ commands = {}, deps = {} } = {}) {
  const anthropic = deps.anthropic ?? (() => fetchAnthropicModels({ claudeCommand: commands.claude ?? null }));
  const codex = deps.codex ?? (() => readCodexModelsCache());
  const agy = deps.agy ?? (() => listAgyModels(commands.agy));
  const lists = {};
  const errors = [];
  let codexCacheAt = null;
  let codexEfforts = null;
  const [a, c, g] = await Promise.allSettled([anthropic(), codex(), agy()]);
  if (a.status === "fulfilled") lists.claude = a.value;
  else errors.push(`claude (Anthropic): ${a.reason?.message ?? a.reason}`);
  if (c.status === "fulfilled") {
    lists.codex = c.value.ids;
    codexCacheAt = c.value.fetchedAt;
    codexEfforts = c.value.efforts ?? null;
  } else errors.push(`codex (CLI cache): ${c.reason?.message ?? c.reason}`);
  if (g.status === "fulfilled") lists.gemini = g.value;
  else errors.push(`gemini (agy): ${g.reason?.message ?? g.reason}`);
  return { lists, errors, codexCacheAt, codexEfforts };
}

/**
 * Merge Paperclip's adapter lists with the provider lists.
 * Returns { available, providerOnly: [{ provider, id }] }.
 */
export function mergeModelLists(paperclip, providers) {
  const available = {};
  const providerOnly = [];
  for (const provider of new Set([...Object.keys(paperclip ?? {}), ...Object.keys(providers ?? {})])) {
    const fromPaperclip = paperclip?.[provider] ?? [];
    const fromProvider = providers?.[provider] ?? [];
    available[provider] = [...new Set([...fromPaperclip, ...fromProvider])];
    for (const id of fromProvider) if (!fromPaperclip.includes(id)) providerOnly.push({ provider, id });
  }
  return { available, providerOnly };
}
