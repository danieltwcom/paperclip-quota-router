import { appendLog, inspectStatus, runReconcileOnce } from "./router.js";

function formatQuotaLine(name, q) {
  if (!q) return `${name}: missing`;
  if (!q.ok) return `${name}: ERROR (${q.error})`;
  const bits = [
    `worst=${q.worstUsedPct}%`,
    q.fiveHourUsedPct !== null ? `5h=${q.fiveHourUsedPct}%` : null,
    q.weeklyUsedPct !== null ? `7d=${q.weeklyUsedPct}%` : null,
    q.planType ? `plan=${q.planType}` : null,
    q.resetAt ? `resets=${q.resetAt}` : null,
    q.reactiveExhausted ? `REACTIVE_COOLDOWN(${q.reactiveInfo?.agentName})` : null,
  ].filter(Boolean);
  return `${name.padEnd(13)} | ${bits.join(" | ")}`;
}

async function cmdStatus() {
  const { policy, quotas, agentsById, savedState } = await inspectStatus();
  console.log("=== SUBSCRIPTION QUOTAS ===");
  for (const key of ["gemini", "codex", "claude_all", "claude_fable"]) {
    console.log(formatQuotaLine(key, quotas[key]));
  }
  console.log(`\nLast reconciled: ${savedState?.lastCheckedAt ?? "never"}`);
  console.log("\n=== AGENTS ===");
  for (const ap of policy.agents) {
    const a = agentsById.get(ap.id);
    if (!a) {
      console.log(`${ap.name}: MISSING`);
      continue;
    }
    const cfg = a.adapterConfig || {};
    const effort = cfg.effort || cfg.modelReasoningEffort || "-";
    const st = savedState?.agentProfiles?.[ap.id];
    console.log(
      `${ap.name.padEnd(38)} | ${a.status.padEnd(7)} | ${a.adapterType.padEnd(12)} | ${(cfg.model ?? "").padEnd(28)} | eff=${String(effort).padEnd(6)} | ${st?.reason ?? "unreconciled"}`,
    );
  }
}

async function cmdOnce(dryRun) {
  const { quotas, decisions } = await runReconcileOnce({ dryRun });
  console.log(dryRun ? "=== DRY RUN QUOTAS ===" : "=== RECONCILED QUOTAS ===");
  for (const key of ["gemini", "codex", "claude_all", "claude_fable"]) {
    console.log(formatQuotaLine(key, quotas[key]));
  }
  console.log(dryRun ? "\n=== PLANNED ACTIONS ===" : "\n=== APPLIED ACTIONS ===");
  let changed = 0;
  let deferred = 0;
  for (const d of decisions) {
    if (d.missing) {
      console.log(`MISSING  ${d.name}`);
      continue;
    }
    if (d.deferred) {
      deferred += 1;
      console.log(`DEFERRED ${d.name} -> ${d.targetProfile.adapterType}/${d.targetProfile.model} (${d.reason})`);
    } else if (d.changed) {
      changed += 1;
      console.log(
        `${dryRun ? "WOULD_SET" : "UPDATED  "} ${d.name} -> ${d.targetProfile.adapterType}/${d.targetProfile.model} (resetSession=${d.adapterChanged}; ${d.reason})`,
      );
    } else {
      console.log(`OK       ${d.name} = ${d.targetProfile.adapterType}/${d.targetProfile.model} (${d.reason})`);
    }
  }
  console.log(`\nSummary: total=${decisions.length} changed=${changed} deferred=${deferred}`);
}

async function cmdDaemon() {
  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      stopping = true;
    });
  }

  await appendLog("Quota router daemon started");
  while (!stopping) {
    let intervalSec = 180;
    try {
      const { policy, decisions } = await runReconcileOnce({ dryRun: false });
      intervalSec = policy.pollIntervalSec || 180;
      const changed = decisions.filter((d) => d.changed && !d.deferred).length;
      const deferred = decisions.filter((d) => d.deferred).length;
      console.log(`[quota-router] tick ok: total=${decisions.length} changed=${changed} deferred=${deferred}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[quota-router] tick failed: ${msg}`);
      await appendLog(`ERROR ${msg}`).catch(() => {});
    }
    if (stopping) break;
    await new Promise((resolve) => setTimeout(resolve, intervalSec * 1000));
  }
  await appendLog("Quota router daemon stopped");
}

const args = process.argv.slice(2);
const sub = args[0] || "status";
const dryRun = args.includes("--dry-run");

if (sub === "status") {
  await cmdStatus();
} else if (sub === "once") {
  await cmdOnce(dryRun);
} else if (sub === "daemon") {
  await cmdDaemon();
} else {
  console.error("Usage: node src/cli.js [status|once [--dry-run]|daemon]");
  process.exit(1);
}
