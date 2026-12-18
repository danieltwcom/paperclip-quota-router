# paperclip-quota-router

A zero-dependency Node.js quota monitor and **quality-first auto-failover controller** for [Paperclip AI](https://github.com/paperclipai/paperclip) teams running across multiple AI subscriptions (**Claude**, **ChatGPT / Codex**, and **Antigravity / Gemini**).

Instead of stalling agent runs when a 5-hour or weekly subscription window runs out—or prematurely dropping flagship engineers to low-tier models—`paperclip-quota-router` polls live subscription usage meters and automatically routes **idle** Paperclip agents to **same-tier peer models** across your healthy subscriptions first, downgrading quality only when every peer at that tier is exhausted.

---

## Key Features

- **Live 3-Subscription Usage Probing:**
  - **Antigravity / Gemini (`agy_local`):** Reads 5-hour & weekly remaining limits via `agy usage`.
  - **ChatGPT / Codex (`codex_local`):** Reads 5-hour & weekly usage windows via `chatgpt.com/backend-api/wham/usage` using your local `~/.codex/auth.json`.
  - **Claude (`claude_local`):** Reads overall (`claude_all`) **and** model-scoped (`claude_fable`, etc.) weekly/session limits via `api.anthropic.com/api/oauth/usage` using your local `~/.claude/.credentials.json`.
  - **Reactive Protection:** Also inspects recent Paperclip `heartbeat-runs` for `429` / `provider_quota` failures so quota exhaustion triggers failover even if a usage probe lags.
- **Strict Quality-First Peer Failover (`qualityRank`):**
  - Evaluates profiles strictly by ascending `qualityRank` (`1` Frontier → `2` Upper-Mid → `3` Mid).
  - Tries **every same-rank peer across all subscriptions** (e.g., `claude-fable-5-2` ↔ `gpt-6.3-astra` ↔ `gemini-4-neon-xhigh`) before ever downgrading to a lower rank.
  - Optional soft-pressure balancing (`softShiftToPeer` at `80%`) shifts high-volume roles **only** to a healthier same-rank peer—never downgrading quality if no peer is under threshold.
  - Downgrades to the next rank only when **every** peer at the current rank is hard-blocked (`>= 93%` or reactive cooldown).
- **Safe, Non-Disruptive Switching:**
  - **Never interrupts active work:** Agents with `status: "running"` are deferred until idle.
  - **Clean adapter switching:** Builds a clean target `adapterConfig` per adapter (`engine: "cli"`, proper CLI binary paths, reasoning/effort keys, and Swarm flags), strips stale keys/redacted placeholders, and calls `POST /api/agents/:id/runtime-state/reset-session` whenever `adapterType` changes.
  - **Anti-flap hysteresis:** Restores primary home models automatically once required buckets drop to `<= 70%`.
  - **Zero secret persistence:** Access tokens are read in memory only and never written to logs or state files.

---

## How It Works

```mermaid
flowchart LR
    A[Quota Probes<br/>agy usage / wham / oauth + Paperclip runs] --> B[Quality-First Planner<br/>Rank 1 peers -> Rank 2 -> Rank 3]
    B --> C{Agent running?}
    C -- Yes --> D[Defer until next tick]
    C -- No & Changed --> E[PATCH /api/agents/:id<br/>+ reset-session on adapter switch]
    E --> F[Persist state & log<br/>~/.paperclip/quota-router-state.json]
```

---

## Requirements

- **Node.js `>= 24.0.0`** (zero external npm dependencies)
- A running local **Paperclip AI** server (default `http://localhost:3100`)
- Local CLI sign-ins for whichever subscriptions you include in your policy:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (`@openai/codex` CLI)

---

## Quick Start

1. **Clone the repository:**
   ```bash
   git clone https://github.com/danieltwcom/paperclip-quota-router.git
   cd paperclip-quota-router
   ```

2. **Create your local policy from the example template:**
   ```bash
   cp config/policy.example.json config/policy.json
   ```
   Edit `config/policy.json` (gitignored) with:
   - Your `paperclipBaseUrl`, `companyId`, and default workspace `cwd`
   - Local CLI paths under `commands` (`agy`, `claude`, `codex`)
   - Your Paperclip agent UUIDs and ordered `qualityRank` profile chains

3. **Verify tests and preview changes without modifying Paperclip:**
   ```bash
   npm test
   node src/cli.js status
   node src/cli.js once --dry-run
   ```

4. **Apply once or run continuously as a background daemon:**
   ```bash
   node src/cli.js once      # Apply one reconciliation cycle
   node src/cli.js daemon    # Poll & reconcile every pollIntervalSec (default: 180s)
   ```

---

## Paperclip Plugin + Dashboard Widget (Recommended)

`paperclip-quota-router` also ships as a local Paperclip plugin (`doubledlab.quota-router`) so Paperclip itself starts and stops the worker with `paperclipai run` and renders a live **Quota Router** card on the Paperclip Dashboard:

1. **Install dependencies:**
   ```bash
   npm install
   ```
2. **Register the local plugin in Paperclip:**
   ```bash
   curl -X POST http://localhost:3100/api/plugins/install \
     -H "content-type: application/json" \
     -d '{"packageName":"/absolute/path/to/paperclip-quota-router","isLocalPath":true}'
   ```
   *(Or install from the Paperclip Plugin Manager UI using your local path.)*

Once installed and `ready`:
- **Automatic lifecycle:** Paperclip starts `plugin/worker.js` when the server boots and shuts it down cleanly when Paperclip stops.
- **Schedule + Events:** Reconciles every 3 minutes (`*/3 * * * *`) via `reconcile-quotas` and reacts to `agent.run.failed`, `agent.status_changed`, and `agent.run.finished` domain events.
- **Dashboard Widget:** Displays live **Gemini**, **Codex**, **Claude All**, and **Claude Fable** usage bars, active failovers/downgrades, expandable agent/switch tables, and **Refresh / Dry Run / Reconcile** controls.
- **Standalone CLI preserved:** `npm run status`, `npm run dry-run`, and `npm run once` continue to work from the terminal alongside the plugin (avoid running `npm run daemon` at the same time as the plugin).

---

## Settings page (edit policy.json visually)

The widget's **Configure** button opens a full-width **Quota Router settings** page (`/<company>/quota-router`). It edits `config/policy.json` for you:

| Section | What you can change |
|---|---|
| **Agents** | A board with one column per role group: drag an agent to another column to change its group, and click it to edit its pin (first model), priority tier, "lock on first model" (`keepOnModel`), effort per model in the agent's chain, Gemini swarm mode and workers. The **List** view shows every agent's row at once. Each row shows the chain it produces, and your draft's new chain in blue. Leftover per-model settings (for a model no longer in the chain) can be removed or moved to the model that replaced it. |
| **Models** | A board with one column per rank plus **On hold** and **Retired**: drag a model to change its rank or status, or drop it on another model from the same subscription to prefer it. Models found by the last scan wait in a tray; drag one onto a rank to try it. The menus under each model also set rank, status (active / on hold / retired), default effort, "only for these groups", and preference order when a provider has two models at one rank. **Add a model** from the last scan or by id. |
| **Fallback order** | Per role group and rank, the provider order (drag to reorder, or drag to "not used" and back), with the resulting chain for one of the group's agents; adding or removing providers and ranks, soft shift, the group's tier. Create a group (copying another's order) or delete an unused one. |
| **Guards** | Soft / hard / return-below limits and the quota-error cooldown, the flexible tier's limits, forecast, load spreading, inbox alerts, protected models and the rollout guardrails. |

How saving works:

- Edits collect in a **draft**. The bar at the bottom shows how many agents would switch; **Preview** lists problems, warnings, every change and each affected agent's chain before → after.
- The worker checks every draft with the same rules as AI suggestions (every group keeps a model at every rank, pins are active, limits are in order: return below < soft < hard). Problems block saving. Warnings (a protected model re-ranked, leftover settings, an unusual effort value) need a tick to confirm; warnings already in the file before your edit don't.
- A model that becomes active must answer a one-line test prompt through its real CLI first; that runs when you apply.
- **Apply** writes `policy.json` once, with a backup in `config/backups/`, a "you (dashboard)" entry in the change history and **Undo last change** (Models tab). Undo keeps agents auto-added since.
- If `policy.json` changed since you opened the page (an approved suggestion, a hand edit), Apply refuses and asks you to reload.
- Table and fallback edits apply to every idle agent on the next check. Tick **Roll out carefully** to move one agent per group first, like an AI suggestion. While a rollout runs, table and fallback edits wait; agent and guard edits still work.
- Not on the page: Paperclip URL, company id, workspace folder and CLI paths. Edit those in the file.

After upgrading, Paperclip may ask you to approve the plugin's new `ui.page.register` permission once.

## Model Ranking Table (policy v2)

Instead of writing a fallback chain for every agent, `policy.json` can hold one **models table** and a few **role groups**. Every agent's chain is generated from them, so a new model release is a one-row edit.

```jsonc
"models": [
  { "id": "claude-fable-5-2", "provider": "claude", "rank": 1, "status": "active" },
  { "id": "gpt-6.3-astra",    "provider": "codex",  "rank": 1, "status": "active" },
  { "id": "gemini-pro-orchestrator-neon", "provider": "gemini", "rank": 1, "status": "active", "groups": ["orchestrator"] },
  { "id": "gemini-4-neon-xhigh", "provider": "gemini", "rank": 1, "status": "active" }
],
"roleGroups": {
  "codex_throughput": { "ranks": { "1": ["codex", "claude", "gemini"], "2": ["codex", "claude", "gemini"] }, "softShiftPeak": true }
},
"agents": [
  { "id": "…", "name": "QA Engineer", "roleGroup": "codex_throughput" },
  { "id": "…", "name": "CEO", "roleGroup": "orchestrator", "overrides": { "gemini-pro-orchestrator-neon": { "swarmMode": "on_demand" } } }
]
```

- **Chain = for each rank, for each provider in the group's order, the best active model of that provider at that rank.** Rows with `groups` are only used by those groups (and preferred there).
- `pin` on an agent forces its first model; `overrides` adjusts one model's profile for one agent.
- Statuses: `active`, `on_hold` (set by an automatic rollback), `retired`.
- **Migrate an existing policy:** `npm run migrate-policy` shows the table it would create and proves every agent's chain is identical; `npm run migrate-policy -- --write` saves it (old file backed up to `config/backups/`).

### Automation (`"catalog"` block)

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Off switch for scans, AI analysis and rollouts |
| `mode` | `"manual"` | `manual`: suggestions wait for approval on the dashboard. `auto`: tested model-table changes apply by themselves. Fallback-strategy (role group) changes **always** wait for approval |
| `autoEnroll` | `true` | Add Paperclip agents missing from the policy, keeping their current model; flagged "auto-added" for review |
| `enrollGroupByProvider` | codex→codex_throughput, gemini→gemini_core, claude→claude_frontier | Group for auto-added agents |
| `scanIntervalHours` | `6` | How often to list available models (no AI, no tokens). Sources: each Paperclip adapter's list, plus the providers directly — Anthropic `GET /v1/models` with the Claude Code sign-in, the Codex CLI's `~/.codex/models_cache.json`, and `agy models`. Models only the provider offers are labelled "not yet in Paperclip" |
| `advisor.trigger` | `"new_models"` | When AI analysis runs: `manual` (dashboard button only), `new_models`, or `schedule` (every `advisor.everyHours`) |
| `advisor.model` | `gpt-6-luna` | Cheap model run through `codex exec`; tokens per run are recorded and shown |
| `advisor.timeoutSec` | `600` | Time limit for one AI analysis run |
| `protectedModels` | `[]` | Models suggestions may never retire, hold or re-rank |
| `keepOnModel` | `{}` | `{ "claude-fable-5-2": ["<agent id>"] }`: suggestions may never move these agents' first choice off that model (usage-limit failover still applies) |
| `rollout` | canary 3 runs / 24 h, 3 switches per check, rollback after 2 failures in 5 runs | Rollout guardrails |

### Guardrails

1. **Smoke test:** a model can only enter the table after a one-line prompt through the real CLI (`codex exec`, `claude -p`, `agy --print`) replies OK.
2. **Hard rules:** every role group keeps a model at every rank it lists; pinned and protected models stay; malformed rows are rejected.
3. **Canary rollout:** one idle agent per affected group moves first; the rest follow (a few per check, idle only) after clean runs. Agents not yet let through keep their old chain.
4. **Automatic rollback:** if a moved agent fails 2 of its last 5 runs (quota errors excluded), the old table is restored and the new model is put `on_hold`.
5. **Audit + undo:** every change is logged with its before/after table; "Undo last change" restores the previous table.

The dashboard widget's **Models** tab shows the table, role groups, pending suggestions (with the agents each would change), rollout progress, the change history, AI run token usage, and the mode / trigger / off switches.

## Choosing the AI analysis model

The AI analysis (Models tab → **Run AI analysis now**, or the schedule) runs on the model in `catalog.advisor` (default Codex `gpt-6-luna`). Pick another from the **AI model** dropdown next to the button; it lists the Codex, Claude and Gemini (Antigravity) models found on this PC and saves `catalog.advisor.provider` and `catalog.advisor.model` to `policy.json`. Every provider returns schema-checked JSON (Codex `--output-schema`, Claude Code and Antigravity `--output-format json --json-schema`). The analysis uses the chosen model's subscription quota; token counts are recorded per run.

Scans and AI analyses run in the background. The 3-minute check never waits for them, and the dashboard and settings page stay responsive while one runs. The button returns at once, and the result appears under **Latest AI analysis** when the run finishes. Only the final save waits its turn behind the check. Refresh reuses a provider reading that is less than a minute old.

The analysis answers from the data in its prompt, with no tools: Claude Code runs with `--tools ""`, and Antigravity runs as a no-tools custom agent (`--agent quota-router-advisor`, written into the run's temporary folder), because Antigravity's default agent otherwise web-searches every model name and overruns the time limit. Gemini's Orchestrator models think for about 4 minutes per run (~37k tokens); Gemini 4 Neon (High) takes under a minute (~11k tokens).

## Usage forecasting

**`"forecast"`** (default on): every check records each subscription's usage (`usageHistory` in the state file, 48 h kept, one sample per 5 min; cached Claude readings are recorded at the time they were read). The burn rate is a least-squares fit over the last 3 h. If a pool is on track to reach the hard limit within `leadHours` (default 2 h) **and before it resets**, it counts as soft pressure for every agent on it: they move to a healthy same-rank peer now, instead of failing at the limit later. Forecasting never forces a quality-rank downgrade; with no healthy peer the agent stays. Settings: `enabled`, `leadHours`, `windowHours`, `minSamples`, `minSpanMinutes`, `minRatePerHour`.

Each quota card on the dashboard shows the projection ("At this rate: limit in 5h 10m", "no limit before reset", "Usage is flat") and a 24-hour sparkline with the limit as a dashed line.

## Priority tiers

Each agent is **critical**, **standard** (default) or **flexible**. Set it per agent with `"priority"` in `policy.json`, for a whole role group with `roleGroups.<group>.priority`, or from the dashboard (Quota Router card → **All agents** → the tier dropdown; it saves to `policy.json`).

| Tier | Behaviour |
|---|---|
| critical | Keeps its best model under soft and forecast pressure; leaves only at the hard limit (93%). Placed first, so it gets the best peer when several agents fail over at once. |
| standard | Normal routing. |
| flexible | Treats a pool as full at 80% (soft 70%, returns below 60%), so it moves to a peer or a cheaper model first and leaves headroom for critical roles. |

Override the numbers with `"priorities": { "flexible": { "hardPct": 85, "softPct": 75, "restorePct": 65 } }`. With no tiers set, routing is unchanged.

## Switching rules and "Why this model?"

Every agent line on the dashboard says, in plain words, why the agent is on its model. For example: "Claude Fable is 97% used (full at 93%), so it uses gpt-6.3-astra: same quality rank, different subscription. It goes back to claude-fable-5-2 when Claude Fable drops to 70% or less." Router log lines and the switch history use the same sentences. **Why this model?** under each agent lists its whole chain with live usage and forecasts, and marks each step as using, moving here, full, can't read, skipped early, waiting to return, usable, or next if needed.

The settings page has a **How switching works** section. It lists the rules with your own limits filled in, and it lets you choose between two rule sets with `"switching": { "mode": "classic" | "simple" }`:

| | Classic (default) | Simpler |
|---|---|---|
| Leaving a model early (same rank only) | at the soft limit when the group has `softShiftPeak`, or on a forecast | decided by the tier alone: critical only when full; standard at the soft limit or on a forecast; flexible at its lower limits. `softShiftPeak` is not used |
| Which same-rank peer | most usage left per hour before reset (`balance`) | the least used subscription right now, still capped at `balance.maxShare` |

Before you apply any draft, a **dry run** uses the latest usage reading to list every agent that would land somewhere different, with the reason. It appears in the change preview and under How switching works.

## Load spreading and inbox alerts

**`"balance"`** (default `{ "enabled": true, "maxShare": 0.6 }`): when an agent has to fail over within a quality rank, the router picks the peer whose subscription has the most usage left per hour before its reset ("use it or lose it"), discounted by how many agents already use that provider, and avoids providers already carrying `maxShare` of the managed agents. Agents already on a usable peer stay put (a switch resets the session), and returning to the peak model is unchanged. Set `enabled: false` for the fixed provider order.

**`"alerts"`** (default `{ "enabled": true }`): router problems become Paperclip tasks in your Inbox, assigned to a person (the company's default responsible user, or `assigneeUserId`), never to an agent:

| Alert | Opens when | Closes |
|---|---|---|
| Login failing (per provider) | 2+ login failures in 20 min | automatically when runs stop failing |
| Agents with no model left | every model in an agent's chain is blocked | automatically after a reset |
| Model suggestions waiting | suggestions pending approval | automatically when none are waiting |
| Claude sign-in expiring | within 7 days (`signInWarnDays`) | automatically after `claude auth login` |
| Claude usage unreadable | no reading for 3 h (`claudeUnreadableHours`) | automatically on the next good reading |
| Change rolled back / agent auto-added | the event happens | when you close it |

A condition task you close yourself stays closed for 24 hours. The plugin needs the `issues.read/create/update` and `issue.comments.create` permissions; Paperclip asks you to approve them once after upgrading.

## Desktop and phone alerts when agents wait on you

Paperclip only shows agents' questions, approvals and decisions in the Inbox of its web page. It has no pop-ups, so a question can sit unseen for hours while every task behind it waits. The router reads that Inbox (`GET /api/companies/:id/attention`) every minute and tells you when something is waiting:

- **Windows pop-up** on this PC (on by default). Clicking it opens the item that needs you (the question, approval or decision itself); each listed item also gets its own "Open DOU-…" button, and past three items the last button opens the Inbox.
- **Phone push** through [ntfy](https://ntfy.sh) (off until you set a topic). Install the ntfy app, subscribe to your topic, and set it in `policy.json`. Anyone who knows the topic name can read its messages, so use a long random one; set `includeTitles: false` to send only the task number. Paperclip listens on 127.0.0.1, which a phone can't reach, so phone alerts carry no link unless you set `linkBaseUrl` to an address of this PC the phone can open (for example over Tailscale); then tapping opens the item and each item gets a button.

Each item is announced once, then again every `remindEveryMinutes` while it is still waiting (0 = never). Several new items in one check become one alert. Archiving or snoozing a card in the Inbox stops its alerts.

```json
"boardAlerts": {
  "enabled": true,
  "pollSeconds": 60,
  "remindEveryMinutes": 60,
  "desktop": { "enabled": true },
  "phone": { "enabled": true, "server": "https://ntfy.sh", "topic": "paperclip-<long-random-text>", "includeTitles": true, "linkBaseUrl": null }
}
```

`kinds` (optional) lists the Inbox card kinds that alert; the default is every kind that asks you for something (questions, approvals, decisions, join requests, reviews, blockers, recovery actions, budget and agent-error alerts), not failed-run reports. Test with `npm run test-alert`; list what is waiting now with `npm run board-check`. The log shows `BOARD ALERT` lines. Changes to `policy.json` apply at the next check.

## Policy Configuration Reference

Each agent in `config/policy.json` defines an ordered `profiles` list with explicit `qualityRank` tiers:

```json
{
  "id": "<paperclip-agent-uuid>",
  "name": "CTO",
  "roleGroup": "claude_frontier",
  "profiles": [
    { "qualityRank": 1, "adapterType": "claude_local", "model": "claude-fable-5-2", "effort": "high", "buckets": ["claude_fable", "claude_all"] },
    { "qualityRank": 1, "adapterType": "codex_local", "model": "gpt-6.3-astra", "modelReasoningEffort": "high", "buckets": ["codex"] },
    { "qualityRank": 1, "adapterType": "agy_local", "model": "gemini-4-neon-xhigh", "buckets": ["gemini"], "swarmMode": "off" },
    { "qualityRank": 2, "adapterType": "claude_local", "model": "claude-opus-5-5", "effort": "high", "buckets": ["claude_all"] }
  ]
}
```

### Default Thresholds

| Setting | Default | Behavior |
| --- | --- | --- |
| `softPct` | `80` | For profiles with `softShiftToPeer: true`, shifts load to a healthier **same-rank** peer |
| `hardPct` | `93` | Hard failover to next peer in the same rank, or next rank if all peers are exhausted |
| `restorePct` | `70` | Hysteresis threshold to promote agents back to their primary profile after quota resets |
| `reactiveCooldownMin` | `20` | Minutes to mark a bucket exhausted after a reactive `429` / `provider_quota` run failure |
| `pollIntervalSec` | `180` | Daemon polling interval in seconds |

---

## Project Layout

```text
paperclip-quota-router/
├── config/
│   ├── policy.example.json   # Sanitized template policy (committed)
│   └── policy.json           # Your local studio policy (gitignored)
├── plugin/
│   ├── manifest.js           # Paperclip plugin manifest (job + dashboardWidget slot)
│   ├── worker.js             # Paperclip plugin worker (cron, events, data & actions)
│   └── ui/
│       └── index.js          # Paperclip Dashboard Widget component
├── src/
│   ├── cli.js                # CLI entrypoint: status, once [--dry-run], daemon
│   ├── config-edit.js        # Settings page: editable view, checks, chain preview
│   ├── config-actions.js     # Settings page: read / preview / apply
│   ├── explain.js            # Plain-language "why this model" for each decision
│   ├── paperclip.js          # Paperclip REST API client
│   ├── planner.js            # Quality-first profile selector & clean config builder
│   ├── probes.js             # Live Gemini, Codex, Claude & reactive quota probes
│   └── router.js             # Reconciliation loop, snapshot builder, state & logging
└── test/
    ├── plugin.test.js        # Plugin manifest, worker & UI contract tests
    └── router.test.js        # Core router unit test suite (node --test)
```

Runtime state and logs are stored outside the repo under `~/.paperclip/`:
- `~/.paperclip/quota-router-state.json` — Latest quota snapshot, active profiles, and last 50 transitions (no tokens)
- `~/.paperclip/instances/default/logs/quota-router.log` — Daemon switch/deferral audit log

---

## License

See [LICENSE](./LICENSE).
