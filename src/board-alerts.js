/**
 * Board alerts: tell the person when something in Paperclip is waiting on
 * them (a question, approval or decision from an agent), with a Windows pop-up
 * on this PC and, optionally, a phone push through ntfy.
 *
 * Paperclip only shows these in the Inbox of its web page and can't push them
 * anywhere by itself, so a question can sit unseen for hours while the agents
 * that depend on it wait. The source is Paperclip's own Inbox feed
 * (GET /api/companies/:id/attention), the same list the Inbox badge counts.
 *
 * - Each Inbox item is announced once. If it is still waiting after
 *   `remindEveryMinutes`, it is announced again (0 turns reminders off).
 * - Several new items in one check become one notification.
 * - Never throws into the router: every failure is returned as an error string.
 */

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_BOARD_ALERT_STATE_PATH = path.join(os.homedir(), ".paperclip", "quota-router-board-alerts.json");

/** Inbox item kinds that ask the person for something. failed_run and productivity_review are left out: they are reports, not asks. */
export const DEFAULT_BOARD_ALERT_KINDS = [
  "issue_thread_interaction",
  "approval",
  "decision",
  "join_request",
  "review",
  "blocker_attention",
  "recovery_action",
  "budget_alert",
  "agent_error_alert",
];

export const DEFAULT_BOARD_ALERT_SETTINGS = {
  enabled: true,
  pollSeconds: 60,
  remindEveryMinutes: 60,
  kinds: DEFAULT_BOARD_ALERT_KINDS,
  desktop: { enabled: true },
  phone: { enabled: false, server: "https://ntfy.sh", topic: null, includeTitles: true },
};

export function boardAlertSettings(policy) {
  const raw = policy?.boardAlerts ?? {};
  return {
    ...DEFAULT_BOARD_ALERT_SETTINGS,
    ...raw,
    kinds: Array.isArray(raw.kinds) && raw.kinds.length ? raw.kinds : DEFAULT_BOARD_ALERT_KINDS,
    desktop: { ...DEFAULT_BOARD_ALERT_SETTINGS.desktop, ...(raw.desktop ?? {}) },
    phone: { ...DEFAULT_BOARD_ALERT_SETTINGS.phone, ...(raw.phone ?? {}) },
  };
}

/**
 * Flatten one Inbox card. The live feed nests what we need under `subject`
 * (the ask), `relatedIssue` (its task) and `requester` (the agent asking);
 * the history endpoint has the same facts as flat fields. Accept both.
 */
export function normalizeAttentionItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const subject = raw.subject ?? {};
  const issue = raw.relatedIssue ?? {};
  return {
    id: raw.id ?? null,
    sourceKind: raw.sourceKind ?? null,
    title: raw.title ?? subject.title ?? null,
    issueTitle: raw.issueTitle ?? issue.title ?? null,
    issueIdentifier: raw.issueIdentifier ?? issue.identifier ?? subject.identifier ?? null,
    agentName: raw.agentName ?? raw.originAgentName ?? (raw.requester?.kind === "agent" ? raw.requester.name : null) ?? null,
    href: raw.href ?? subject.href ?? issue.href ?? null,
  };
}

