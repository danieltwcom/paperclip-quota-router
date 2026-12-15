/**
 * Router alerts as Paperclip tasks, so they show up in your Inbox instead of
 * only on the dashboard and in the log.
 *
 * - Condition alerts (login failing, all pools exhausted, suggestions waiting,
 *   Claude sign-in expiring, Claude usage unreadable) open one task while the
 *   condition lasts and are closed automatically when it clears.
 * - Event alerts (automatic rollback, auto-added agent) open one task each.
 * - Tasks are assigned to a person (the board user by default), never to an
 *   agent, so no agent is woken by them. If you close a condition task while it
 *   is still true, it stays closed for 24 hours.
 */

export const ALERT_ORIGIN_KIND = "plugin:doubledlab.quota-router";
const DAY = 24 * 3600_000;
const CLOSED = new Set(["done", "cancelled"]);

export const DEFAULT_ALERT_SETTINGS = {
  enabled: true,
  assigneeUserId: null, // null: the company's default responsible user
  signInWarnDays: 7,
  claudeUnreadableHours: 3,
};

export function alertSettings(policy) {
  return { ...DEFAULT_ALERT_SETTINGS, ...(policy?.alerts ?? {}) };
}

function bucketProvider(bucket) {
  return bucket.startsWith("claude") ? "claude" : bucket;
}

const PROVIDER_NAMES = { claude: "Claude", codex: "Codex", gemini: "Gemini (Antigravity)" };

/** Work out which alerts are active right now. Pure. */
export function computeAlerts({ policy, quotas = {}, decisions = [], catalog = null, claudeProbe = null, nowMs = Date.now(), settings = alertSettings(policy) }) {
  const alerts = [];

  // Login failures, one alert per provider.
  const authByProvider = new Map();
  for (const [bucket, q] of Object.entries(quotas)) {
    const info = q?.reactiveInfo;
    if (info?.kind !== "auth") continue;
    const p = bucketProvider(bucket);
    if (!authByProvider.has(p)) authByProvider.set(p, info);
  }
  for (const [p, info] of authByProvider) {
    alerts.push({
      key: `auth:${p}`,
      kind: "condition",
      priority: "high",
      title: `Quota Router: ${PROVIDER_NAMES[p] ?? p} login failing`,
      body: [
        `${info.count} recent runs failed with a login error (last: \`${info.errorCode}\` on ${info.agentName}).`,
        "",
        `The router has moved agents off ${PROVIDER_NAMES[p] ?? p} until it recovers. If it keeps failing, sign in again on this PC:`,
        p === "codex" ? "`codex login`" : p === "claude" ? "`claude auth login`" : "`agy login`",
        "",
        "This task closes itself when runs stop failing.",
      ].join("\n"),
    });
  }

  // Agents with nowhere to go.
  const stuck = decisions.filter((d) => typeof d.reason === "string" && d.reason.startsWith("all pools exhausted"));
  if (stuck.length) {
    alerts.push({
      key: "exhausted",
      kind: "condition",
      priority: "high",
      title: `Quota Router: ${stuck.length} agent(s) have no model with quota left`,
      body: `Every model in these agents' fallback chains is at its limit or unavailable, so they stay where they are:\n\n${stuck
        .map((d) => `- ${d.name}`)
        .join("\n")}\n\nThey move as soon as a subscription resets. This task closes itself then.`,
    });
  }

  // Model suggestions waiting for approval.
  const pending = (catalog?.suggestions ?? []).filter((s) => s.status === "pending");
  if (pending.length) {
    alerts.push({
      key: "suggestions",
      kind: "condition",
      priority: "medium",
      title: `Quota Router: ${pending.length} model suggestion${pending.length === 1 ? "" : "s"} waiting for approval`,
      body: `${pending.map((s) => `- ${s.summary || "Suggested change"}${s.valid ? "" : " (blocked by a rule)"}`).join("\n")}\n\nReview them on the dashboard: Quota Router card → **Models**. This task closes itself once none are waiting.`,
    });
  }

  // Claude sign-in about to expire.
  const signInMs = Date.parse(claudeProbe?.refreshTokenExpiresAt ?? "");
  if (Number.isFinite(signInMs) && signInMs - nowMs <= settings.signInWarnDays * DAY) {
    const days = Math.max(0, Math.ceil((signInMs - nowMs) / DAY));
    alerts.push({
      key: "signin:claude",
      kind: "condition",
      priority: signInMs <= nowMs ? "high" : "medium",
      title: signInMs <= nowMs ? "Quota Router: Claude sign-in has expired" : `Quota Router: Claude sign-in expires in ${days} day${days === 1 ? "" : "s"}`,
      body: "Run `claude auth login` on this PC to renew it. Until then the router can't read Claude usage and Claude agents may fail to start. This task closes itself after you sign in.",
    });
  }

  // Claude usage unreadable for a long time.
  const lastGood = Date.parse(claudeProbe?.lastGood?.at ?? "");
  if (claudeProbe && (!Number.isFinite(lastGood) || nowMs - lastGood > settings.claudeUnreadableHours * 3600_000) && claudeProbe.lastAttemptAt) {
    alerts.push({
      key: "claude-unreadable",
      kind: "condition",
      priority: "medium",
      title: "Quota Router: can't read Claude usage",
      body: `The last successful Claude usage reading was ${Number.isFinite(lastGood) ? new Date(lastGood).toISOString() : "never"}. Last error: \`${claudeProbe.lastError ?? "unknown"}\`. While it's unreadable the router keeps Claude agents where they are. This task closes itself once a reading succeeds.`,
    });
  }

  // Events from the last 24 hours.
  for (const e of catalog?.audit ?? []) {
    const at = Date.parse(e.at ?? "");
    if (!Number.isFinite(at) || nowMs - at > DAY) continue;
    if (e.kind === "rollback" && e.by === "router") {
      alerts.push({
        key: `rollback:${e.id}`,
        kind: "event",
        priority: "high",
        title: "Quota Router: a model change was rolled back",
        body: `${e.summary}\n\nReason: ${e.reason ?? "failures after the change"}. The new model is on hold; see the Models tab for details.`,
      });
    }
  }
  for (const a of policy?.agents ?? []) {
    const at = Date.parse(a.autoAdded ?? "");
    if (!Number.isFinite(at) || nowMs - at > DAY) continue;
    alerts.push({
      key: `enroll:${a.id}`,
      kind: "event",
      priority: "low",
      title: `Quota Router: auto-added ${a.name}`,
      body: `${a.name} was not in the router's policy, so it was added to **${a.roleGroup}**${a.pin ? `, keeping its current model ${a.pin}` : ""}. Review or change its group in the Models tab.`,
    });
  }
  return alerts;
}

