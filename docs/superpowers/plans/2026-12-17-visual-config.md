# Visual Configuration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Edit the router's `policy.json` (agents, model table, fallback order, guards) from a Paperclip settings page, with draft → preview → apply, backups, history and Undo.

**Architecture:** Pure functions in a new `src/config-edit.js` turn the policy into an editable view, check a draft, diff every agent's chain and write the view back. `runCatalogAction` gains `config-read`, `config-preview` and `config-apply`; Undo learns to restore a config edit. A `page` slot (`/:company/quota-router`) renders the editor; the widget gets a **Configure** link.

**Tech Stack:** Node ≥ 24 ESM, zero runtime deps, `node:test`, React via the Paperclip host (`h = React.createElement`, no JSX, no bundler).

**Spec:** Claude Doc "Quota Router: visual configuration plan" (approved by Daniel 2026-12-17 with all recommendations: full page, apply-at-once with optional canary checkbox, Agents + Guards first).

## Global Constraints

- No new npm dependencies; UI stays one unbundled ESM file importing only `react` and `@paperclipai/plugin-sdk/ui`.
- Not editable from the page: `paperclipBaseUrl`, `companyId`, `cwd`, `commands`, `pollIntervalSec`.
- Every save goes through `savePolicy` (backup + atomic rename) under `withRouterLock`.
- Protected models / keepOnModel are **warnings** for manual edits (apply needs `confirmWarnings: true`), errors only for AI suggestions.
- Running agents are never interrupted (unchanged reconcile behaviour); apply schedules a reconcile like `approve`.

## Review Focus

1. Policy changed on disk between read and apply (AI suggestion approved, hand edit) → apply refuses with "policy.json changed since you opened it; reload". Test in Task 1.
2. Pending AI suggestions after a manual table edit → already safe: `approveSuggestion` re-applies the suggestion's change list to the current table, so it can't overwrite the edit. No new code.
3. Undo of a config edit when agents were auto-added afterwards → those agents stay. Test in Task 2.
4. Agent with legacy `explicitProfiles` / no `roleGroup` → shown read-only, left untouched by apply. Test in Task 1.
5. Unknown top-level and per-agent keys (`skipTimerWhenNoActionableWork`, `autoAdded`, swarm keys) survive a round trip. Test in Task 1.

---

### Task 1: `src/config-edit.js` (view, apply, validate, preview)

**Files:** Create `src/config-edit.js`, `test/config-edit.test.js`

**Interfaces (produces):**
- `editableConfig(policy) -> ConfigView` where `ConfigView = { models: Row[], roleGroups: {[name]: {ranks, softShiftPeak?, priority?}}, agents: AgentView[], guards: Guards }`, `AgentView = { id, name, editable, roleGroup, pin: string|null, priority: "critical"|"standard"|"flexible", locked: boolean, overrides: {[modelId]: object} }`, `Guards = { thresholds:{softPct,hardPct,restorePct,reactiveCooldownMin}, flexible:{hardPct,softPct,restorePct}, forecast:{enabled,leadHours,windowHours}, balance:{enabled,maxShare}, alerts:{enabled}, protectedModels: string[], rollout:{canaryRuns,canaryMaxHours,maxSwitchesPerCheck,rollbackFailures,rollbackWindow} }`
- `applyConfig(policy, view) -> policy` (pure; `locked` becomes `catalog.keepOnModel[firstModel]`)
- `checkConfig(nextPolicy, oldPolicy) -> { errors: string[], warnings: string[] }`
- `chainDiff(oldPolicy, nextPolicy) -> [{ id, name, before: string[], after: string[], peakChanged }]` (labels like `gpt-6.3-astra (xhigh)`)
- `describeConfigChanges(oldView, newView) -> string[]`
- `policyVersion(policy) -> string` (sha256 of JSON, 16 hex chars)
- `EFFORTS = { claude: ["low","medium","high","xhigh","max"], codex: ["minimal","low","medium","high","xhigh"] }`

Tests: round trip is identity (`applyConfig(p, editableConfig(p))` deep-equals `p` modulo key order); pin/roleGroup/priority/override edits land; `locked` follows a new pin; threshold order `restore < soft < hard` enforced; unknown role group, inactive pin, deleting a group still in use → errors; re-ranking a protected model → warning not error; legacy agent untouched; version changes when any byte changes.

### Task 2: worker actions + Undo

**Files:** Create `src/config-actions.js`; Modify `src/router.js` (`runCatalogAction`), `src/catalog-cycle.js` (`undoLastChange`), `plugin/worker.js` (data `config`, action `config` with `kind: read|preview|apply`, reconcile after a saved apply); Test `test/config-edit.test.js`

- `config-read` → `{ view, version, options: { models, providers, efforts, roleGroups, tiers }, rolloutActive }`
- `config-preview {view, baseVersion}` → `{ errors, warnings, changes, affected, stale: boolean }`
- `config-apply {view, baseVersion, confirmWarnings, careful}` → saves, audit `{kind:"apply", configEdit:true, by:"you (dashboard)", before: oldView, after: newView}` and starts a canary rollout when `careful` and the table changed; table edits refused while a rollout runs.
- `undoLastChange`: entries with `configEdit` restore via `applyConfig(current, before)`; agents not in `before` stay.

### Task 3: settings page — shell, Agents, Guards

**Files:** Modify `plugin/manifest.js` (`ui.page.register`, slot `{type:"page", id:"quota-router-settings", routePath:"quota-router", exportName:"QuotaRouterSettingsPage"}`), `plugin/ui/index.js` (`QuotaRouterSettingsPage`, Configure link in widget header), `test/plugin.test.js`.

Draft state in the page; sticky bar `N unsaved changes · M agents would switch` + Preview / Discard / Apply; preview panel lists errors, warnings (confirm checkbox), changes and chain before → after; live chain under each agent row computed by the worker preview (debounced 400 ms).

### Task 4: Models and Fallback order sections + README

**Files:** Modify `plugin/ui/index.js`, `README.md`.

Models grid (rank × provider chips; rank/status/effort/groups/up-down; add from scanned list); fallback order per group/rank with up/down, add/remove rank, soft-shift, group tier, new/delete group; "roll out carefully" checkbox when the table changed. README section "Settings page".
