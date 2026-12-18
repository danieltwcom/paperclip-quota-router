import assert from "node:assert/strict";
import test from "node:test";

import {
  boardAlertSettings,
  fetchAttentionItems,
  normalizeAttentionItem,
  phonePushRequest,
  formatBoardAlert,
  planBoardAlerts,
  runBoardAlertCheck,
  sendPhonePush,
  showWindowsToast,
  windowsToastScript,
} from "../src/board-alerts.js";

const NOW = Date.parse("2026-12-18T04:01:35Z");
const MIN = 60_000;
const BASE = "http://localhost:3100";

const question = {
  id: "issue_thread_interaction:13c7",
  sourceKind: "issue_thread_interaction",
  agentName: "CEO",
  issueIdentifier: "DOU-1507",
  issueTitle: "W12B R7 rails - Decide whether delayed rail replay preserves gameplay",
  title: "R7 rails · What happens when replay history fills up",
  href: "/DOU/issues/DOU-1507#document-decision",
};
const approval = { id: "approval:1", sourceKind: "approval", agentName: "CTO", title: "Hire a code reviewer", href: "/DOU/approvals/1" };
const failedRun = { id: "failed_run:9", sourceKind: "failed_run", agentName: "QA Engineer", title: "Run failed" };

test("settings: defaults, and partial overrides keep the other defaults", () => {
  const s = boardAlertSettings({});
  assert.equal(s.enabled, true);
  assert.equal(s.desktop.enabled, true);
  assert.equal(s.phone.enabled, false);
  assert.ok(s.kinds.includes("issue_thread_interaction"));
  assert.ok(!s.kinds.includes("failed_run"), "failed runs are reports, not asks");
  const o = boardAlertSettings({ boardAlerts: { phone: { enabled: true, topic: "t" }, remindEveryMinutes: 0 } });
  assert.equal(o.phone.server, "https://ntfy.sh");
  assert.equal(o.phone.topic, "t");
  assert.equal(o.remindEveryMinutes, 0);
  assert.equal(o.desktop.enabled, true);
});

test("fetch: reads Paperclip's Inbox feed and flattens its nested cards", async () => {
  const feedCard = {
    id: "issue_thread_interaction:interaction:13c7",
    sourceKind: "issue_thread_interaction",
    subject: { kind: "interaction", id: "13c7", title: "R7 rails · What happens when replay history fills up", identifier: null, href: "/DOU/issues/DOU-1507#interaction-13c7" },
    relatedIssue: { kind: "issue", identifier: "DOU-1507", title: "W12B R7 rails - Decide", href: "/DOU/issues/DOU-1507" },
    originAgentName: "CEO",
    requester: { kind: "agent", id: "a1", name: "CEO" },
  };
  let url;
  const items = await fetchAttentionItems(BASE, "c1", async (u) => {
    url = u;
    return { ok: true, json: async () => ({ items: [feedCard, null] }) };
  });
  assert.equal(url, `${BASE}/api/companies/c1/attention?limit=100`);
  assert.deepEqual(items, [
    {
      id: feedCard.id,
      sourceKind: "issue_thread_interaction",
      title: "R7 rails · What happens when replay history fills up",
      issueTitle: "W12B R7 rails - Decide",
      issueIdentifier: "DOU-1507",
      agentName: "CEO",
      href: "/DOU/issues/DOU-1507#interaction-13c7",
    },
  ]);
  await assert.rejects(fetchAttentionItems(BASE, "c1", async () => ({ ok: false, status: 403 })), /403/);
  assert.equal(normalizeAttentionItem({ id: "x", sourceKind: "approval", requester: { kind: "user", name: "Dana" } }).agentName, null);
});

test("plan: a new question is announced once, then reminded after the interval", () => {
  const settings = boardAlertSettings({});
  const first = planBoardAlerts({ items: [question, failedRun], memory: {}, settings, nowMs: NOW });
  assert.deepEqual(first.fresh.map((i) => i.id), [question.id]);
  assert.equal(first.reminders.length, 0);
  assert.ok(!(failedRun.id in first.memory.notified), "kinds outside the list are ignored");

  const again = planBoardAlerts({ items: [question], memory: first.memory, settings, nowMs: NOW + 10 * MIN });
  assert.equal(again.fresh.length + again.reminders.length, 0, "no repeat within the hour");

  const later = planBoardAlerts({ items: [question], memory: again.memory, settings, nowMs: NOW + 61 * MIN });
  assert.deepEqual(later.reminders.map((i) => i.id), [question.id]);
  assert.equal(later.memory.notified[question.id].firstAt, NOW, "first-seen time is kept for the reminder text");
});

