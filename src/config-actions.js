/**
 * Settings page actions: read the editable config, preview a draft, apply it.
 * Callers (runCatalogAction) hold the router lock and save the catalog state.
 */
import { randomUUID } from "node:crypto";

import { catalogSettings, modelKey, PROVIDERS } from "./catalog.js";
import { savePolicy, startRollout } from "./catalog-cycle.js";
import {
  applyConfig,
  chainDiff,
  chainsFor,
  checkConfig,
  describeConfigChanges,
  editableConfig,
  EFFORTS,
  policyVersion,
  tableChanged,
} from "./config-edit.js";
import { PRIORITY_TIERS } from "./planner.js";

const HOUR = 3600_000;
const MAX_AUDIT = 50;
export const CONFIG_EDITOR = "you (dashboard)";

const iso = (ms) => new Date(ms).toISOString();

function smokeFresh(result, settings, nowMs) {
  if (!result?.ok) return false;
  const at = Date.parse(result.at);
  return Number.isFinite(at) && nowMs - at <= settings.smokeTest.maxAgeHours * HOUR;
}

/** Rows that become active in this edit (new, or re-activated) and have no fresh passing smoke test. */
function needingSmoke(oldPolicy, nextPolicy, catalog, nowMs) {
  const before = new Map((oldPolicy.models ?? []).map((m) => [modelKey(m), m]));
  const settings = catalogSettings(nextPolicy);
  return (nextPolicy.models ?? []).filter(
    (m) => m.status === "active" && before.get(modelKey(m))?.status !== "active" && !smokeFresh(catalog.smoke?.[modelKey(m)], settings, nowMs),
  );
}

export function summarizeChanges(lines) {
  if (lines.length === 0) return "No changes";
  return lines.length === 1 ? lines[0] : `${lines[0]} (+${lines.length - 1} more)`;
}

export function readConfig({ policy, catalog }) {
  return {
    warnings: checkConfig(policy, policy, { codexEfforts: catalog.codexEfforts ?? {} }).warnings,
    view: editableConfig(policy),
    version: policyVersion(policy),
    chains: chainsFor(policy),
    rolloutActive: Boolean(catalog.rollout),
    options: {
      providers: PROVIDERS,
      efforts: EFFORTS,
      // Per-model Codex efforts from the CLI's model cache (empty until the next model scan).
      modelEfforts: { codex: catalog.codexEfforts ?? {} },
      tiers: PRIORITY_TIERS,
      available: catalog.available ?? {},
      smoke: catalog.smoke ?? {},
    },
  };
}

/** Check a draft without saving. */
export function previewConfig({ policy, catalog, view, baseVersion = null, nowMs = Date.now() }) {
  const next = applyConfig(policy, view);
  const opts = { codexEfforts: catalog?.codexEfforts ?? {} };
  const { errors, warnings: all } = checkConfig(next, policy, opts);
  // Warnings the saved policy already has don't need a confirm on every later edit.
  const existing = new Set(checkConfig(policy, policy, opts).warnings);
  const warnings = all.filter((w) => !existing.has(w));
  const existingWarnings = all.filter((w) => existing.has(w));
  const stale = Boolean(baseVersion) && baseVersion !== policyVersion(policy);
  if (stale) errors.unshift("policy.json changed since you opened this page. Reload to see the latest, then make your edit again.");
  const table = tableChanged(policy, next);
  if (table && catalog.rollout) errors.push("A model change is still rolling out. Model and fallback edits can wait until it finishes or is rolled back.");
  return {
    stale,
    errors,
    warnings,
    existingWarnings,
    changes: describeConfigChanges(editableConfig(policy), editableConfig(next)),
    affected: chainDiff(policy, next).sort((a, b) => Number(b.peakChanged) - Number(a.peakChanged)),
    chains: chainsFor(next),
    tableChanged: table,
    needsSmoke: needingSmoke(policy, next, catalog, nowMs).map((m) => `${m.provider}:${m.id}`),
  };
}

/**
 * Save a draft. Throws (nothing saved) when the file changed underneath, a rule
 * fails, warnings are not confirmed, or a newly active model fails its smoke test.
 * Returns { policy, catalog, result }.
 */
export async function applyConfigEdit({
  policy,
  policyPath,
  catalog,
  view,
  baseVersion = null,
  confirmWarnings = false,
  careful = false,
  deps = {},
  nowMs = Date.now(),
}) {
  const save = deps.save ?? savePolicy;
  const preview = previewConfig({ policy, catalog, view, baseVersion, nowMs });
  if (preview.errors.length) throw new Error(`Not saved: ${preview.errors.join("; ")}`);
  if (preview.warnings.length && !confirmWarnings) throw new Error(`Confirm the warnings first: ${preview.warnings.join("; ")}`);

  const next = applyConfig(policy, view);
  if (JSON.stringify(next) === JSON.stringify(policy)) {
    return { policy, catalog, result: { saved: false, summary: "No changes" } };
  }

  // A model that goes active must answer a one-line prompt through its real CLI first.
  const smoke = { ...(catalog.smoke ?? {}) };
  const settings = catalogSettings(next);
  for (const m of needingSmoke(policy, next, catalog, nowMs)) {
    if (!deps.smoke) throw new Error(`${m.id} needs a smoke test, and none is available`);
    smoke[modelKey(m)] = await deps.smoke({ provider: m.provider, model: m.id, commands: policy.commands, timeoutSec: settings.smokeTest.timeoutSec, nowMs });
    if (!smoke[modelKey(m)]?.ok) {
      throw new Error(`Not saved: ${m.id} failed its smoke test (${smoke[modelKey(m)]?.detail ?? "no reply"})`);
    }
  }

  await save(next, policyPath);
  const summary = summarizeChanges(preview.changes);
  const entry = {
    id: randomUUID(),
    at: iso(nowMs),
    kind: "apply",
    configEdit: true,
    by: CONFIG_EDITOR,
    summary,
    changes: preview.changes,
    before: editableConfig(policy),
    after: editableConfig(next),
  };
  let rollout = catalog.rollout ?? null;
  if (careful && preview.tableChanged) {
    const started = startRollout({ policy, suggestion: { id: null, summary, after: { models: next.models, roleGroups: next.roleGroups } }, nowMs });
    rollout = started.phase === "done" ? null : started;
  }
  const audit = [...(catalog.audit ?? []), entry].slice(-MAX_AUDIT);
  await deps.log?.(`CONFIG ${CONFIG_EDITOR}: ${preview.changes.join("; ")}`);
  return {
    policy: next,
    catalog: { ...catalog, smoke, audit, rollout },
    result: { saved: true, summary, changes: preview.changes, affected: preview.affected, rollout: Boolean(rollout && careful) },
  };
}