export async function fetchAttentionItems(baseUrl, companyId, fetchImpl = fetch) {
  const res = await fetchImpl(`${baseUrl}/api/companies/${companyId}/attention?limit=100`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Paperclip Inbox read failed: ${res.status}`);
  const body = await res.json();
  return (Array.isArray(body?.items) ? body.items : []).map(normalizeAttentionItem).filter(Boolean);
}

/**
 * Decide what to announce. Pure.
 * memory: { notified: { [itemId]: { firstAt, lastAt } } }
 * Returns { fresh: [items], reminders: [items], memory }.
 */
export function planBoardAlerts({ items, memory, settings, nowMs = Date.now() }) {
  const kinds = new Set(settings.kinds);
  const waiting = items.filter((it) => it && it.id && kinds.has(it.sourceKind));
  const prev = memory?.notified ?? {};
  const notified = {};
  const fresh = [];
  const reminders = [];
  const remindMs = Math.max(0, Number(settings.remindEveryMinutes) || 0) * 60_000;
  for (const it of waiting) {
    const seen = prev[it.id];
    if (!seen) {
      fresh.push(it);
      notified[it.id] = { firstAt: nowMs, lastAt: nowMs };
    } else if (remindMs > 0 && nowMs - seen.lastAt >= remindMs) {
      reminders.push(it);
      notified[it.id] = { firstAt: seen.firstAt, lastAt: nowMs };
    } else {
      notified[it.id] = seen;
    }
  }
  // Items no longer in the Inbox drop out of memory, so a new ask on the same thing is announced again.
  return { fresh, reminders, memory: { notified } };
}

function agoText(ms) {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

function itemLine(it, includeTitles) {
  const who = it.agentName ? `${it.agentName}: ` : "";
  const ref = it.issueIdentifier ? ` (${it.issueIdentifier})` : "";
  if (!includeTitles) return `${who}${it.issueIdentifier ?? "an item"} needs you`;
  const what = it.title || it.issueTitle || "needs your answer";
  return `${who}${what}${ref}`;
}

/** Build one notification for this check. Pure. */
export function formatBoardAlert({ fresh, reminders, memory, baseUrl, includeTitles = true, nowMs = Date.now() }) {
  const all = [...fresh, ...reminders];
  if (!all.length) return null;
  const n = all.length;
  let title;
  if (fresh.length && !reminders.length) {
    title = n === 1 ? "Paperclip: an agent is waiting on you" : `Paperclip: ${n} things are waiting on you`;
  } else if (!fresh.length) {
    const oldest = Math.min(...reminders.map((it) => memory.notified[it.id]?.firstAt ?? nowMs));
    title = n === 1 ? `Still waiting on you (${agoText(nowMs - oldest)})` : `${n} things still waiting on you`;
  } else {
    title = `Paperclip: ${n} things are waiting on you`;
  }
  const lines = all.slice(0, 3).map((it) => itemLine(it, includeTitles));
  if (n > 3) lines.push(`and ${n - 3} more in the Inbox`);
  const first = all[0];
  const url = first?.href ? `${baseUrl}${first.href.startsWith("/") ? "" : "/"}${first.href}` : `${baseUrl}/`;
  return { title, body: lines.join("\n"), url, count: n, ids: all.map((it) => it.id) };
}

function xmlEscape(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
}

/** PowerShell script that shows a Windows toast; clicking it opens `url`. */
export function windowsToastScript({ title, body, url }) {
  const lines = String(body).split("\n");
  const textNodes = [title, lines[0] ?? "", lines.slice(1).join("\n")]
    .filter((t, i) => i < 2 || t)
    .map((t) => `<text>${xmlEscape(t)}</text>`)
    .join("");
  const xml = `<toast activationType="protocol" launch="${xmlEscape(url)}" scenario="reminder"><visual><binding template="ToastGeneric">${textNodes}</binding></visual><actions><action content="Open Paperclip" activationType="protocol" arguments="${xmlEscape(url)}"/><action content="Dismiss" activationType="system" arguments="dismiss"/></actions><audio src="ms-winsoundevent:Notification.Reminder"/></toast>`;
  // PowerShell's own AppUserModelID is registered on every Windows install, so no setup is needed.
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
    "$doc = New-Object Windows.Data.Xml.Dom.XmlDocument",
    `$doc.LoadXml('${xml.replace(/'/g, "''")}')`,
    "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($doc))",
  ].join("\n");
}