test("plan: reminders off, and an answered item is forgotten", () => {
  const settings = boardAlertSettings({ boardAlerts: { remindEveryMinutes: 0 } });
  const first = planBoardAlerts({ items: [question], memory: {}, settings, nowMs: NOW });
  const later = planBoardAlerts({ items: [question], memory: first.memory, settings, nowMs: NOW + 600 * MIN });
  assert.equal(later.reminders.length, 0);
  const gone = planBoardAlerts({ items: [], memory: later.memory, settings, nowMs: NOW + 601 * MIN });
  assert.deepEqual(gone.memory.notified, {});
});

test("format: one item names the agent, the question and the task, and links to it", () => {
  const note = formatBoardAlert({ fresh: [question], reminders: [], memory: { notified: {} }, baseUrl: BASE, nowMs: NOW });
  assert.equal(note.title, "Paperclip: an agent is waiting on you");
  assert.equal(note.body, "CEO: R7 rails · What happens when replay history fills up (DOU-1507)");
  assert.equal(note.url, `${BASE}/DOU/issues/DOU-1507#document-decision`);
  const bare = formatBoardAlert({ fresh: [question], reminders: [], memory: { notified: {} }, baseUrl: BASE, includeTitles: false, nowMs: NOW });
  assert.equal(bare.body, "CEO: DOU-1507 needs you");
});

test("format: several items become one notification; reminders say how long", () => {
  const many = [question, approval, { ...approval, id: "approval:2" }, { ...approval, id: "approval:3" }];
  const note = formatBoardAlert({ fresh: many, reminders: [], memory: { notified: {} }, baseUrl: BASE, nowMs: NOW });
  assert.equal(note.title, "Paperclip: 4 things are waiting on you");
  assert.equal(note.body.split("\n").length, 4);
  assert.match(note.body, /and 1 more in the Inbox/);
  const memory = { notified: { [question.id]: { firstAt: NOW - 125 * MIN, lastAt: NOW - 60 * MIN } } };
  const remind = formatBoardAlert({ fresh: [], reminders: [question], memory, baseUrl: BASE, nowMs: NOW });
  assert.equal(remind.title, "Still waiting on you (2 h 5 min)");
});

test("toast script escapes XML and PowerShell quotes", () => {
  const script = windowsToastScript({ title: `Tom's <test> & "more"`, body: "line1\nline2", url: "http://x/a?b=1&c=2" });
  assert.match(script, /Tom&apos;s &lt;test&gt; &amp; &quot;more&quot;/);
  const loadLine = script.split("\n").find((l) => l.startsWith("$doc.LoadXml("));
  const literal = loadLine.slice("$doc.LoadXml('".length, -"')".length);
  assert.ok(!literal.replace(/''/g, "").includes("'"), "no unescaped single quote inside the PowerShell string");
  assert.match(script, /launch="http:\/\/x\/a\?b=1&amp;c=2"/);
  assert.match(script, /<text>line1<\/text><text>line2<\/text>/);
});

test("toast: runs Windows PowerShell hidden with an encoded command; reports failures", async () => {
  const calls = [];
  const fakeSpawn = (exe, args, opts) => {
    calls.push({ exe, args, opts });
    const handlers = {};
    return {
      stderr: { on: () => {} },
      on: (ev, fn) => {
        handlers[ev] = fn;
        if (ev === "close") setImmediate(() => fn(0));
      },
      kill: () => {},
    };
  };
  const ok = await showWindowsToast({ title: "t", body: "b", url: "u" }, { spawnImpl: fakeSpawn, platform: "win32" });
  assert.deepEqual(ok, { ok: true });
  assert.match(calls[0].exe, /WindowsPowerShell\\v1\.0\\powershell\.exe$/);
  assert.ok(calls[0].args.includes("-EncodedCommand"));
  assert.equal(calls[0].opts.windowsHide, true);
  const off = await showWindowsToast({ title: "t", body: "b", url: "u" }, { spawnImpl: fakeSpawn, platform: "linux" });
  assert.equal(off.ok, false);
});

test("phone push: posts to the ntfy topic with an ASCII title", async () => {
  let req;
  const fakeFetch = async (url, init) => {
    req = { url, init };
    return { ok: true };
  };
  const out = await sendPhonePush({ title: "Still waiting · 2 h", body: "CEO: question" }, { server: "https://ntfy.sh/", topic: "dd-abc" }, fakeFetch);
  assert.deepEqual(out, { ok: true });
  assert.equal(req.url, "https://ntfy.sh/dd-abc");
  assert.equal(req.init.method, "POST");
  assert.equal(req.init.headers.Title, "Still waiting - 2 h");
  assert.equal(req.init.body, "CEO: question");
  assert.equal((await sendPhonePush({ title: "t", body: "b" }, { topic: null }, fakeFetch)).ok, false);
});