/**
 * Make Paperclip tasks match the active alerts.
 * issues: the plugin SDK issues client (list/create/update/createComment).
 * Returns { created: [keys], closed: [keys] }.
 */
export async function syncAlertIssues({ issues, companyId, alerts, assigneeUserId, nowMs = Date.now() }) {
  const existing = await issues.list({ companyId, originKind: ALERT_ORIGIN_KIND, limit: 200 });
  const byKey = new Map();
  for (const issue of existing ?? []) {
    if (!issue?.originId) continue;
    if (!byKey.has(issue.originId)) byKey.set(issue.originId, []);
    byKey.get(issue.originId).push(issue);
  }
  const created = [];
  const closed = [];
  const activeKeys = new Set(alerts.map((a) => a.key));

  for (const alert of alerts) {
    const mine = byKey.get(alert.key) ?? [];
    const open = mine.find((i) => !CLOSED.has(i.status));
    if (open) continue;
    if (alert.kind === "event" && mine.length > 0) continue;
    const recentlyClosed = mine.some((i) => {
      const t = Date.parse(i.completedAt ?? i.updatedAt ?? "");
      return Number.isFinite(t) && nowMs - t < DAY;
    });
    if (recentlyClosed) continue;
    await issues.create({
      companyId,
      title: alert.title,
      description: alert.body,
      status: "todo",
      priority: alert.priority,
      originKind: ALERT_ORIGIN_KIND,
      originId: alert.key,
      ...(assigneeUserId ? { assigneeUserId } : {}),
    });
    created.push(alert.key);
  }

  for (const [key, list] of byKey) {
    if (activeKeys.has(key) || key.startsWith("rollback:") || key.startsWith("enroll:")) continue;
    for (const issue of list) {
      if (CLOSED.has(issue.status)) continue;
      await issues.createComment?.(issue.id, "Resolved: the router no longer sees this problem.", companyId);
      await issues.update(issue.id, { status: "done" }, companyId);
      closed.push(key);
    }
  }
  return { created, closed };
}