export function showWindowsToast(note, { spawnImpl = spawn, platform = process.platform } = {}) {
  if (platform !== "win32") return Promise.resolve({ ok: false, error: "desktop alerts need Windows" });
  const script = windowsToastScript(note);
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const exe = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve) => {
    let stderr = "";
    let child;
    try {
      child = spawnImpl(exe, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
      });
    } catch (err) {
      resolve({ ok: false, error: err.message });
      return;
    }
    const timer = setTimeout(() => child.kill?.(), 20_000);
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? { ok: true } : { ok: false, error: stderr.trim().slice(0, 300) || `exit ${code}` });
    });
  });
}

export async function sendPhonePush(note, phone, fetchImpl = fetch) {
  if (!phone?.topic) return { ok: false, error: "no ntfy topic set" };
  const server = String(phone.server || "https://ntfy.sh").replace(/\/+$/, "");
  // Plain-ASCII headers: ntfy reads the title from a header, and non-ASCII header values are not portable.
  const asciiTitle = note.title.replace(/[^\x20-\x7e]/g, "-");
  const res = await fetchImpl(`${server}/${encodeURIComponent(phone.topic)}`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: { Title: asciiTitle, Priority: "high", Tags: "bell" },
    body: note.body,
  });
  return res.ok ? { ok: true } : { ok: false, error: `ntfy ${res.status}` };
}

async function readMemory(statePath) {
  try {
    return JSON.parse(await fs.readFile(statePath, "utf8"));
  } catch {
    return { notified: {} };
  }
}

async function writeMemory(statePath, memory) {
  const tmp = `${statePath}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(memory, null, 2), "utf8");
  await fs.rename(tmp, statePath);
}

/**
 * One check: read the Inbox, announce new or overdue items, remember them.
 * Returns { checked, announced, desktop, phone, error }.
 */
export async function runBoardAlertCheck({
  policy,
  statePath = DEFAULT_BOARD_ALERT_STATE_PATH,
  nowMs = Date.now(),
  deps = {},
}) {
  const settings = boardAlertSettings(policy);
  if (!settings.enabled) return { checked: false, announced: 0 };
  const baseUrl = policy.paperclipBaseUrl;
  const fetchItems = deps.fetchItems ?? ((b, c) => fetchAttentionItems(b, c));
  const toast = deps.showToast ?? showWindowsToast;
  const push = deps.sendPush ?? sendPhonePush;
  const items = await fetchItems(baseUrl, policy.companyId);
  const memory = await (deps.readMemory ?? readMemory)(statePath);
  const plan = planBoardAlerts({ items, memory, settings, nowMs });
  const note = formatBoardAlert({ ...plan, baseUrl, includeTitles: true, nowMs });
  const out = { checked: true, announced: note?.count ?? 0, waiting: Object.keys(plan.memory.notified).length };
  if (note) {
    if (settings.desktop.enabled) out.desktop = await toast(note).catch((err) => ({ ok: false, error: err.message }));
    if (settings.phone.enabled) {
      // The phone push leaves this PC (ntfy server), so its text can leave out titles.
      const phoneNote = settings.phone.includeTitles === false ? formatBoardAlert({ ...plan, baseUrl, includeTitles: false, nowMs }) : note;
      out.phone = await push(phoneNote, settings.phone).catch((err) => ({ ok: false, error: err.message }));
    }
    out.note = note;
  }
  await (deps.writeMemory ?? writeMemory)(statePath, plan.memory);
  return out;
}

/** A test notification through every enabled channel, ignoring memory. */
export async function sendTestBoardAlert({ policy, deps = {} }) {
  const settings = boardAlertSettings(policy);
  const note = {
    title: "Paperclip alerts are on",
    body: "This is a test. You'll get an alert like this when an agent is waiting on you.",
    url: `${policy.paperclipBaseUrl}/`,
    count: 1,
  };
  const out = {};
  if (settings.desktop.enabled) out.desktop = await (deps.showToast ?? showWindowsToast)(note);
  if (settings.phone.enabled) out.phone = await (deps.sendPush ?? sendPhonePush)(note, settings.phone).catch((err) => ({ ok: false, error: err.message }));
  return out;
}