test("check: announces through both channels once, then stays quiet; memory is saved", async () => {
  const policy = {
    paperclipBaseUrl: BASE,
    companyId: "c1",
    boardAlerts: { phone: { enabled: true, topic: "dd-abc", includeTitles: false } },
  };
  let memory = { notified: {} };
  const toasts = [];
  const pushes = [];
  const deps = {
    fetchItems: async (base, company) => {
      assert.equal(base, BASE);
      assert.equal(company, "c1");
      return [question];
    },
    readMemory: async () => memory,
    writeMemory: async (_p, m) => {
      memory = m;
    },
    showToast: async (n) => {
      toasts.push(n);
      return { ok: true };
    },
    sendPush: async (n) => {
      pushes.push(n);
      return { ok: true };
    },
  };
  const first = await runBoardAlertCheck({ policy, nowMs: NOW, deps });
  assert.equal(first.announced, 1);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].body, /replay history/, "the PC pop-up always shows the question");
  assert.equal(pushes[0].body, "CEO: DOU-1507 needs you", "the phone text leaves titles out when asked");
  const second = await runBoardAlertCheck({ policy, nowMs: NOW + MIN, deps });
  assert.equal(second.announced, 0);
  assert.equal(toasts.length, 1);
  const off = await runBoardAlertCheck({ policy: { ...policy, boardAlerts: { enabled: false } }, nowMs: NOW, deps });
  assert.equal(off.checked, false);
});

test("check: a failed delivery does not throw", async () => {
  const policy = { paperclipBaseUrl: BASE, companyId: "c1", boardAlerts: { phone: { enabled: true, topic: "t" } } };
  const out = await runBoardAlertCheck({
    policy,
    nowMs: NOW,
    deps: {
      fetchItems: async () => [approval],
      readMemory: async () => ({}),
      writeMemory: async () => {},
      showToast: async () => ({ ok: false, error: "no desktop" }),
      sendPush: async () => {
        throw new Error("offline");
      },
    },
  });
  assert.equal(out.announced, 1);
  assert.deepEqual(out.phone, { ok: false, error: "offline" });
  assert.equal(out.desktop.ok, false);
});

test("links: each item gets its own button; past three, the last one opens the Inbox", () => {
  const one = formatBoardAlert({ fresh: [question], reminders: [], memory: { notified: {} }, baseUrl: BASE, nowMs: NOW });
  assert.deepEqual(one.links, [{ label: "Open DOU-1507", href: "/DOU/issues/DOU-1507#document-decision" }]);
  const items = [question, ...[1, 2, 3].map((i) => ({ ...question, id: `q${i}`, issueIdentifier: `DOU-${i}`, href: `/DOU/issues/DOU-${i}` }))];
  const many = formatBoardAlert({ fresh: items, reminders: [], memory: { notified: {} }, baseUrl: BASE, nowMs: NOW });
  assert.deepEqual(many.links.map((l) => l.label), ["Open DOU-1507", "Open DOU-1", "Open Inbox"]);
  assert.equal(many.links[2].href, "/DOU/inbox");
  const noHref = formatBoardAlert({ fresh: [{ ...approval, href: null }], reminders: [], memory: { notified: {} }, baseUrl: BASE, nowMs: NOW });
  assert.equal(noHref.url, `${BASE}/`);
});

test("toast: clicking opens the first item; each button opens its own item", () => {
  const note = formatBoardAlert({ fresh: [question, approval], reminders: [], memory: { notified: {} }, baseUrl: BASE, nowMs: NOW });
  const script = windowsToastScript({ ...note, baseUrl: BASE });
  assert.match(script, /launch="http:\/\/localhost:3100\/DOU\/issues\/DOU-1507#document-decision"/);
  assert.match(script, /<action content="Open DOU-1507" activationType="protocol" arguments="http:\/\/localhost:3100\/DOU\/issues\/DOU-1507#document-decision"\/>/);
  assert.match(script, /<action content="Open item" activationType="protocol" arguments="http:\/\/localhost:3100\/DOU\/approvals\/1"\/>/);
});

test("phone: links only when a reachable address is set", () => {
  const note = formatBoardAlert({ fresh: [question, approval], reminders: [], memory: { notified: {} }, baseUrl: BASE, nowMs: NOW });
  const plain = phonePushRequest(note, { topic: "t" });
  assert.equal(plain.headers.Click, undefined, "127.0.0.1 would open the phone itself");
  const linked = phonePushRequest(note, { topic: "t", linkBaseUrl: "https://pc.tailnet.ts.net/" });
  assert.equal(linked.headers.Click, "https://pc.tailnet.ts.net/DOU/issues/DOU-1507#document-decision");
  assert.equal(
    linked.headers.Actions,
    "view, Open DOU-1507, https://pc.tailnet.ts.net/DOU/issues/DOU-1507#document-decision; view, Open item, https://pc.tailnet.ts.net/DOU/approvals/1",
  );
});
