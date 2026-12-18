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
  const { acquireRouterLock, releaseRouterLock, describeHolder } = await import("./instance-lock.js");
  if (!dryRun) {
    const lock = await acquireRouterLock({ kind: "cli-once" });
    if (!lock.ok) {
      console.error(`Not running: ${describeHolder(lock.holder)} is already routing agents. Use --dry-run to preview.`);
      process.exit(2);
    }
  }
  let result;
  try {
    result = await runReconcileOnce({ dryRun });
    // A one-off run finishes any scan or AI analysis it started before exiting.
    if (result.catalogWork) await result.catalogWork;
  } finally {
    if (!dryRun) await releaseRouterLock();
  }
  const { quotas, decisions } = result;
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

  const { acquireRouterLock, releaseRouterLock, describeHolder } = await import("./instance-lock.js");
  const lock = await acquireRouterLock({ kind: "daemon" });
  if (!lock.ok) {
    console.error(`Not starting: ${describeHolder(lock.holder)} is already routing agents. The Paperclip plugin replaces the daemon; run only one.`);
    process.exit(2);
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
  await releaseRouterLock();
  await appendLog("Quota router daemon stopped");
}

async function cmdMigratePolicy(write) {
  const { DEFAULT_POLICY_PATH, loadPolicy } = await import("./router.js");
  const { migrateLegacyPolicy, chainsEqual, isCatalogPolicy } = await import("./catalog.js");
  const { savePolicy } = await import("./catalog-cycle.js");
  const policyPath = process.env.QUOTA_ROUTER_POLICY || DEFAULT_POLICY_PATH;
  const legacy = await loadPolicy(policyPath);
  if (isCatalogPolicy(legacy)) {
    console.log("policy.json already has a models table; nothing to do.");
    return;
  }
  const { policy, mismatches } = migrateLegacyPolicy(legacy);
  const check = chainsEqual(legacy, policy);
  console.log(`Models: ${policy.models.length}, role groups: ${Object.keys(policy.roleGroups).length}, agents: ${policy.agents.length}`);
  for (const m of policy.models) console.log(`  rank ${m.rank}  ${m.provider.padEnd(6)} ${m.id}${m.groups ? ` (only for ${m.groups.join(", ")})` : ""}`);
  if (mismatches.length) console.log(`Kept explicit chains for: ${mismatches.join(", ")}`);
  if (!check.equal) {
    console.error(`Generated chains differ for: ${check.diffs.join(", ")}. Not writing.`);
    process.exit(1);
  }
  console.log("Every agent's generated fallback chain is identical to its current one.");
  if (!write) {
    console.log("Dry run only. Re-run with --write to save (a backup goes to config/backups/).");
    return;
  }
  await savePolicy(policy, policyPath);
  console.log(`Saved ${policyPath}`);
}

async function cmdTestAlert() {
  const { loadPolicy } = await import("./router.js");
  const { sendTestBoardAlert, boardAlertSettings } = await import("./board-alerts.js");
  const policy = await loadPolicy();
  const settings = boardAlertSettings(policy);
  const out = await sendTestBoardAlert({ policy });
  console.log(`Desktop: ${settings.desktop.enabled ? (out.desktop?.ok ? "sent" : `failed (${out.desktop?.error})`) : "off"}`);
  console.log(`Phone:   ${settings.phone.enabled ? (out.phone?.ok ? `sent to ntfy topic ${settings.phone.topic}` : `failed (${out.phone?.error})`) : "off"}`);
}

async function cmdBoardCheck() {
  const { loadPolicy } = await import("./router.js");
  const { fetchAttentionItems, boardAlertSettings } = await import("./board-alerts.js");
  const policy = await loadPolicy();
  const kinds = new Set(boardAlertSettings(policy).kinds);
  const items = await fetchAttentionItems(policy.paperclipBaseUrl, policy.companyId);
  const waiting = items.filter((it) => kinds.has(it.sourceKind));
  console.log(`${waiting.length} item(s) waiting on you in the Paperclip Inbox (${items.length} in the Inbox in all).`);
  for (const it of waiting) console.log(`- [${it.sourceKind}] ${it.agentName ?? ""}: ${it.title ?? it.issueTitle} (${it.issueIdentifier ?? "-"})`);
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
} else if (sub === "migrate-policy") {
  await cmdMigratePolicy(args.includes("--write"));
} else if (sub === "test-alert") {
  await cmdTestAlert();
} else if (sub === "board-check") {
  await cmdBoardCheck();
} else {
  console.error("Usage: node src/cli.js [status|once [--dry-run]|daemon|migrate-policy [--write]|test-alert|board-check]");
  process.exit(1);
}
