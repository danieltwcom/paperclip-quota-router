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
