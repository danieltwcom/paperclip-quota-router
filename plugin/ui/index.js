import React, { useCallback, useEffect, useRef, useState } from "react";
import { useHostLocation, useHostNavigation, usePluginAction, usePluginData, usePluginToast } from "@paperclipai/plugin-sdk/ui";

const h = React.createElement;

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

const MUTED = "var(--muted-foreground, #8b8f98)";
const BORDER = "var(--border, rgba(128,128,128,0.22))";
const SUBTLE_BG = "var(--muted, rgba(128,128,128,0.08))";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

const TONES = {
  ok: { fg: "#10b981", bg: "rgba(16, 185, 129, 0.14)", border: "rgba(16, 185, 129, 0.35)" },
  warn: { fg: "#f59e0b", bg: "rgba(245, 158, 11, 0.14)", border: "rgba(245, 158, 11, 0.35)" },
  error: { fg: "#ef4444", bg: "rgba(239, 68, 68, 0.14)", border: "rgba(239, 68, 68, 0.35)" },
  info: { fg: "#60a5fa", bg: "rgba(59, 130, 246, 0.12)", border: "rgba(59, 130, 246, 0.35)" },
  muted: { fg: MUTED, bg: SUBTLE_BG, border: BORDER },
};

function parseMs(iso) {
  const ms = typeof iso === "string" ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function formatDuration(ms) {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  if (totalMin < 1) return "<1m";
  if (totalMin < 60) return `${totalMin}m`;
  const hr = Math.floor(totalMin / 60);
  if (hr < 24) return `${hr}h ${totalMin % 60}m`;
  return `${Math.floor(hr / 24)}d ${hr % 24}h`;
}

function formatAgo(iso, now) {
  const ms = parseMs(iso);
  if (ms === null) return "never";
  const diff = now - ms;
  if (diff < 10_000) return "just now";
  if (diff < 60_000) return `${Math.round(diff / 1000)}s ago`;
  return `${formatDuration(diff)} ago`;
}

function formatIn(iso, now) {
  const ms = parseMs(iso);
  if (ms === null) return null;
  return ms <= now ? "now" : `in ${formatDuration(ms - now)}`;
}

function formatLocal(iso) {
  const ms = parseMs(iso);
  if (ms === null) return "";
  return new Date(ms).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatPct(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

function shortAdapter(adapterType) {
  if (adapterType === "agy_local") return "gemini";
  if (adapterType === "codex_local") return "codex";
  if (adapterType === "claude_local") return "claude";
  return adapterType || "—";
}

/** Model names already name their provider (claude-*, gemini-*, gpt-*); only prefix ones that don't. */
function modelRef(adapterType, model) {
  if (!model) return "—";
  const short = shortAdapter(adapterType);
  return /^(claude|gemini|gpt|o\d)/i.test(model) ? model : `${short}/${model}`;
}

function prettyReason(reason) {
  return typeof reason === "string" ? reason.replace(/->/g, "→") : reason;
}

function toneForPct(pct, thresholds) {
  if (typeof pct !== "number") return "muted";
  if (pct >= (thresholds?.hardPct ?? 93)) return "error";
  if (pct >= (thresholds?.softPct ?? 80)) return "warn";
  return "ok";
}

// ---------------------------------------------------------------------------
// Small presentational pieces
// ---------------------------------------------------------------------------

function Badge({ tone = "muted", title, children }) {
  const c = TONES[tone] || TONES.muted;
  return h(
    "span",
    {
      title,
      style: {
        display: "inline-flex",
        alignItems: "center",
        padding: "1px 7px",
        borderRadius: "999px",
        fontSize: "11px",
        fontWeight: 600,
        lineHeight: 1.5,
        color: c.fg,
        backgroundColor: c.bg,
        border: `1px solid ${c.border}`,
        whiteSpace: "nowrap",
      },
    },
    children,
  );
}

function Button({ variant = "default", disabled, onClick, children, title }) {
  const primary = variant === "primary";
  return h(
    "button",
    {
      type: "button",
      title,
      disabled,
      onClick,
      style: {
        padding: "4px 10px",
        fontSize: "12px",
        fontWeight: 500,
        borderRadius: "6px",
        border: primary ? "1px solid transparent" : `1px solid ${BORDER}`,
        backgroundColor: primary ? "var(--primary, #18181b)" : "transparent",
        color: primary ? "var(--primary-foreground, #ffffff)" : "var(--foreground, inherit)",
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.55 : 1,
        lineHeight: 1.4,
        whiteSpace: "nowrap",
      },
    },
    children,
  );
}

function SectionTitle({ children, right }) {
  return h(
    "div",
    {
      style: {
        display: "flex",
        alignItems: "baseline",
        justifyContent: "space-between",
        gap: "8px",
        fontSize: "11px",
        fontWeight: 600,
        textTransform: "uppercase",
        letterSpacing: "0.04em",
        color: MUTED,
      },
    },
    h("span", null, children),
    right ? h("span", { style: { textTransform: "none", letterSpacing: 0, fontWeight: 500 } }, right) : null,
  );
}

function Panel({ children, style }) {
  return h(
    "div",
    {
      style: {
        border: `1px solid ${BORDER}`,
        borderRadius: "8px",
        padding: "10px 12px",
        display: "grid",
        gap: "8px",
        alignContent: "start",
        minWidth: 0,
        ...style,
      },
    },
    children,
  );
}

function Muted({ children, title, style }) {
  return h(
    "div",
    { title, style: { fontSize: "11px", lineHeight: 1.45, color: MUTED, overflowWrap: "anywhere", ...style } },
    children,
  );
}

function Mono({ children, title }) {
  return h(
    "span",
    { title, style: { fontFamily: MONO, fontSize: "11px", overflowWrap: "anywhere" } },
    children,
  );
}

function StatusDot({ status }) {
  const color =
    status === "running" ? "#60a5fa" : status === "idle" ? "#10b981" : status === "error" ? "#ef4444" : "#8b8f98";
  return h("span", {
    title: status,
    style: { display: "inline-block", width: "7px", height: "7px", borderRadius: "50%", backgroundColor: color, flex: "none" },
  });
}

// ---------------------------------------------------------------------------
// Quota cards
// ---------------------------------------------------------------------------

function WindowRow({ w, thresholds, now }) {
  const tone = w.idle ? "muted" : toneForPct(w.usedPct, thresholds);
  const pct = typeof w.usedPct === "number" ? Math.max(0, Math.min(100, w.usedPct)) : 0;
  const eta = w.idle ? "not started" : formatIn(w.resetAt, now);
  return h(
    "div",
    {
      title: w.resetAt ? `${w.key} window resets ${formatLocal(w.resetAt)}` : undefined,
      style: {
        display: "grid",
        gridTemplateColumns: "22px minmax(40px, 1fr) 46px 64px",
        alignItems: "center",
        gap: "8px",
        fontSize: "11px",
        fontVariantNumeric: "tabular-nums",
      },
    },
    h("span", { style: { color: MUTED, fontWeight: 600 } }, w.key),
    h(
      "div",
      { style: { height: "6px", borderRadius: "999px", backgroundColor: SUBTLE_BG, overflow: "hidden" } },
      h("div", {
        style: {
          width: `${pct}%`,
          height: "100%",
          borderRadius: "999px",
          backgroundColor: TONES[tone].fg,
          transition: "width 200ms ease",
        },
      }),
    ),
    h(
      "span",
      { style: { textAlign: "right", fontWeight: 600, color: w.idle ? MUTED : TONES[tone].fg } },
      w.idle ? "0%" : formatPct(w.usedPct),
    ),
    h("span", { style: { textAlign: "right", color: MUTED, whiteSpace: "nowrap" } }, eta ?? ""),
  );
}

function Sparkline({ points, tone }) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const w = 120;
  const hgt = 22;
  const t0 = points[0][0];
  const t1 = points.at(-1)[0];
  const span = Math.max(1, t1 - t0);
  const d = points
    .map(([t, p], i) => `${i === 0 ? "M" : "L"}${(((t - t0) / span) * w).toFixed(1)},${(hgt - (Math.max(0, Math.min(100, p)) / 100) * hgt).toFixed(1)}`)
    .join(" ");
  return h(
    "svg",
    { width: w, height: hgt, viewBox: `0 0 ${w} ${hgt}`, style: { display: "block", overflow: "visible" }, "aria-label": "usage over the last 24 hours" },
    h("line", { x1: 0, x2: w, y1: hgt * (1 - 0.93), y2: hgt * (1 - 0.93), stroke: TONES.error.border, strokeDasharray: "2 3", strokeWidth: 1 }),
    h("path", { d, fill: "none", stroke: TONES[tone]?.fg ?? MUTED, strokeWidth: 1.5, strokeLinejoin: "round" }),
  );
}

function forecastLine(f, now) {
  if (!f) return null;
  if (f.soon) {
    return { tone: "warn", text: `At this rate it hits the limit ${formatIn(f.hitsHardAt, now)}; agents are moving to peers now` };
  }
  if (f.hitsHardAt && f.beforeReset) return `At this rate: limit ${formatIn(f.hitsHardAt, now)} (+${f.ratePerHour.toFixed(1)}%/h)`;
  if (f.ratePerHour >= 0.2) return `At this rate: no limit before reset (+${f.ratePerHour.toFixed(1)}%/h)`;
  return "Usage is flat";
}

function quotaFooterLines(q, claudeProbe, now) {
  const lines = [];
  const fl = forecastLine(q.forecast, now);
  if (fl) lines.push(fl);
  const d = q.details || {};
  if (q.key === "gemini" && Array.isArray(d.pools)) {
    for (const pool of d.pools) {
      const worst = Math.max(0, ...pool.windows.map((w) => w.usedPct ?? 0));
      lines.push(`${pool.name} pool: ${formatPct(worst)} used`);
    }
  }
  if (q.key === "codex") {
    const keys = q.windows.map((w) => w.key);
    if (keys.length === 1 && keys[0] === "7d") lines.push("Weekly limit only on this plan (no 5h window)");
    if (Array.isArray(d.models) && d.models.length > 0) {
      const blocked = d.models.filter((m) => m.available === false);
      lines.push(
        blocked.length > 0
          ? `Blocked: ${blocked.map((m) => `${m.id}${m.availableAt ? ` (back ${formatIn(m.availableAt, now)})` : ""}`).join(", ")}`
          : `Models available: ${d.models.map((m) => m.id).join(", ")}`,
      );
    }
    if (d.credits) {
      lines.push(d.credits.unlimited ? "Credits: unlimited" : `Credits: ${d.credits.hasCredits ? d.credits.balance : "none"}`);
    }
  }
  if (q.key === "claude_all") {
    if (Array.isArray(d.breakdown) && d.breakdown.length > 0) {
      lines.push(`Used by: ${d.breakdown.map((r) => `${r.name} ${formatPct(r.pctOfLimit)}`).join(" · ")}`);
    }
    const otherScoped = (d.scoped || []).filter((s) => !/fable/i.test(s.name));
    for (const s of otherScoped) lines.push(`${s.name} limit: ${formatPct(s.usedPct)}`);
    if (d.extraUsageEnabled !== null && d.extraUsageEnabled !== undefined) {
      lines.push(`Extra usage: ${d.extraUsageEnabled ? "on" : "off"}`);
    }
  }
  if (q.key === "claude_fable" && typeof q.cappedByAllPct === "number") {
    lines.push(`Also limited by Claude all-models (${formatPct(q.cappedByAllPct)})`);
  }
  if ((q.key === "claude_all" || q.key === "claude_fable") && claudeProbe) {
    const p = claudeProbe;
    if (p.backoffUntil) {
      lines.push({ tone: "warn", text: `Rate-limited by Anthropic, next check ${formatIn(p.backoffUntil, now)}` });
    } else if (q.key === "claude_all") {
      const read = p.lastReadingAt ? `Read ${formatAgo(p.lastReadingAt, now)}` : "No reading yet";
      const next = p.nextCheckAt ? ` · next check ${formatIn(p.nextCheckAt, now)}` : "";
      lines.push(`${read}${next}`);
    }
    if (q.key === "claude_all" && p.renewError) {
      lines.push({ tone: "error", text: `Token renewal failed: ${p.renewError}` });
    }
    const signInMs = parseMs(p.signInExpiresAt);
    if (q.key === "claude_all" && signInMs !== null && signInMs - now < 14 * 24 * 3600_000) {
      lines.push({
        tone: signInMs - now < 7 * 24 * 3600_000 ? "error" : "warn",
        text: `Claude sign-in expires ${formatIn(p.signInExpiresAt, now)}: run "claude auth login"`,
      });
    }
  }
  if (q.reactiveExhausted) {
    lines.push({
      tone: "error",
      text:
        q.reactiveKind === "auth"
          ? `Login failing (${q.reactiveCode || "auth error"}, ${q.reactiveAgent || "agent"}); agents moved off until it recovers. Sign in again if it persists.`
          : `Run hit a quota limit (${q.reactiveAgent || "agent"}); cooling down`,
    });
  }
  return lines;
}

function QuotaCard({ q, thresholds, claudeProbe, now }) {
  const tone = q.ok ? (q.reactiveExhausted ? "error" : toneForPct(q.worstUsedPct, thresholds)) : "error";
  const windows = q.windows && q.windows.length > 0
    ? q.windows
    : [
        typeof q.fiveHourUsedPct === "number" && { key: "5h", usedPct: q.fiveHourUsedPct, resetAt: null },
        typeof q.weeklyUsedPct === "number" && { key: "7d", usedPct: q.weeklyUsedPct, resetAt: q.resetAt },
      ].filter(Boolean);
  const footer = q.ok ? quotaFooterLines(q, claudeProbe, now) : [];

  return h(
    Panel,
    { style: { gap: "7px" } },
    h(
      "div",
      { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", minWidth: 0 } },
      h(
        "div",
        { style: { display: "flex", alignItems: "baseline", gap: "6px", minWidth: 0, flexWrap: "wrap" } },
        h("span", { style: { fontSize: "13px", fontWeight: 600 } }, q.label),
        q.sublabel && h("span", { style: { fontSize: "11px", color: MUTED } }, q.sublabel),
        q.planType && h(Badge, { tone: "muted" }, q.planType),
      ),
      h(
        "span",
        { style: { fontSize: "13px", fontWeight: 700, color: TONES[tone].fg, fontVariantNumeric: "tabular-nums" } },
        q.ok ? formatPct(q.worstUsedPct) : "Error",
      ),
    ),
    q.ok
      ? windows.length > 0
        ? h("div", { style: { display: "grid", gap: "5px" } }, windows.map((w) => h(WindowRow, { key: w.key, w, thresholds, now })))
        : h(Muted, null, "No usage windows reported")
      : h(Muted, { style: { color: TONES.error.fg } }, q.error || "Usage check failed"),
    q.ok && Array.isArray(q.history) && q.history.length > 1 &&
      h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: "8px" }, title: "Usage over the last 24 hours (dashed line: limit)" },
        h(Sparkline, { points: q.history, tone: q.forecast?.soon ? "warn" : tone }),
        h("span", { style: { fontSize: "11px", color: MUTED } }, "last 24 h"),
      ),
    footer.length > 0 &&
      h(
        "div",
        { style: { display: "grid", gap: "2px", borderTop: `1px solid ${BORDER}`, paddingTop: "6px" } },
        footer.map((line, i) =>
          typeof line === "string"
            ? h(Muted, { key: i }, line)
            : h(Muted, { key: i, style: { color: TONES[line.tone]?.fg ?? MUTED } }, line.text),
        ),
      ),
  );
}

// ---------------------------------------------------------------------------
// Agent rows
// ---------------------------------------------------------------------------

function routeBadge(a) {
  if (a.missing) return h(Badge, { tone: "error" }, "missing");
  if (a.isDowngrade) return h(Badge, { tone: "error" }, `Downgrade · R${a.qualityRank ?? "?"}`);
  if (a.isFailover) return h(Badge, { tone: "warn" }, `Failover · R${a.qualityRank ?? "?"}`);
  return h(Badge, { tone: "ok" }, "Peak");
}

const TIER_HELP = {
  critical: "Critical: keeps its best model under pressure; leaves only at the hard limit",
  standard: "Standard: normal routing",
  flexible: "Flexible: gives way early (pool treated as full at 80%) so critical roles keep top models",
};

const STEP_LOOK = {
  using: ["ok", "using"],
  target: ["info", "moving here"],
  full: ["error", "full"],
  unknown: ["warn", "can't read"],
  early: ["warn", "skipped early"],
  waiting: ["info", "waiting to return"],
  passed: ["muted", "usable"],
  later: ["muted", "next if needed"],
};

/** "Why this model?": the agent's chain, step by step, with live usage. */
export function WhyThisModel({ why }) {
  if (!why?.steps?.length) return null;
  return h(
    "details",
    null,
    h("summary", { style: { fontSize: "11px", color: MUTED, cursor: "pointer" } }, "Why this model?"),
    h(
      "div",
      { style: { display: "grid", gap: "3px", padding: "4px 0 2px 10px" } },
      h(Muted, null, "It tries these in order and takes the first one that is usable:"),
      why.steps.map((st, i) => {
        const [tone, label] = STEP_LOOK[st.state] ?? ["muted", st.state];
        return h(
          "div",
          { key: `${st.model}-${i}`, style: { display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "6px", fontSize: "11px" } },
          h("span", { style: { color: MUTED, width: "16px", flex: "none" } }, `${i + 1}.`),
          h(Badge, { tone }, label),
          h(Mono, null, st.model),
          h("span", { style: { color: MUTED } }, `rank ${st.rank}`),
          st.text && h("span", null, st.text),
          st.forecast && !/on track/.test(st.text ?? "") && h("span", { style: { color: MUTED } }, `· ${st.forecast}`),
        );
      }),
    ),
  );
}

function AgentRow({ a, showReason = true, onSetPriority = null, busy = false }) {
  const moved = a.isFailover || a.isDowngrade;
  return h(
    "div",
    {
      style: {
        display: "grid",
        gap: "3px",
        padding: "7px 0",
        borderBottom: `1px solid ${BORDER}`,
        minWidth: 0,
      },
    },
    h(
      "div",
      { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", minWidth: 0 } },
      h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: "6px", minWidth: 0 } },
        h(StatusDot, { status: a.status }),
        h(
          "span",
          {
            title: a.name,
            style: { fontSize: "12px", fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
          },
          a.name,
        ),
        a.deferred && h(Badge, { tone: "info", title: "Running now; the switch waits until it is idle" }, "waiting for idle"),
        a.autoAdded && h(Badge, { tone: "warn", title: "Added by the router; review it in the Models tab" }, "auto-added"),
        !onSetPriority && a.priority === "critical" && h(Badge, { tone: "info", title: TIER_HELP.critical }, "critical"),
        !onSetPriority && a.priority === "flexible" && h(Badge, { tone: "muted", title: TIER_HELP.flexible }, "flexible"),
      ),
      h(
        "span",
        { style: { display: "inline-flex", alignItems: "center", gap: "6px", flex: "none" } },
        onSetPriority &&
          h(
            "span",
            { title: TIER_HELP[a.priority ?? "standard"] },
            h(Select, {
              value: a.priority ?? "standard",
              disabled: busy,
              onChange: (v) => onSetPriority(a.id, v),
              options: [
                ["critical", "Critical"],
                ["standard", "Standard"],
                ["flexible", "Flexible"],
              ],
            }),
          ),
        routeBadge(a),
      ),
    ),
    !a.missing &&
      h(
        "div",
        { style: { color: MUTED } },
        moved && a.primaryModel
          ? h(Mono, null, `${modelRef(a.primaryAdapter, a.primaryModel)} → ${modelRef(a.adapterType, a.model)}`)
          : h(Mono, null, modelRef(a.adapterType, a.model)),
        a.effort ? h("span", { style: { fontSize: "11px" } }, ` · effort ${a.effort}`) : null,
      ),
    showReason && a.reason && !/^(peak quality active|On its first choice, [^ ]+\.)$/i.test(a.reason) && h(Muted, null, prettyReason(a.reason)),
    showReason && a.why?.nextModel && !a.deferred && h(Muted, { style: { color: TONES.info.fg } }, `Moves to ${a.why.nextModel} at the next check.`),
    showReason && h(WhyThisModel, { why: a.why }),
  );
}

// ---------------------------------------------------------------------------
// Models tab: ranking table, AI suggestions, rollout, history
// ---------------------------------------------------------------------------

const PROVIDER_LABELS = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

function describeChange(c) {
  if (c.op === "set_group_order") return `${c.group}, rank ${c.rank}: try ${c.providers.map((p) => PROVIDER_LABELS[p] ?? p).join(" → ")}`;
  if (c.op === "add") return `Add ${c.model} (${PROVIDER_LABELS[c.provider] ?? c.provider}) at rank ${c.rank}`;
  if (c.op === "rerank") return `Move ${c.model} to rank ${c.rank}`;
  if (c.op === "retire") return `Retire ${c.model}`;
  if (c.op === "hold") return `Put ${c.model} on hold`;
  if (c.op === "activate") return `Re-activate ${c.model}`;
  return `${c.op} ${c.model ?? ""}`;
}

function Select({ value, onChange, options, disabled }) {
  return h(
    "select",
    {
      value,
      disabled,
      onChange: (e) => onChange(e.target.value),
      style: {
        fontSize: "12px",
        padding: "3px 6px",
        borderRadius: "6px",
        border: `1px solid ${BORDER}`,
        backgroundColor: "transparent",
        color: "var(--foreground, inherit)",
      },
    },
    options.map(([v, label]) => h("option", { key: v, value: v }, label)),
  );
}

const ADVISOR_PROVIDER_LABELS = { codex: "Codex (ChatGPT)", claude: "Claude", gemini: "Gemini (Antigravity)" };

/** Pick the model the AI analysis runs on, from the models available on this PC. */
function AdvisorModelPicker({ s, busy, act }) {
  const current = `${s.advisorProvider ?? "codex"}|${s.advisorModel}`;
  const groups = Object.entries(s.available ?? {}).filter(([p, ids]) => ADVISOR_PROVIDER_LABELS[p] && Array.isArray(ids) && ids.length);
  const known = groups.some(([p, ids]) => p === (s.advisorProvider ?? "codex") && ids.includes(s.advisorModel));
  return h(
    "span",
    { style: { display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px" } },
    "AI model",
    h(
      "select",
      {
        value: current,
        disabled: Boolean(busy),
        title: "The analysis uses this model's subscription quota",
        onChange: (e) => {
          const [advisorProvider, ...rest] = e.target.value.split("|");
          act("settings", { advisorProvider, advisorModel: rest.join("|") });
        },
        style: {
          fontSize: "12px",
          padding: "3px 6px",
          borderRadius: "6px",
          border: `1px solid ${BORDER}`,
          backgroundColor: "transparent",
          color: "var(--foreground, inherit)",
          maxWidth: "260px",
        },
      },
      !known && h("option", { value: current }, `${s.advisorModel} (${ADVISOR_PROVIDER_LABELS[s.advisorProvider ?? "codex"] ?? s.advisorProvider})`),
      groups.map(([p, ids]) =>
        h(
          "optgroup",
          { key: p, label: ADVISOR_PROVIDER_LABELS[p] },
          ids.map((id) => h("option", { key: id, value: `${p}|${id}` }, id)),
        ),
      ),
    ),
  );
}

const RUN_TRIGGER_LABELS = { manual: "run by you", new_models: "new model appeared", schedule: "scheduled" };

/** Outcome of one AI analysis run: badge tone + label, and the text to show under it. */
function describeAdvisorRun(run) {
  if (!run) return null;
  if (!run.ok) return { tone: "error", label: "Failed", text: run.error || "The analysis did not finish." };
  const summary = String(run.summary ?? "").trim();
  if (run.outcome === "no_changes") {
    return { tone: "ok", label: "No changes needed", text: summary || "The AI looked at the table and suggested no changes. It gave no explanation." };
  }
  if (run.outcome === "suggested" || run.outcome === "blocked") {
    const n = run.changeCount ?? 0;
    const what = `${n} change${n === 1 ? "" : "s"}`;
    if (run.outcome === "blocked") {
      return { tone: "error", label: `Suggested ${what}, blocked`, text: [summary, run.error ? `Blocked: ${run.error}` : null].filter(Boolean).join(" ") };
    }
    const status = {
      pending: "Waiting for your approval below.",
      applied: "Applied.",
      rejected: "You rejected it.",
    }[run.suggestionStatus];
    return { tone: run.suggestionStatus === "pending" ? "warn" : "info", label: `Suggested ${what}`, text: [summary, status].filter(Boolean).join(" ") };
  }
  // Runs saved before results were kept only know they finished.
  return { tone: "muted", label: "Finished", text: "This run happened before results were saved, so there is nothing more to show." };
}

/** Always-visible result of the latest AI analysis, including "no changes needed". */
function AnalysisResultPanel({ advisor, now, busy }) {
  const [latest, ...earlier] = advisor.runs ?? [];
  const d = describeAdvisorRun(latest);
  return h(
    Panel,
    { style: d ? { borderColor: TONES[d.tone]?.border ?? BORDER } : undefined },
    h(
      SectionTitle,
      {
        right: latest
          ? [
              formatAgo(latest.at, now),
              latest.model,
              latest.tokens ? `${latest.tokens.toLocaleString()} tokens` : null,
              RUN_TRIGGER_LABELS[latest.trigger] ?? latest.trigger,
            ]
              .filter(Boolean)
              .join(" · ")
          : null,
      },
      "Latest AI analysis",
    ),
    busy === "analyze" && h(Muted, { style: { color: TONES.info.fg } }, "Running a new analysis in the background. This can take a few minutes; the result shows here when it finishes."),
    !latest
      ? h(Muted, null, "No AI analysis has run yet. Press Run AI analysis now, and the result shows here even when nothing needs to change.")
      : h(
          "div",
          { style: { display: "grid", gap: "4px" } },
          h("div", null, h(Badge, { tone: d.tone, title: formatLocal(latest.at) }, d.label)),
          h("div", { style: { fontSize: "12px", lineHeight: 1.5, overflowWrap: "anywhere", whiteSpace: "pre-wrap" } }, d.text),
        ),
    earlier.length > 0 &&
      h(
        "div",
        { style: { display: "grid", gap: "3px", paddingTop: "4px", borderTop: `1px solid ${BORDER}` } },
        h(Muted, null, "Earlier runs"),
        earlier.map((r, i) => {
          const e = describeAdvisorRun(r);
          return h(
            "div",
            { key: `${r.at}-${i}`, style: { display: "flex", gap: "6px", alignItems: "baseline", fontSize: "11px", minWidth: 0 } },
            h("span", { style: { color: MUTED, flex: "none", width: "70px" }, title: formatLocal(r.at) }, formatAgo(r.at, now)),
            h(Badge, { tone: e.tone }, e.label),
            h(
              "span",
              { title: e.text, style: { color: MUTED, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
              e.text,
            ),
          );
        }),
      ),
  );
}

function ModelsPanel({ catalog, now, busy, act, background = null }) {
  const [hours, setHours] = useState(null);
  const [estimate, setEstimate] = useState(null);

  if (!catalog) {
    return h(
      Panel,
      null,
      h("div", { style: { fontSize: "12px", fontWeight: 600 } }, "No models table yet"),
      h(Muted, null, "Run `node src/cli.js migrate-policy --write` in the router folder to turn policy.json into a models table. It checks that every agent's fallback chain stays the same."),
    );
  }

  const s = catalog.settings;
  const pending = catalog.suggestions.filter((x) => x.status === "pending");
  const decided = catalog.suggestions.filter((x) => x.status !== "pending").slice(0, 3);
  const providers = ["claude", "codex", "gemini"];
  const ranks = [...new Set(catalog.models.map((m) => Number(m.rank)))].sort((a, b) => a - b);
  const hoursValue = hours ?? String(s.everyHours ?? 24);

  const smokeBadge = (m) => {
    const r = catalog.smoke?.[`${m.provider}:${m.id}`];
    if (!r) return null;
    return h(Badge, { tone: r.ok ? "ok" : "error", title: `${r.detail ?? ""} · ${formatLocal(r.at)}` }, r.ok ? "tested" : "test failed");
  };

  return h(
    "div",
    { style: { display: "grid", gap: "10px", minWidth: 0 } },

    // Settings
    h(
      Panel,
      null,
      h(SectionTitle, null, "Automation"),
      h(
        "div",
        { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px", fontSize: "12px" } },
        h("span", { style: { color: MUTED } }, "Table changes:"),
        h(Button, { variant: s.mode === "manual" ? "primary" : "default", disabled: busy, onClick: () => act("settings", { mode: "manual" }) }, "Manual approval"),
        h(Button, { variant: s.mode === "auto" ? "primary" : "default", disabled: busy, onClick: () => act("settings", { mode: "auto" }) }, "Auto"),
        h(Button, { disabled: busy, onClick: () => act("settings", { enabled: !s.enabled }) }, s.enabled ? "Turn off" : "Turn on"),
      ),
      h(
        Muted,
        null,
        s.enabled
          ? s.mode === "auto"
            ? "Auto: tested model-table changes roll out by themselves (canary first). Fallback-strategy changes still wait for you."
            : "Manual: every suggestion waits here for your approval."
          : "Off: no scans, no AI analysis, no rollout progress.",
      ),
      h(
        "div",
        { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px", fontSize: "12px" } },
        h("span", { style: { color: MUTED } }, "AI analysis runs:"),
        h(Select, {
          value: s.trigger,
          disabled: busy,
          onChange: (v) => act("settings", { trigger: v }),
          options: [
            ["manual", "Only when I press the button"],
            ["new_models", "When a new model appears"],
            ["schedule", "On a schedule"],
          ],
        }),
        s.trigger === "schedule" &&
          h(
            "span",
            { style: { display: "inline-flex", alignItems: "center", gap: "4px" } },
            "every",
            h("input", {
              type: "number",
              min: 1,
              max: 720,
              value: hoursValue,
              onChange: (e) => setHours(e.target.value),
              onBlur: () => hours !== null && act("settings", { everyHours: Number(hours) }),
              style: { width: "56px", fontSize: "12px", padding: "2px 4px", borderRadius: "6px", border: `1px solid ${BORDER}`, background: "transparent", color: "inherit" },
            }),
            "hours",
          ),
      ),
      h(
        "div",
        { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px" } },
        h(
          Button,
          {
            variant: "primary",
            disabled: busy || Boolean(background) || !s.enabled || Boolean(catalog.rollout),
            title: catalog.rollout ? "Wait for the current rollout to finish" : background ? "Already running in the background" : undefined,
            onClick: () => act("analyze", {}),
          },
          busy === "analyze" || background === "analyze" ? "Analyzing…" : "Run AI analysis now",
        ),
        h(AdvisorModelPicker, { s, busy, act }),
        h(Button, { disabled: busy, onClick: async () => setEstimate(await act("estimate", {}, { quiet: true })) }, "Estimate tokens"),
        h(Button, { disabled: busy || Boolean(background) || !s.enabled, onClick: () => act("scan", {}) }, busy === "scan" || background === "scan" ? "Scanning…" : "Scan models now"),
      ),
      h(
        Muted,
        null,
        [
          estimate?.estimatedTokens ? `Next run ≈ ${estimate.estimatedTokens.toLocaleString()} tokens on ${estimate.model}` : null,
          catalog.advisor.lastRunAt ? `Last run ${formatAgo(catalog.advisor.lastRunAt, now)}${catalog.advisor.runs[0]?.tokens ? ` · ${catalog.advisor.runs[0].tokens.toLocaleString()} tokens` : ""}` : "No AI runs yet",
          catalog.advisor.runCount ? `${catalog.advisor.totalTokens.toLocaleString()} tokens over ${catalog.advisor.runCount} runs` : null,
          `uses ${s.advisorModel} on your ${ADVISOR_PROVIDER_LABELS[s.advisorProvider ?? "codex"] ?? s.advisorProvider} subscription`,
        ]
          .filter(Boolean)
          .join(" · "),
      ),
      catalog.lastError && h(Muted, { style: { color: TONES.warn.fg } }, catalog.lastError),
    ),

    // Result of the latest AI analysis, shown after every run.
    h(AnalysisResultPanel, { advisor: catalog.advisor, now, busy: background === "analyze" ? "analyze" : busy }),

    // Rollout
    catalog.rollout &&
      h(
        Panel,
        { style: { borderColor: TONES.info.border, backgroundColor: TONES.info.bg } },
        h(SectionTitle, { right: `${catalog.rollout.moved}/${catalog.rollout.total} moved` }, "Rolling out"),
        h("div", { style: { fontSize: "12px", fontWeight: 600 } }, catalog.rollout.summary),
        h(
          Muted,
          null,
          catalog.rollout.phase === "canary"
            ? `Canary: ${catalog.rollout.canaries.join(", ") || "waiting for an idle agent"}. The rest follow after clean runs.`
            : `Rolling out a few idle agents per check. Waiting: ${catalog.rollout.waiting.join(", ") || "none"}`,
        ),
        h(
          "div",
          { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
          catalog.rollout.phase === "canary" && h(Button, { disabled: busy, onClick: () => act("promote", {}) }, "Skip canary"),
          h(Button, { disabled: busy, onClick: () => act("rollback", {}) }, "Roll back"),
        ),
      ),

    // Suggestions
    h(
      "div",
      { style: { display: "grid", gap: "6px" } },
      h(SectionTitle, null, `Suggestions waiting (${pending.length})`),
      pending.length === 0 && h(Muted, null, "Nothing waiting for approval."),
      pending.map((sug) =>
        h(
          Panel,
          { key: sug.id, style: { borderColor: sug.valid ? TONES.warn.border : TONES.error.border } },
          h(
            "div",
            { style: { display: "flex", justifyContent: "space-between", gap: "8px", alignItems: "flex-start", flexWrap: "wrap" } },
            h("div", { style: { fontSize: "12px", fontWeight: 600, minWidth: 0, overflowWrap: "anywhere" } }, sug.summary || "Suggested change"),
            h(Muted, null, `${sug.source.replace("ai:", "AI, ")} · ${formatAgo(sug.createdAt, now)}`),
          ),
          h(
            "div",
            { style: { display: "grid", gap: "2px" } },
            sug.changes.map((c, i) =>
              h(
                "div",
                { key: i, style: { fontSize: "12px" } },
                `• ${describeChange(c)}`,
                c.reason ? h(Muted, null, c.reason) : null,
              ),
            ),
          ),
          sug.needsApproval && h(Muted, { style: { color: TONES.info.fg } }, "Changes the fallback strategy, so it always needs your approval."),
          sug.errors.length > 0 && h(Muted, { style: { color: TONES.error.fg } }, `Blocked: ${sug.errors.join("; ")}`),
          sug.affected.length > 0 &&
            h(
              "div",
              { style: { display: "grid", gap: "2px" } },
              h(Muted, null, `Would change ${sug.affected.length} agent(s):`),
              sug.affected.slice(0, 8).map((a) =>
                h(
                  "div",
                  { key: a.id, style: { color: MUTED } },
                  h("span", { style: { fontSize: "11px" } }, `${a.name}: `),
                  h(Mono, null, a.peakChanged ? `${a.before[0]} → ${a.after[0]}` : "fallback order only"),
                ),
              ),
              sug.affected.length > 8 && h(Muted, null, `+${sug.affected.length - 8} more`),
            ),
          h(
            "div",
            { style: { display: "flex", gap: "6px" } },
            h(
              Button,
              {
                variant: "primary",
                disabled: busy || !sug.valid || Boolean(catalog.rollout),
                title: catalog.rollout ? "Another change is still rolling out" : undefined,
                onClick: () => act("approve", { id: sug.id }),
              },
              "Approve",
            ),
            h(Button, { disabled: busy, onClick: () => act("reject", { id: sug.id }) }, "Reject"),
          ),
        ),
      ),
      decided.length > 0 && h(Muted, null, `Recent: ${decided.map((d) => `${d.summary || "change"} (${d.status})`).join(" · ")}`),
    ),

    // Table
    h(
      Panel,
      null,
      h(SectionTitle, { right: s.protectedModels.length ? `protected: ${s.protectedModels.join(", ")}` : null }, "Model ranking"),
      ranks.map((rank) =>
        h(
          "div",
          { key: rank, style: { display: "grid", gap: "3px", paddingBottom: "4px", borderBottom: `1px solid ${BORDER}` } },
          h("span", { style: { fontSize: "11px", fontWeight: 600, color: MUTED } }, `Rank ${rank}${rank === 1 ? " (best)" : ""}`),
          providers.map((p) => {
            const rows = catalog.models.filter((m) => Number(m.rank) === rank && m.provider === p);
            if (rows.length === 0) return null;
            return h(
              "div",
              { key: p, style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px", fontSize: "12px" } },
              h("span", { style: { width: "52px", color: MUTED, flex: "none" } }, PROVIDER_LABELS[p]),
              rows.map((m) =>
                h(
                  "span",
                  { key: m.id, style: { display: "inline-flex", alignItems: "center", gap: "4px", opacity: m.status === "active" ? 1 : 0.6 } },
                  h(Mono, null, m.id),
                  m.groups && h(Badge, { tone: "muted", title: "Only used by these role groups" }, m.groups.join(", ")),
                  m.status !== "active" && h(Badge, { tone: m.status === "on_hold" ? "warn" : "muted" }, m.status.replace("_", " ")),
                  smokeBadge(m),
                ),
              ),
            );
          }),
        ),
      ),
      h(SectionTitle, null, "Fallback strategy by role group"),
      Object.entries(catalog.roleGroups).map(([g, def]) =>
        h(
          "div",
          { key: g, style: { fontSize: "12px", display: "grid", gap: "1px" } },
          h("span", { style: { fontWeight: 600 } }, `${g} `, h("span", { style: { color: MUTED, fontWeight: 400, fontSize: "11px" } }, `${def.agents} agents`)),
          h(
            Muted,
            null,
            Object.entries(def.ranks)
              .sort(([a], [b]) => Number(a) - Number(b))
              .map(([r, ps]) => `rank ${r}: ${ps.map((p) => PROVIDER_LABELS[p] ?? p).join(" → ")}`)
              .join(" · "),
          ),
        ),
      ),
      h(
        Muted,
        null,
        [
          catalog.discovery.scannedAt ? `Models scanned ${formatAgo(catalog.discovery.scannedAt, now)}` : "Not scanned yet",
          catalog.discovery.newModels.length ? `new: ${catalog.discovery.newModels.map((m) => m.id).join(", ")}` : null,
          catalog.discovery.notListed.length ? `in the table but offered by neither Paperclip nor the provider: ${catalog.discovery.notListed.map((m) => m.id).join(", ")}` : null,
          catalog.discovery.providerOnly?.length
            ? `from the provider, not yet in Paperclip: ${catalog.discovery.providerOnly.map((m) => m.id).join(", ")}`
            : null,
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    ),

    // Auto-added agents
    catalog.autoAdded.length > 0 &&
      h(
        Panel,
        { style: { borderColor: TONES.warn.border } },
        h(SectionTitle, null, `Auto-added agents to review (${catalog.autoAdded.length})`),
        catalog.autoAdded.map((a) =>
          h(
            "div",
            { key: a.id, style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "6px", fontSize: "12px" } },
            h("span", null, h("strong", null, a.name), h("span", { style: { color: MUTED } }, ` · ${a.roleGroup}${a.pin ? ` · pinned to ${a.pin}` : ""}`)),
            h(
              "span",
              { style: { display: "inline-flex", gap: "6px", alignItems: "center" } },
              h(Select, {
                value: a.roleGroup,
                disabled: busy,
                onChange: (v) => act("accept-agent", { agentId: a.id, roleGroup: v }),
                options: Object.keys(catalog.roleGroups).map((g) => [g, g]),
              }),
              h(Button, { disabled: busy, onClick: () => act("accept-agent", { agentId: a.id }) }, "Accept"),
            ),
          ),
        ),
      ),
    catalog.unenrolled.length > 0 &&
      h(Muted, { style: { color: TONES.warn.fg } }, `Could not auto-add: ${catalog.unenrolled.map((u) => `${u.name} (${u.reason})`).join("; ")}`),

    // History
    h(
      "div",
      { style: { display: "grid", gap: "4px" } },
      h(
        SectionTitle,
        { right: catalog.canUndo ? h(Button, { disabled: busy, onClick: () => act("undo", {}) }, "Undo last change") : null },
        "Change history",
      ),
      catalog.audit.length === 0
        ? h(Muted, null, "No table changes yet.")
        : catalog.audit.map((e) =>
            h(
              "div",
              { key: e.id, style: { display: "flex", justifyContent: "space-between", gap: "8px", fontSize: "12px" } },
              h("span", { style: { minWidth: 0, overflowWrap: "anywhere", textDecoration: e.undoneAt ? "line-through" : "none" } }, `${e.summary}`),
              h("span", { title: formatLocal(e.at), style: { color: MUTED, fontSize: "11px", whiteSpace: "nowrap" } }, `${e.by} · ${formatAgo(e.at, now)}`),
            ),
          ),
    ),
  );
}

// ---------------------------------------------------------------------------
// Widget
// ---------------------------------------------------------------------------

export function QuotaRouterDashboardWidget({ context }) {
  const { data: fetchedSnapshot, loading, error, refresh } = usePluginData("snapshot", {});
  const runRefreshAction = usePluginAction("refresh");
  const runDryRunAction = usePluginAction("dry-run");
  const runReconcileAction = usePluginAction("reconcile");
  const runCatalogAction = usePluginAction("catalog");
  const pushToast = usePluginToast();

  const [actionSnapshot, setActionSnapshot] = useState(null);
  const [busyAction, setBusyAction] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [dryRunPlan, setDryRunPlan] = useState(null);
  const [activeTab, setActiveTab] = useState(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setActionSnapshot(null);
  }, [fetchedSnapshot]);

  const snapshot = actionSnapshot ?? fetchedSnapshot;
  // A scan or AI analysis running in the background: look again every few seconds
  // so its result shows as soon as it lands.
  const backgroundKind = snapshot?.catalogWork?.kind ?? null;

  useEffect(() => {
    const id = setInterval(() => refresh(), backgroundKind ? 5_000 : 60_000);
    return () => clearInterval(id);
  }, [refresh, backgroundKind]);

  // Keep "x ago" / "in x" labels current between data refreshes.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(id);
  }, []);


  const notify = useCallback(
    (title, body, tone = "info") => {
      try {
        pushToast({ title, body, tone });
      } catch {
        // Ignore if host toast provider is unavailable
      }
    },
    [pushToast],
  );

  const runAction = useCallback(
    async (key, fn, onResult) => {
      setBusyAction(key);
      setActionError(null);
      try {
        const res = await fn({ companyId: context?.companyId });
        onResult(res);
        setNow(Date.now());
      } catch (err) {
        const msg = err?.message || String(err);
        setActionError(msg);
        notify(`Quota Router ${key} failed`, msg, "error");
      } finally {
        setBusyAction(null);
      }
    },
    [context?.companyId, notify],
  );

  const handleRefresh = useCallback(
    () =>
      runAction("refresh", runRefreshAction, (next) => {
        setActionSnapshot(next);
        notify("Quota Router refreshed", "Usage meters updated.", "success");
      }),
    [notify, runAction, runRefreshAction],
  );

  const handleDryRun = useCallback(
    () =>
      runAction("dry-run", runDryRunAction, (res) => {
        if (res?.snapshot) setActionSnapshot(res.snapshot);
        setDryRunPlan(res?.planned ?? null);
        const count = res?.planned?.wouldChange ?? 0;
        notify("Dry run complete", count > 0 ? `${count} agent(s) would switch.` : "No agent switches needed.", "info");
      }),
    [notify, runAction, runDryRunAction],
  );

  const handleReconcile = useCallback(
    () =>
      runAction("reconcile", runReconcileAction, (res) => {
        if (res?.snapshot) setActionSnapshot(res.snapshot);
        setDryRunPlan(null);
        const changed = res?.applied?.changed ?? 0;
        const deferred = res?.applied?.deferred ?? 0;
        notify("Reconcile complete", `${changed} switched, ${deferred} waiting for idle.`, changed > 0 ? "success" : "info");
      }),
    [notify, runAction, runReconcileAction],
  );

  const actCatalog = useCallback(
    async (kind, params = {}, { quiet = false } = {}) => {
      setBusyAction(kind);
      setActionError(null);
      try {
        const res = await runCatalogAction({ companyId: context?.companyId, kind, ...params });
        if (res?.snapshot) setActionSnapshot(res.snapshot);
        setNow(Date.now());
        if (!quiet) {
          const r = res?.result;
          const body = r?.running
            ? r.message ??
              (kind === "analyze"
                ? "Running in the background. The result shows under Latest AI analysis when it finishes."
                : "Scanning in the background. New models show here when it finishes.")
            : kind === "analyze"
              ? r?.error
                ? r.error
                : r?.suggestion
                  ? `Suggestion ready${r.tokens ? ` (${r.tokens.toLocaleString()} tokens)` : ""}`
                  : `No changes needed${r?.tokens ? ` (${r.tokens.toLocaleString()} tokens)` : ""}. See Latest AI analysis for why.`
              : kind === "scan"
                ? `${r?.newModels?.length ?? 0} new, ${r?.goneModels?.length ?? 0} gone`
                : "Done";
          notify(`Models: ${kind}`, body, r?.error ? "error" : r?.running ? "info" : "success");
        }
        return res?.result ?? null;
      } catch (err) {
        const msg = err?.message || String(err);
        setActionError(msg);
        notify(`Models: ${kind} failed`, msg, "error");
        return null;
      } finally {
        setBusyAction(null);
      }
    },
    [context?.companyId, notify, runCatalogAction],
  );

  if (loading && !snapshot) {
    return h(Muted, { style: { fontSize: "13px", padding: "8px 0" } }, "Loading Quota Router…");
  }

  if (error && !snapshot) {
    return h(
      "div",
      { style: { display: "grid", gap: "8px", fontSize: "13px" } },
      h("div", { style: { fontWeight: 600 } }, "Quota Router"),
      h("div", { style: { color: TONES.error.fg } }, error.message || "Failed to load quota router state."),
      h("div", null, h(Button, { onClick: () => refresh() }, "Retry")),
    );
  }

  const summary = snapshot?.summary ?? {
    total: 0, peak: 0, failover: 0, downgrade: 0, deferred: 0, running: 0, idle: 0, missing: 0,
    byAdapter: { agy_local: 0, codex_local: 0, claude_local: 0 },
  };
  const thresholds = snapshot?.thresholds ?? { softPct: 80, hardPct: 93, restorePct: 70 };
  const quotas = Array.isArray(snapshot?.quotas) ? snapshot.quotas : [];
  const agents = Array.isArray(snapshot?.agents) ? snapshot.agents : [];
  const history = Array.isArray(snapshot?.history) ? snapshot.history : [];
  const unmanaged = Array.isArray(snapshot?.unmanaged) ? snapshot.unmanaged : [];
  const claudeProbe = snapshot?.claudeProbe ?? null;
  const movedAgents = agents.filter((a) => a.isFailover || a.isDowngrade || a.deferred || a.missing);
  const MOVED_PREVIEW = 6;

  let overallTone = "ok";
  let overallLabel = "All on peak models";
  if (!snapshot?.ok) {
    overallTone = "error";
    overallLabel = "Error";
  } else if (summary.downgrade > 0) {
    overallTone = "error";
    overallLabel = `${summary.downgrade} downgraded`;
  } else if (summary.failover > 0) {
    overallTone = "warn";
    overallLabel = `${summary.failover} on failover`;
  }

  const isBusy = busyAction !== null;
  const pollMin = Math.round((snapshot?.pollIntervalSec ?? 180) / 60);

  const stat = (label, value, tone) =>
    h(
      "div",
      {
        key: label,
        style: { display: "grid", gap: "1px", padding: "6px 8px", borderRadius: "6px", backgroundColor: SUBTLE_BG, minWidth: 0 },
      },
      h(
        "span",
        { style: { fontSize: "15px", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: value > 0 && tone ? TONES[tone].fg : "inherit" } },
        String(value ?? 0),
      ),
      h("span", { style: { fontSize: "11px", color: MUTED, whiteSpace: "nowrap" } }, label),
    );

  return h(
    "div",
    { style: { display: "grid", gap: "12px", color: "var(--foreground, inherit)", minWidth: 0 } },

    // Header
    h(
      "div",
      { style: { display: "flex", flexWrap: "wrap", alignItems: "flex-start", justifyContent: "space-between", gap: "8px 12px" } },
      h(
        "div",
        { style: { display: "grid", gap: "3px", minWidth: 0 } },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
          h("span", { style: { fontSize: "14px", fontWeight: 600 } }, "Quota Router"),
          h(Badge, { tone: overallTone }, overallLabel),
          snapshot?.reconciling && h(Badge, { tone: "info" }, "reconciling…"),
          (() => {
            const waiting = snapshot?.catalog?.suggestions?.filter((x) => x.status === "pending").length ?? 0;
            return waiting > 0 ? h(Badge, { tone: "warn", title: "Open the Models tab to review" }, `${waiting} model suggestion${waiting === 1 ? "" : "s"}`) : null;
          })(),
          snapshot?.catalog?.rollout && h(Badge, { tone: "info" }, "rolling out a model change"),
        ),
        h(
          Muted,
          { title: snapshot?.lastCheckedAt ? formatLocal(snapshot.lastCheckedAt) : undefined },
          `Checked ${formatAgo(snapshot?.lastCheckedAt, now)} · runs every ${pollMin} min`,
        ),
      ),
      h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" } },
        h(ConfigureLink, { companyPrefix: context?.companyPrefix ?? fetchedSnapshot?.companyPrefix ?? snapshot?.companyPrefix ?? null }),
        h(Button, { disabled: isBusy, onClick: handleRefresh, title: "Re-read usage (Claude uses its cached reading)" }, busyAction === "refresh" ? "Refreshing…" : "Refresh"),
        h(Button, { disabled: isBusy, onClick: handleDryRun, title: "Show what a reconcile would change" }, busyAction === "dry-run" ? "Checking…" : "Dry run"),
        h(Button, { variant: "primary", disabled: isBusy, onClick: handleReconcile, title: "Apply routing now" }, busyAction === "reconcile" ? "Running…" : "Reconcile"),
      ),
    ),

    // Reload-needed banner
    snapshot?.codeStale &&
      h(
        "div",
        {
          style: {
            fontSize: "12px",
            color: TONES.warn.fg,
            backgroundColor: TONES.warn.bg,
            border: `1px solid ${TONES.warn.border}`,
            borderRadius: "6px",
            padding: "8px 10px",
            display: "grid",
            gap: "4px",
          },
        },
        h("strong", null, "Router code was updated; the running copy is older."),
        h("span", null, "Reload the plugin to use the new code: "),
        h(Mono, null, "paperclipai plugin disable doubledlab.quota-router && paperclipai plugin enable doubledlab.quota-router"),
      ),

    // Error banner
    (actionError || (snapshot && snapshot.ok === false && snapshot.error)) &&
      h(
        "div",
        {
          style: {
            fontSize: "12px",
            color: TONES.error.fg,
            backgroundColor: TONES.error.bg,
            border: `1px solid ${TONES.error.border}`,
            borderRadius: "6px",
            padding: "8px 10px",
            overflowWrap: "anywhere",
          },
        },
        actionError || snapshot.error,
      ),

    // Quota cards
    quotas.length > 0 &&
      h(
        "div",
        { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: "8px" } },
        quotas.map((q) => h(QuotaCard, { key: q.key, q, thresholds, claudeProbe, now })),
      ),

    // Fleet summary
    h(
      "div",
      { style: { display: "grid", gap: "6px" } },
      h(SectionTitle, { right: `${summary.total} agents managed` }, "Fleet"),
      h(
        "div",
        { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(62px, 1fr))", gap: "6px" } },
        stat("on peak", summary.peak),
        stat("failover", summary.failover, "warn"),
        stat("downgraded", summary.downgrade, "error"),
        stat("waiting", summary.deferred, "info"),
        stat("running", summary.running),
      ),
      h(
        Muted,
        null,
        [
          `On Gemini ${summary.byAdapter?.agy_local ?? 0} · Codex ${summary.byAdapter?.codex_local ?? 0} · Claude ${summary.byAdapter?.claude_local ?? 0}`,
          snapshot?.balance?.enabled
            ? `failover spreads by headroom, max ${Math.round((snapshot.balance.maxShare ?? 0.6) * 100)}% per provider`
            : "failover follows the fixed provider order",
          snapshot?.alertsEnabled === false ? "inbox alerts off" : "alerts go to your Paperclip inbox",
          (() => {
            const c = agents.filter((a) => a.priority === "critical").length;
            const f = agents.filter((a) => a.priority === "flexible").length;
            return c || f ? `${c} critical, ${f} flexible` : "no priority tiers set";
          })(),
        ].join(" · "),
      ),
      unmanaged.length > 0 &&
        h(
          Muted,
          { style: { color: TONES.warn.fg }, title: "Add them to config/policy.json so the router can move them" },
          `Not managed by the router (${unmanaged.length}): ${unmanaged.map((u) => `${u.name} (${modelRef(u.adapterType, u.model)})`).join(", ")}`,
        ),
    ),

    // Dry-run preview
    dryRunPlan &&
      h(
        Panel,
        { style: { borderColor: TONES.info.border, backgroundColor: TONES.info.bg } },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" } },
          h(
            "strong",
            { style: { fontSize: "12px" } },
            `Dry run: ${dryRunPlan.wouldChange} would switch, ${dryRunPlan.deferred} waiting (of ${dryRunPlan.total})`,
          ),
          h(
            "div",
            { style: { display: "flex", gap: "6px" } },
            dryRunPlan.wouldChange > 0 && h(Button, { variant: "primary", disabled: isBusy, onClick: handleReconcile }, "Apply now"),
            h(Button, { onClick: () => setDryRunPlan(null) }, "Dismiss"),
          ),
        ),
        Array.isArray(dryRunPlan.items) &&
          dryRunPlan.items.length > 0 &&
          h(
            "div",
            { style: { display: "grid", gap: "4px" } },
            dryRunPlan.items.slice(0, 10).map((item) =>
              h(
                "div",
                { key: item.agentId, style: { display: "grid", gap: "1px", minWidth: 0 } },
                h(
                  "div",
                  { style: { display: "flex", gap: "6px", alignItems: "center", fontSize: "12px", fontWeight: 600 } },
                  item.name,
                  h(Badge, { tone: item.deferred ? "info" : "warn" }, item.deferred ? "waits for idle" : "would switch"),
                ),
                h("div", { style: { color: MUTED } }, h(Mono, null, `→ ${modelRef(item.targetAdapter, item.targetModel)}`)),
                item.reason && h(Muted, null, prettyReason(item.reason)),
              ),
            ),
          ),
      ),

    // Moved agents
    movedAgents.length > 0 &&
      h(
        "div",
        { style: { display: "grid", gap: "2px" } },
        h(SectionTitle, null, `Moved off their peak model (${movedAgents.length})`),
        movedAgents.slice(0, MOVED_PREVIEW).map((a) => h(AgentRow, { key: a.id, a, showReason: false })),
        movedAgents.length > MOVED_PREVIEW &&
          h(
            "div",
            { style: { paddingTop: "4px" } },
            h(Button, { onClick: () => setActiveTab("agents") }, `Show all ${movedAgents.length}`),
          ),
      ),

    // Tabs
    h(
      "div",
      { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" } },
      h(
        Button,
        { variant: activeTab === "agents" ? "primary" : "default", onClick: () => setActiveTab((p) => (p === "agents" ? null : "agents")) },
        `All agents (${agents.length})`,
      ),
      h(
        Button,
        { variant: activeTab === "history" ? "primary" : "default", onClick: () => setActiveTab((p) => (p === "history" ? null : "history")) },
        `Recent switches (${history.length})`,
      ),
      h(
        Button,
        { variant: activeTab === "models" ? "primary" : "default", onClick: () => setActiveTab((p) => (p === "models" ? null : "models")) },
        `Models${snapshot?.catalog ? ` (${snapshot.catalog.suggestions.filter((x) => x.status === "pending").length} waiting)` : ""}`,
      ),
    ),

    activeTab === "agents" &&
      h(
        "div",
        { style: { maxHeight: "360px", overflowY: "auto", paddingRight: "4px" } },
        h(Muted, { style: { paddingBottom: "4px" } }, "Priority: critical roles keep their best model under pressure; flexible roles give way first. Changes save to policy.json."),
        agents.map((a) =>
          h(AgentRow, {
            key: a.id,
            a,
            busy: busyAction !== null,
            onSetPriority: snapshot?.catalog ? (agentId, priority) => actCatalog("set-priority", { agentId, priority }) : null,
          }),
        ),
      ),

    activeTab === "models" && h(ModelsPanel, { catalog: snapshot?.catalog ?? null, now, busy: busyAction, act: actCatalog, background: backgroundKind }),

    activeTab === "history" &&
      h(
        "div",
        { style: { maxHeight: "320px", overflowY: "auto", paddingRight: "4px" } },
        history.length === 0
          ? h(Muted, null, "No switches recorded yet.")
          : history.map((item, idx) =>
              h(
                "div",
                {
                  key: `${item.at}-${item.agentId}-${idx}`,
                  style: { display: "grid", gap: "2px", padding: "7px 0", borderBottom: `1px solid ${BORDER}`, minWidth: 0 },
                },
                h(
                  "div",
                  { style: { display: "flex", justifyContent: "space-between", gap: "8px", fontSize: "12px" } },
                  h("span", { style: { fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, item.name),
                  h("span", { title: formatLocal(item.at), style: { color: MUTED, fontSize: "11px", whiteSpace: "nowrap" } }, formatAgo(item.at, now)),
                ),
                h(
                  "div",
                  { style: { color: MUTED } },
                  h(Mono, null, `${modelRef(item.fromAdapter, item.fromModel)} → ${modelRef(item.toAdapter, item.toModel)}`),
                ),
                h(Muted, null, `${prettyReason(item.reason ?? "")}${item.sessionReset ? " · session reset" : ""}`),
              ),
            ),
      ),
  );
}

// ---------------------------------------------------------------------------
// Settings page (/:company/quota-router): edit policy.json visually.
// Changes collect in a draft; the worker checks it (preview) and saves it (apply)
// with a backup, a history entry and Undo.
// ---------------------------------------------------------------------------

const SETTINGS_ROUTE = "/quota-router";
const TIER_LABELS = { critical: "Critical", standard: "Standard", flexible: "Flexible" };
const EFFORT_KEYS = { claude: "effort", codex: "modelReasoningEffort" };
const SWARM_MODES = ["off", "on_demand"];

const cloneJson = (x) => JSON.parse(JSON.stringify(x));
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The settings page lives at /<company prefix>/quota-router. The dashboard
 * widget's host context has no company prefix (so the host can't add it), so
 * use the one the worker looked up, else the first segment of the current URL.
 */
export function settingsHref(companyPrefix, pathname = "") {
  const fromUrl = /^\/([^/?#]+)\/dashboard(?:[/?#]|$)/.exec(pathname ?? "")?.[1] ?? null;
  const prefix = (companyPrefix || fromUrl || "").trim();
  return prefix ? `/${encodeURIComponent(prefix.toUpperCase())}${SETTINGS_ROUTE}` : null;
}

/** "Configure" button on the widget: opens the settings page. */
function ConfigureLink({ companyPrefix }) {
  let nav = null;
  let location = null;
  try {
    nav = useHostNavigation();
    location = useHostLocation();
  } catch {
    nav = null;
  }
  const href = settingsHref(companyPrefix, location?.pathname ?? (typeof window !== "undefined" ? window.location?.pathname : ""));
  if (!nav?.linkProps || !href) return null;
  return h(
    "a",
    {
      ...nav.linkProps(href),
      title: "Edit models, fallback order, agents and limits",
      style: {
        padding: "4px 10px",
        fontSize: "12px",
        fontWeight: 500,
        borderRadius: "6px",
        border: `1px solid ${BORDER}`,
        color: "var(--foreground, inherit)",
        textDecoration: "none",
        lineHeight: 1.4,
        whiteSpace: "nowrap",
      },
    },
    "Configure",
  );
}

const inputStyle = {
  fontSize: "12px",
  padding: "3px 6px",
  borderRadius: "6px",
  border: `1px solid ${BORDER}`,
  backgroundColor: "transparent",
  color: "var(--foreground, inherit)",
};

function NumberField({ value, onChange, step = 1, min, max, width = "64px", disabled, title }) {
  const [text, setText] = useState(value === undefined || value === null ? "" : String(value));
  useEffect(() => {
    setText(value === undefined || value === null ? "" : String(value));
  }, [value]);
  return h("input", {
    type: "number",
    value: text,
    step,
    min,
    max,
    disabled,
    title,
    onChange: (e) => {
      setText(e.target.value);
      const n = Number(e.target.value);
      if (e.target.value !== "" && Number.isFinite(n)) onChange(n);
    },
    style: { ...inputStyle, width },
  });
}

function Toggle({ checked, onChange, label, disabled, title }) {
  return h(
    "label",
    { title, style: { display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", cursor: disabled ? "default" : "pointer" } },
    h("input", { type: "checkbox", checked: Boolean(checked), disabled, onChange: (e) => onChange(e.target.checked) }),
    label,
  );
}

function Field({ label, hint, children }) {
  return h(
    "label",
    { style: { display: "grid", gap: "2px", fontSize: "12px", minWidth: 0 } },
    h("span", { style: { color: MUTED, fontSize: "11px" } }, label),
    children,
    hint ? h("span", { style: { color: MUTED, fontSize: "10px" } }, hint) : null,
  );
}

function ChainLine({ labels, before }) {
  if (!labels) return h(Muted, { style: { color: TONES.error.fg } }, "No chain: fix the problems below");
  const changed = before && !sameJson(before, labels);
  return h(
    "div",
    { style: { display: "grid", gap: "1px" } },
    h(
      "div",
      { style: { fontFamily: MONO, fontSize: "11px", color: changed ? TONES.info.fg : MUTED, overflowWrap: "anywhere" } },
      `${changed ? "new: " : ""}${labels.join(" → ")}`,
    ),
    changed && h("div", { style: { fontFamily: MONO, fontSize: "11px", color: MUTED, textDecoration: "line-through", overflowWrap: "anywhere" } }, before.join(" → ")),
  );
}

// ---- Agents ---------------------------------------------------------------

function modelProvider(draft, modelId) {
  return draft.models.find((m) => m.id === modelId)?.provider ?? null;
}

function chainModelIds(labels) {
  return (labels ?? []).map((l) => l.replace(/ \(.*\)$/, ""));
}

function AgentConfigRow({ agent, draft, options, chain, baseChain, update }) {
  const groups = Object.keys(draft.roleGroups);
  const activeModels = draft.models.filter((m) => m.status === "active");
  const ids = chainModelIds(chain ?? baseChain);
  const leftovers = Object.keys(agent.overrides ?? {}).filter((id) => !ids.includes(id));

  const setOverride = (modelId, key, value) =>
    update((a) => {
      const o = { ...(a.overrides?.[modelId] ?? {}) };
      if (value === "" || value === null || value === undefined) delete o[key];
      else o[key] = value;
      const overrides = { ...(a.overrides ?? {}) };
      if (Object.keys(o).length) overrides[modelId] = o;
      else delete overrides[modelId];
      return { ...a, overrides };
    });

  const perModel = ids
    .map((modelId) => {
      const provider = modelProvider(draft, modelId);
      const o = agent.overrides?.[modelId] ?? {};
      const row = draft.models.find((m) => m.id === modelId);
      if (EFFORT_KEYS[provider]) {
        const key = EFFORT_KEYS[provider];
        const allowed = options.modelEfforts?.[provider]?.[modelId] ?? options.efforts?.[provider] ?? [];
        const current = o[key] ?? "";
        const opts = [["", `default (${row?.effort ?? "high"})`], ...allowed.map((e) => [e, e])];
        if (current && !allowed.includes(current)) opts.push([current, current]);
        return h(
          "span",
          { key: modelId, style: { display: "inline-flex", alignItems: "center", gap: "4px" } },
          h(Mono, null, modelId),
          h(Select, { value: current, onChange: (v) => setOverride(modelId, key, v), options: opts }),
        );
      }
      if (provider === "gemini" && (o.swarmMode !== undefined || o.swarmMaxWorkers !== undefined)) {
        const modes = SWARM_MODES.includes(o.swarmMode ?? "off") ? SWARM_MODES : [...SWARM_MODES, o.swarmMode];
        return h(
          "span",
          { key: modelId, style: { display: "inline-flex", alignItems: "center", gap: "4px" } },
          h(Mono, null, modelId),
          h(Select, { value: o.swarmMode ?? "off", onChange: (v) => setOverride(modelId, "swarmMode", v), options: modes.map((m) => [m, `swarm ${m.replace("_", " ")}`]) }),
          h(NumberField, { value: o.swarmMaxWorkers ?? null, min: 1, max: 16, width: "48px", title: "Swarm max workers", onChange: (n) => setOverride(modelId, "swarmMaxWorkers", n) }),
        );
      }
      return null;
    })
    .filter(Boolean);

  return h(
    "div",
    { style: { display: "grid", gap: "4px", padding: "8px 0", borderBottom: `1px solid ${BORDER}` } },
    h(
      "div",
      { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px", fontSize: "12px" } },
      h("strong", { style: { minWidth: "200px", flex: "1 1 200px" } }, agent.name),
      !agent.editable && h(Badge, { tone: "muted", title: "Has a hand-written profile list in policy.json; edit it there" }, "read-only"),
      agent.editable &&
        h(
          React.Fragment,
          null,
          h(Field, { label: "Group" }, h(Select, { value: agent.roleGroup ?? "", onChange: (v) => update((a) => ({ ...a, roleGroup: v })), options: groups.map((g) => [g, g]) })),
          h(
            Field,
            { label: "Pin (first model)" },
            h(Select, {
              value: agent.pin ?? "",
              onChange: (v) => update((a) => ({ ...a, pin: v || null })),
              options: [["", "none (group order)"], ...activeModels.map((m) => [m.id, `${m.id} · ${PROVIDER_LABELS[m.provider] ?? m.provider}`]), ...(agent.pin && !activeModels.some((m) => m.id === agent.pin) ? [[agent.pin, `${agent.pin} (not active)`]] : [])],
            }),
          ),
          h(Field, { label: "Tier" }, h(Select, { value: agent.priority, onChange: (v) => update((a) => ({ ...a, priority: v })), options: (options.tiers ?? ["critical", "standard", "flexible"]).map((t) => [t, TIER_LABELS[t] ?? t]) })),
          h(Field, { label: "Lock" }, h(Toggle, { checked: agent.locked, label: "keep on first model", title: "AI suggestions can never move this agent off its first model (usage-limit failover still works)", onChange: (v) => update((a) => ({ ...a, locked: v })) })),
        ),
    ),
    agent.editable && perModel.length > 0 && h("div", { style: { display: "flex", flexWrap: "wrap", gap: "10px", fontSize: "12px" } }, h("span", { style: { color: MUTED, fontSize: "11px" } }, "Effort:"), ...perModel),
    agent.editable &&
      leftovers.length > 0 &&
      h(
        "div",
        { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px" } },
        h(Muted, { style: { color: TONES.warn.fg } }, `Leftover settings for ${leftovers.join(", ")} (not in its chain, so they do nothing)`),
        ...leftovers
          .map((oldId) => {
            // A newer model of the same provider took its place: offer to carry the settings over.
            const provider = modelProvider(draft, oldId);
            const target = ids.find((id) => id !== oldId && modelProvider(draft, id) === provider && !agent.overrides?.[id]);
            if (!provider || !target) return null;
            return h(
              Button,
              {
                key: `move-${oldId}`,
                title: `Use ${oldId}'s settings for ${target}`,
                onClick: () =>
                  update((a) => {
                    const overrides = { ...(a.overrides ?? {}) };
                    overrides[target] = overrides[oldId];
                    delete overrides[oldId];
                    return { ...a, overrides };
                  }),
              },
              `Move to ${target}`,
            );
          })
          .filter(Boolean),
        h(
          Button,
          {
            onClick: () =>
              update((a) => {
                const overrides = { ...(a.overrides ?? {}) };
                for (const id of leftovers) delete overrides[id];
                return { ...a, overrides };
              }),
          },
          "Remove",
        ),
      ),
    agent.editable && h(ChainLine, { labels: chain, before: baseChain }),
  );
}

function AgentCard({ agent, selected, onSelect, chain }) {
  const tier = agent.priority && agent.priority !== "standard" ? TIER_LABELS[agent.priority] ?? agent.priority : null;
  const first = chainModelIds(chain)[0] ?? null;
  return h(
    Draggable,
    {
      item: { type: "agent", id: agent.id, label: agent.name },
      disabled: !agent.editable,
      title: agent.editable ? "Drag to another group · click to edit" : "Has a hand-written profile list in policy.json; edit it there",
      role: "button",
      tabIndex: 0,
      "aria-pressed": selected,
      onClick: onSelect,
      onKeyDown: (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      },
      style: {
        cursor: "pointer",
        display: "grid",
        gap: "3px",
        padding: "6px 8px",
        borderRadius: "6px",
        border: `1px solid ${selected ? TONES.info.border : BORDER}`,
        backgroundColor: selected ? TONES.info.bg : "var(--card, transparent)",
        minWidth: 0,
      },
    },
    h(
      "div",
      { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px", fontSize: "12px", minWidth: 0 } },
      agent.editable && h("span", { "aria-hidden": true, style: { color: MUTED, fontSize: "11px" } }, "⋮⋮"),
      h("strong", { style: { fontWeight: 600 } }, agent.name),
      tier && h(Badge, { tone: agent.priority === "critical" ? "warn" : "muted" }, tier),
      agent.pin && h(Badge, { tone: "info", title: `Starts on ${agent.pin}` }, "pinned"),
      agent.locked && h(Badge, { tone: "muted", title: "AI suggestions can't move it off its first model" }, "locked"),
      !agent.editable && h(Badge, { tone: "muted" }, "read-only"),
    ),
    first && h("span", { style: { fontFamily: MONO, fontSize: "10px", color: MUTED, overflowWrap: "anywhere" } }, `starts on ${first}`),
  );
}

function AgentsSection({ draft, setDraft, options, chains, baseChains }) {
  const [filter, setFilter] = useState("");
  const [view, setView] = useState("board");
  const [selectedId, setSelectedId] = useState(null);
  const f = filter.trim().toLowerCase();
  const agents = draft.agents.filter((a) => !f || a.name.toLowerCase().includes(f) || (a.roleGroup ?? "").includes(f));
  const updateAgent = (id) => (fn) => setDraft((d) => ({ ...d, agents: d.agents.map((a) => (a.id === id ? fn(a) : a)) }));
  const chainOf = (id) => (chains && Object.hasOwn(chains, id) ? chains[id] : (baseChains?.[id] ?? null));
  const row = (a) => h(AgentConfigRow, { key: a.id, agent: a, draft, options, chain: chainOf(a.id), baseChain: baseChains?.[a.id] ?? null, update: updateAgent(a.id) });
  const groups = Object.keys(draft.roleGroups);
  const readOnly = agents.filter((a) => !a.editable);
  const selected = draft.agents.find((a) => a.id === selectedId) ?? null;
  const toggle = (id) => setSelectedId((cur) => (cur === id ? null : id));

  const column = (g) => {
    const members = agents.filter((a) => a.editable && a.roleGroup === g);
    const def = draft.roleGroups[g];
    return h(
      DropZone,
      {
        key: g,
        accepts: (it) => it.type === "agent" && draft.agents.find((a) => a.id === it.id)?.roleGroup !== g,
        onDrop: (it) => {
          updateAgent(it.id)((a) => ({ ...a, roleGroup: g }));
          setSelectedId(it.id);
        },
        style: columnStyle,
      },
      h(
        "div",
        { style: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "6px" } },
        h("span", { style: { fontSize: "12px", fontWeight: 600, overflowWrap: "anywhere" } }, g),
        h("span", { style: { fontSize: "11px", color: MUTED, whiteSpace: "nowrap" } }, `${members.length}${def?.priority ? ` · ${TIER_LABELS[def.priority] ?? def.priority}` : ""}`),
      ),
      members.length ? members.map((a) => h(AgentCard, { key: a.id, agent: a, selected: a.id === selectedId, onSelect: () => toggle(a.id), chain: chainOf(a.id) })) : h(Muted, null, f ? "No match" : "Drop an agent here"),
    );
  };

  return h(
    Panel,
    null,
    h(
      SectionTitle,
      {
        right: h(
          "span",
          { style: { display: "inline-flex", gap: "6px", alignItems: "center" } },
          h(Button, { variant: view === "board" ? "primary" : "default", onClick: () => setView("board") }, "Board"),
          h(Button, { variant: view === "list" ? "primary" : "default", onClick: () => setView("list") }, "List"),
          h("input", { placeholder: "Filter by name or group", value: filter, onChange: (e) => setFilter(e.target.value), style: { ...inputStyle, width: "180px" } }),
        ),
      },
      `Agents (${draft.agents.length})`,
    ),
    view === "board"
      ? h(Muted, null, "Each column is a role group, which decides the order of models an agent tries. Drag an agent to another column to change its group. Click an agent to edit its pin, tier, lock and effort; its chain shows below.")
      : h(Muted, null, "Each agent's chain is its order of models: it starts on the first and moves right when a subscription runs low. Blue lines show the chain your draft would give."),
    view === "board"
      ? h(
          React.Fragment,
          null,
          h(
            "div",
            { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "8px", alignItems: "start" } },
            groups.map(column),
            readOnly.length > 0 &&
              h(
                "div",
                { key: "__readonly", style: { ...columnStyle, backgroundColor: "rgba(128,128,128,0.05)" } },
                h("span", { style: { fontSize: "12px", fontWeight: 600 } }, `Hand-written (${readOnly.length})`),
                readOnly.map((a) => h(AgentCard, { key: a.id, agent: a, selected: a.id === selectedId, onSelect: () => toggle(a.id), chain: chainOf(a.id) })),
              ),
          ),
          selected
            ? h(
                "div",
                { style: { display: "grid", gap: "4px", padding: "4px 10px", borderRadius: "8px", border: `1px solid ${TONES.info.border}` } },
                h(
                  "div",
                  { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", paddingTop: "4px" } },
                  h(Muted, null, "Editing"),
                  h(Button, { onClick: () => setSelectedId(null) }, "Close"),
                ),
                row(selected),
              )
            : h(Muted, null, "Click an agent to edit it."),
        )
      : agents.map(row),
  );
}

// ---- Guards ---------------------------------------------------------------

// ---- How switching works ---------------------------------------------------

function switchingRules(g, mode) {
  const t = g.thresholds;
  const f = g.flexible;
  const forecast = g.forecast.enabled ? ` or when the forecast says it will be full within ${g.forecast.leadHours} h` : "";
  const share = Math.round((g.balance.maxShare ?? 0.6) * 100);
  const peer =
    mode === "simple"
      ? `When it has to move within a rank, it takes the least used subscription right now${g.balance.enabled ? `, skipping one that already carries ${share}% of agents` : ""}.`
      : g.balance.enabled
        ? `When it has to move within a rank, it takes the subscription with the most usage left per hour before its reset, skipping one that already carries ${share}% of agents.`
        : "When it has to move within a rank, it takes the next model in its chain.";
  return [
    "Every 3 minutes, each idle agent starts at the top of its chain: its pin if it has one, then its group's order, best rank first.",
    `It skips a model whose subscription is full: ${t.hardPct}% or more, a usage-limit error in the last ${t.reactiveCooldownMin} minutes, or usage that can't be read.`,
    mode === "simple"
      ? `It can also leave a model early, but only for another model of the same rank, never a lower one. The tier alone decides: Critical leaves only when full. Standard leaves at ${t.softPct}%${forecast}. Flexible leaves at ${f.softPct}% and counts ${f.hardPct}% as full.`
      : `It can also leave a model early, but only for another model of the same rank, never a lower one: at ${t.softPct}% when its group has "soft shift" on${forecast}. Critical agents never leave early. Flexible agents count ${f.hardPct}% as full and ${f.softPct}% as the soft limit.`,
    `${peer} An agent already on a usable model of the same rank stays where it is, because every switch starts a new session.`,
    `It goes back to a better model only once that subscription is at ${t.restorePct}% or less (${f.restorePct}% for Flexible), so agents don't bounce back and forth.`,
    "A running agent finishes its task before it moves.",
  ];
}

function DryRunList({ sim, max = 12 }) {
  if (!sim) return h(Muted, null, "Checking against the latest usage reading…");
  if (sim.error) return h(Muted, { style: { color: TONES.warn.fg } }, `Dry run unavailable: ${sim.error}`);
  if (sim.note) return h(Muted, null, sim.note);
  if (!sim.moves.length) return h(Muted, null, `With the latest usage reading, all ${sim.checked} agents would stay where they'd be today.`);
  return h(
    "div",
    { style: { display: "grid", gap: "4px" } },
    h("div", { style: { fontSize: "12px", fontWeight: 600 } }, `With the latest usage reading, ${sim.moves.length} of ${sim.checked} agents would be placed differently`),
    sim.moves.slice(0, max).map((m) =>
      h(
        "div",
        { key: m.id, style: { display: "grid", gap: "1px", fontSize: "12px" } },
        h("span", null, `${m.name}: `, h(Mono, null, `${m.before ?? "—"} → ${m.after ?? "—"}`)),
        m.summary && h(Muted, null, m.summary),
      ),
    ),
    sim.moves.length > max && h(Muted, null, `…and ${sim.moves.length - max} more`),
  );
}

function SwitchingSection({ draft, setDraft, baseMode, sim }) {
  const g = draft.guards;
  const mode = g.switching?.mode === "simple" ? "simple" : "classic";
  const setMode = (m) => setDraft((d) => ({ ...d, guards: { ...d.guards, switching: { ...(d.guards.switching ?? {}), mode: m } } }));
  const card = (m, title, text) =>
    h(
      "button",
      {
        type: "button",
        onClick: () => setMode(m),
        "aria-pressed": mode === m,
        style: {
          textAlign: "left",
          display: "grid",
          gap: "4px",
          padding: "10px",
          borderRadius: "8px",
          cursor: "pointer",
          border: `1px solid ${mode === m ? TONES.info.border : BORDER}`,
          backgroundColor: mode === m ? TONES.info.bg : "transparent",
          color: "inherit",
          font: "inherit",
        },
      },
      h("span", { style: { fontSize: "13px", fontWeight: 600 } }, `${mode === m ? "● " : "○ "}${title}${baseMode === m ? " (in use)" : ""}`),
      h(Muted, null, text),
    );
  return h(
    "div",
    { style: { display: "grid", gap: "10px" } },
    h(
      Panel,
      null,
      h(SectionTitle, null, "Rules"),
      h(
        "div",
        { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "8px" } },
        card("classic", "Classic rules", "Today's behaviour. Early moves depend on each group's soft-shift switch; the replacement is picked by usage left per hour before reset."),
        card("simple", "Simpler rules", "The tier alone decides early moves (no per-group switch), and the replacement is the least used subscription. Easier to predict."),
      ),
      h(Muted, null, "Nothing changes until you apply. The dry run below shows who would land somewhere different."),
    ),
    h(
      Panel,
      null,
      h(SectionTitle, null, `How switching works (${mode === "simple" ? "simpler rules" : "classic rules"}, your numbers)`),
      h(
        "ol",
        { style: { margin: 0, paddingLeft: "18px", display: "grid", gap: "4px", fontSize: "12px", lineHeight: 1.5 } },
        switchingRules(g, mode).map((r, i) => h("li", { key: i }, r)),
      ),
      h(Muted, null, "On the dashboard, each agent's line says in plain words why it is on its model, and \"Why this model?\" under it shows its whole chain with live usage. The limits are under Guards."),
    ),
    h(Panel, null, h(SectionTitle, null, "Dry run"), mode === baseMode && !sim?.moves?.length ? h(Muted, null, "Pick the other rules above (or change anything else) to see which agents would move.") : h(DryRunList, { sim })),
  );
}

function GuardsSection({ draft, setDraft }) {
  const g = draft.guards;
  const set = (section, key) => (v) => setDraft((d) => ({ ...d, guards: { ...d.guards, [section]: { ...d.guards[section], [key]: v } } }));
  const grid = { display: "flex", flexWrap: "wrap", gap: "12px", alignItems: "end" };
  const toggleProtected = (id, on) =>
    setDraft((d) => {
      const list = d.guards.protectedModels.filter((x) => x !== id);
      return { ...d, guards: { ...d.guards, protectedModels: on ? [...list, id] : list } };
    });
  return h(
    "div",
    { style: { display: "grid", gap: "10px" } },
    h(
      Panel,
      null,
      h(SectionTitle, null, "Usage limits"),
      h(
        "div",
        { style: grid },
        h(Field, { label: "Soft limit %", hint: "high-volume roles shift to a peer" }, h(NumberField, { value: g.thresholds.softPct, min: 1, max: 100, onChange: set("thresholds", "softPct") })),
        h(Field, { label: "Hard limit %", hint: "agents leave the subscription" }, h(NumberField, { value: g.thresholds.hardPct, min: 1, max: 100, onChange: set("thresholds", "hardPct") })),
        h(Field, { label: "Return below %", hint: "agents go back home" }, h(NumberField, { value: g.thresholds.restorePct, min: 1, max: 100, onChange: set("thresholds", "restorePct") })),
        h(Field, { label: "Quota-error cooldown (min)" }, h(NumberField, { value: g.thresholds.reactiveCooldownMin, min: 1, max: 1440, onChange: set("thresholds", "reactiveCooldownMin") })),
      ),
      h(SectionTitle, null, "Flexible tier"),
      h(
        "div",
        { style: grid },
        h(Field, { label: "Soft %" }, h(NumberField, { value: g.flexible.softPct, min: 1, max: 100, onChange: set("flexible", "softPct") })),
        h(Field, { label: "Hard %" }, h(NumberField, { value: g.flexible.hardPct, min: 1, max: 100, onChange: set("flexible", "hardPct") })),
        h(Field, { label: "Return below %" }, h(NumberField, { value: g.flexible.restorePct, min: 1, max: 100, onChange: set("flexible", "restorePct") })),
      ),
      h(Muted, null, "Flexible agents give way earlier so critical agents keep their best models."),
    ),
    h(
      Panel,
      null,
      h(SectionTitle, null, "Forecast, load spreading and alerts"),
      h(
        "div",
        { style: grid },
        h(Toggle, { checked: g.forecast.enabled, label: "Forecast usage", onChange: set("forecast", "enabled") }),
        h(Field, { label: "Act when the limit is within (h)" }, h(NumberField, { value: g.forecast.leadHours, step: 0.5, min: 0.5, max: 48, disabled: !g.forecast.enabled, onChange: set("forecast", "leadHours") })),
        h(Field, { label: "Burn rate over the last (h)" }, h(NumberField, { value: g.forecast.windowHours, step: 0.5, min: 0.5, max: 48, disabled: !g.forecast.enabled, onChange: set("forecast", "windowHours") })),
      ),
      h(
        "div",
        { style: grid },
        h(Toggle, { checked: g.balance.enabled, label: "Spread load across subscriptions", onChange: set("balance", "enabled") }),
        h(Field, { label: "Max share per subscription", hint: "0.6 = 60% of agents" }, h(NumberField, { value: g.balance.maxShare, step: 0.05, min: 0.05, max: 1, disabled: !g.balance.enabled, onChange: set("balance", "maxShare") })),
        h(Toggle, { checked: g.alerts.enabled, label: "Inbox alerts", onChange: set("alerts", "enabled") }),
      ),
    ),
    h(
      Panel,
      null,
      h(SectionTitle, null, "AI suggestion guardrails"),
      h(Muted, null, "Protected models can't be retired, held or re-ranked by AI suggestions. Your own edits here only get a warning."),
      h(
        "div",
        { style: { display: "flex", flexWrap: "wrap", gap: "10px" } },
        draft.models.map((m) => h(Toggle, { key: `${m.provider}:${m.id}`, checked: g.protectedModels.includes(m.id), label: h(Mono, null, m.id), onChange: (v) => toggleProtected(m.id, v) })),
      ),
      h(
        "div",
        { style: grid },
        h(Field, { label: "Canary runs" }, h(NumberField, { value: g.rollout.canaryRuns, min: 1, onChange: set("rollout", "canaryRuns") })),
        h(Field, { label: "Canary max hours" }, h(NumberField, { value: g.rollout.canaryMaxHours, min: 1, onChange: set("rollout", "canaryMaxHours") })),
        h(Field, { label: "Switches per check" }, h(NumberField, { value: g.rollout.maxSwitchesPerCheck, min: 1, onChange: set("rollout", "maxSwitchesPerCheck") })),
        h(Field, { label: "Roll back after failures" }, h(NumberField, { value: g.rollout.rollbackFailures, min: 1, onChange: set("rollout", "rollbackFailures") })),
        h(Field, { label: "…in the last N runs" }, h(NumberField, { value: g.rollout.rollbackWindow, min: 1, onChange: set("rollout", "rollbackWindow") })),
      ),
    ),
  );
}

// ---- Models ---------------------------------------------------------------

const STATUS_LABELS = { active: "active", on_hold: "on hold", retired: "retired" };

// ---- Drag and drop ---------------------------------------------------------
// Native HTML5 drag and drop. What is being dragged lives here (dragover events
// can't read the data), and each drop zone decides whether it accepts it.

let dragItem = null;

function Draggable({ item, disabled, children, style, title, ...rest }) {
  return h(
    "div",
    {
      ...rest,
      draggable: !disabled,
      title,
      onDragStart: (e) => {
        dragItem = item;
        e.stopPropagation();
        try {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", item.label ?? "");
        } catch {
          // some test environments have no dataTransfer
        }
      },
      onDragEnd: () => {
        dragItem = null;
      },
      style: { cursor: disabled ? "default" : "grab", ...style },
    },
    children,
  );
}

function DropZone({ accepts, onDrop, children, style, overStyle }) {
  const [over, setOver] = useState(false);
  const ok = () => dragItem !== null && accepts(dragItem);
  return h(
    "div",
    {
      onDragOver: (e) => {
        if (!ok()) return;
        e.preventDefault();
        e.stopPropagation();
        if (!over) setOver(true);
      },
      onDragLeave: (e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOver(false);
      },
      onDrop: (e) => {
        setOver(false);
        if (!ok()) return;
        e.preventDefault();
        e.stopPropagation();
        const item = dragItem;
        dragItem = null;
        onDrop(item);
      },
      style: { ...style, ...(over ? { outline: `2px dashed ${TONES.info.border}`, outlineOffset: "2px", backgroundColor: TONES.info.bg, ...overStyle } : null) },
    },
    children,
  );
}

export const modelKeyOf = (m) => `${m.provider}:${m.id}`;

/**
 * Move a model to a rank and/or status. With beforeKey (a model of the same
 * provider) it goes just before that one, so it is preferred over it; otherwise
 * after the last model of its provider at that rank. Order only matters among
 * one provider's models at one rank.
 */
export function placeModel(models, key, { rank = null, status = null, beforeKey = null } = {}) {
  const from = models.findIndex((m) => modelKeyOf(m) === key);
  if (from < 0) return models;
  const row = { ...models[from] };
  if (rank !== null && rank !== undefined) row.rank = Number(rank);
  if (status) row.status = status;
  const rest = models.filter((_, i) => i !== from);
  let at = beforeKey && beforeKey !== key ? rest.findIndex((m) => modelKeyOf(m) === beforeKey && m.provider === row.provider) : -1;
  if (at < 0) {
    let last = -1;
    rest.forEach((m, i) => {
      if (m.provider === row.provider && Number(m.rank) === Number(row.rank)) last = i;
    });
    at = last >= 0 ? last + 1 : rest.length;
  }
  rest.splice(at, 0, row);
  return rest;
}

/** Add a model found by a scan at a rank (active; it is smoke-tested when you apply). */
export function addScannedModel(models, { provider, id }, { rank, beforeKey = null } = {}) {
  if (models.some((m) => m.provider === provider && m.id === id)) return models;
  return placeModel([...models, { id, provider, rank: Number(rank), status: "active" }], `${provider}:${id}`, { rank, beforeKey });
}

/** Put a provider in a rank's try-order, before another one or last. */
export function placeProvider(list, provider, beforeProvider = null) {
  const rest = list.filter((p) => p !== provider);
  const at = beforeProvider && beforeProvider !== provider ? rest.indexOf(beforeProvider) : -1;
  rest.splice(at < 0 ? rest.length : at, 0, provider);
  return rest;
}

function moveRow(models, index, dir) {
  const row = models[index];
  const peers = models.map((m, i) => ({ m, i })).filter(({ m }) => m.provider === row.provider && Number(m.rank) === Number(row.rank) && m.status === row.status);
  const at = peers.findIndex(({ i }) => i === index);
  const other = peers[at + dir];
  if (!other) return models;
  const next = [...models];
  next[index] = other.m;
  next[other.i] = row;
  return next;
}

function ModelChip({ m, index, draft, setDraft, options, isNew, locked, maxRank }) {
  const setRow = (patch) =>
    setDraft((d) => ({
      ...d,
      models: d.models.map((x, i) => {
        if (i !== index) return x;
        const next = { ...x, ...patch };
        for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k];
        return next;
      }),
    }));
  const key = modelKeyOf(m);
  const peers = draft.models.filter((x) => x.provider === m.provider && Number(x.rank) === Number(m.rank) && x.status === m.status);
  const pos = peers.indexOf(m);
  const active = m.status === "active";
  const smoke = options.smoke?.[key];
  const efforts = options.modelEfforts?.[m.provider]?.[m.id] ?? options.efforts?.[m.provider];
  const groups = Object.keys(draft.roleGroups);
  const toggleGroup = (g, on) => {
    const list = (m.groups ?? []).filter((x) => x !== g);
    const next = on ? [...list, g] : list;
    setRow({ groups: next.length ? next : undefined });
  };
  return h(
    DropZone,
    {
      // Drop another model of the same subscription here to prefer it over this one.
      accepts: (it) => !locked && active && ((it.type === "model" && it.key !== key && it.provider === m.provider) || (it.type === "scan" && it.provider === m.provider)),
      onDrop: (it) =>
        setDraft((d) => ({
          ...d,
          models:
            it.type === "scan"
              ? addScannedModel(d.models, it, { rank: m.rank, beforeKey: key })
              : placeModel(d.models, it.key, { rank: m.rank, status: "active", beforeKey: key }),
        })),
      style: { borderRadius: "6px" },
    },
    h(
      Draggable,
      {
        item: { type: "model", key, provider: m.provider, label: m.id },
        disabled: locked,
        title: locked ? undefined : "Drag to another rank, or onto On hold / Retired",
        style: {
          display: "grid",
          gap: "4px",
          padding: "6px 8px",
          borderRadius: "6px",
          border: `1px solid ${isNew ? TONES.info.border : BORDER}`,
          backgroundColor: "var(--card, transparent)",
          opacity: active ? 1 : 0.75,
          minWidth: 0,
        },
      },
      h(
        "div",
        { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px" } },
        !locked && h("span", { "aria-hidden": true, style: { color: MUTED, fontSize: "11px" } }, "⋮⋮"),
        h(Mono, null, m.id),
        isNew && h(Badge, { tone: "info" }, "new"),
        active && peers.length > 1 && h(Badge, { tone: "muted", title: "Preference among this subscription's models at this rank" }, pos === 0 ? "preferred" : `choice ${pos + 1}`),
        !active && h(Badge, { tone: "muted" }, `rank ${m.rank}`),
        smoke && h(Badge, { tone: smoke.ok ? "ok" : "error", title: smoke.detail ?? "" }, smoke.ok ? "tested" : "test failed"),
      ),
      h(
        "div",
        { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px" } },
        efforts &&
          h(Select, {
            value: m.effort ?? "",
            disabled: locked,
            onChange: (v) => setRow({ effort: v || undefined }),
            options: [["", "effort: high (default)"], ...efforts.map((e) => [e, `effort: ${e}`]), ...(m.effort && !efforts.includes(m.effort) ? [[m.effort, `effort: ${m.effort}`]] : [])],
          }),
        active && peers.length > 1 && h(Button, { disabled: locked || pos === 0, title: "Prefer this model", onClick: () => setDraft((d) => ({ ...d, models: moveRow(d.models, index, -1) })) }, "↑"),
        active && peers.length > 1 && h(Button, { disabled: locked || pos === peers.length - 1, title: "Prefer it less", onClick: () => setDraft((d) => ({ ...d, models: moveRow(d.models, index, 1) })) }, "↓"),
        isNew && h(Button, { onClick: () => setDraft((d) => ({ ...d, models: d.models.filter((_, i) => i !== index) })) }, "Remove"),
      ),
      h(
        "details",
        null,
        h("summary", { style: { fontSize: "11px", color: MUTED, cursor: "pointer" } }, m.groups?.length ? `only for ${m.groups.join(", ")}` : "used by all groups"),
        h(
          "div",
          { style: { display: "flex", flexWrap: "wrap", gap: "8px", paddingTop: "4px", alignItems: "center" } },
          h(Select, { value: String(m.rank), disabled: locked, onChange: (v) => setRow({ rank: Number(v) }), options: Array.from({ length: maxRank + 1 }, (_, i) => [String(i + 1), `rank ${i + 1}`]) }),
          h(Select, { value: m.status, disabled: locked, onChange: (v) => setRow({ status: v }), options: Object.entries(STATUS_LABELS) }),
          groups.map((g) => h(Toggle, { key: g, checked: (m.groups ?? []).includes(g), disabled: locked, label: g, onChange: (on) => toggleGroup(g, on) })),
        ),
      ),
    ),
  );
}

function AddModel({ draft, setDraft, options, locked }) {
  const [provider, setProvider] = useState("codex");
  const [model, setModel] = useState("");
  const [rank, setRank] = useState("1");
  const inTable = new Set(draft.models.filter((m) => m.provider === provider).map((m) => m.id));
  const offered = (options.available?.[provider] ?? []).filter((id) => !inTable.has(id));
  const id = model.trim();
  const add = () => {
    const row = { id, provider, rank: Number(rank), status: "active" };
    setDraft((d) => {
      // Like an AI "add": goes before existing rows of the same provider and rank, so it's preferred.
      const at = d.models.findIndex((m) => m.provider === provider && Number(m.rank) === row.rank && !m.groups);
      const models = [...d.models];
      if (at >= 0) models.splice(at, 0, row);
      else models.push(row);
      return { ...d, models };
    });
    setModel("");
  };
  return h(
    "div",
    { style: { display: "flex", flexWrap: "wrap", alignItems: "end", gap: "8px" } },
    h(Field, { label: "Provider" }, h(Select, { value: provider, disabled: locked, onChange: (v) => { setProvider(v); setModel(""); }, options: (options.providers ?? ["claude", "codex", "gemini"]).map((p) => [p, PROVIDER_LABELS[p] ?? p]) })),
    h(
      Field,
      { label: "Model", hint: offered.length ? "found by the last scan, or type one" : "type the model id" },
      h("input", { list: "qr-offered-models", value: model, disabled: locked, placeholder: offered[0] ?? "model id", onChange: (e) => setModel(e.target.value), style: { ...inputStyle, width: "220px" } }),
      h("datalist", { id: "qr-offered-models" }, offered.map((o) => h("option", { key: o, value: o }))),
    ),
    h(Field, { label: "Rank" }, h(Select, { value: rank, disabled: locked, onChange: setRank, options: [1, 2, 3, 4].map((r) => [String(r), `rank ${r}`]) })),
    h(Button, { disabled: locked || !/^[\w.:@/-]{2,80}$/.test(id) || inTable.has(id), onClick: add }, "Add model"),
  );
}

const columnStyle = { display: "grid", gap: "6px", alignContent: "start", padding: "8px", borderRadius: "8px", border: `1px solid ${BORDER}`, minWidth: 0, minHeight: "80px" };

function ModelsSection({ draft, setDraft, options, baseModels, locked }) {
  const providers = options.providers ?? ["claude", "codex", "gemini"];
  const activeRanks = [...new Set(draft.models.filter((m) => m.status === "active").map((m) => Number(m.rank)))].sort((a, b) => a - b);
  const maxRank = Math.max(1, ...draft.models.map((m) => Number(m.rank)));
  const ranks = activeRanks.length ? activeRanks : [1];
  const newRank = Math.max(...ranks) + 1;
  const baseKeys = new Set((baseModels ?? []).map(modelKeyOf));
  const indexed = draft.models.map((m, index) => ({ m, index }));
  const chip = ({ m, index }) => h(ModelChip, { key: modelKeyOf(m), m, index, draft, setDraft, options, isNew: !baseKeys.has(modelKeyOf(m)), locked, maxRank: Math.max(maxRank, newRank - 1) });
  const inTable = new Set(draft.models.map(modelKeyOf));
  const scanned = providers.flatMap((p) => (options.available?.[p] ?? []).filter((id) => !inTable.has(`${p}:${id}`)).map((id) => ({ provider: p, id })));

  const dropOnRank = (rank) => (it) =>
    setDraft((d) => ({ ...d, models: it.type === "scan" ? addScannedModel(d.models, it, { rank }) : placeModel(d.models, it.key, { rank, status: "active" }) }));
  const dropOnStatus = (status) => (it) => setDraft((d) => ({ ...d, models: placeModel(d.models, it.key, { status }) }));
  const acceptsModel = (it) => !locked && (it.type === "model" || it.type === "scan");

  const rankColumn = (rank, { empty = false } = {}) =>
    h(
      DropZone,
      { key: `rank-${rank}`, accepts: acceptsModel, onDrop: dropOnRank(rank), style: { ...columnStyle, borderStyle: empty ? "dashed" : "solid" } },
      h("span", { style: { fontSize: "12px", fontWeight: 600 } }, empty ? `+ Rank ${rank}` : `Rank ${rank}${rank === 1 ? " (best)" : ""}`),
      empty
        ? h(Muted, null, "Drop a model here to start a new, lower rank.")
        : providers.map((p) => {
            const rows = indexed.filter(({ m }) => m.status === "active" && m.provider === p && Number(m.rank) === rank);
            if (!rows.length) return null;
            return h(
              "div",
              { key: p, style: { display: "grid", gap: "4px" } },
              h("span", { style: { fontSize: "11px", color: MUTED } }, PROVIDER_LABELS[p] ?? p),
              rows.map(chip),
            );
          }),
    );

  const statusColumn = (status, label, hint) => {
    const rows = indexed.filter(({ m }) => m.status === status);
    return h(
      DropZone,
      { key: status, accepts: (it) => !locked && it.type === "model", onDrop: dropOnStatus(status), style: { ...columnStyle, backgroundColor: "rgba(128,128,128,0.05)" } },
      h("span", { style: { fontSize: "12px", fontWeight: 600 } }, `${label} (${rows.length})`),
      rows.length ? rows.map(chip) : h(Muted, null, hint),
    );
  };

  return h(
    Panel,
    null,
    h(SectionTitle, null, "Model ranking"),
    h(
      Muted,
      null,
      "Drag a model to another rank column to change its rank. Rank 1 is the best: agents try every rank-1 model across your subscriptions before dropping to rank 2. Drop a model on another one from the same subscription to prefer it. Drop it on On hold or Retired to stop using it; drag it back to use it again. The arrows and the menus under each model do the same without dragging.",
    ),
    locked && h(Muted, { style: { color: TONES.info.fg } }, "Locked while a model change rolls out."),
    h(
      "div",
      { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: "8px", alignItems: "start" } },
      ranks.map((r) => rankColumn(r)),
      !locked && rankColumn(newRank, { empty: true }),
      statusColumn("on_hold", "On hold", "Drop a model here to pause it. Its rank is kept."),
      statusColumn("retired", "Retired", "Drop a model here to stop using it for good. It stays listed so you can bring it back."),
    ),
    scanned.length > 0 &&
      h(
        "div",
        { style: { display: "grid", gap: "6px", paddingTop: "4px" } },
        h(SectionTitle, null, `Found by the last scan (${scanned.length})`),
        h(Muted, null, "Your subscriptions offer these, but the table doesn't use them yet. Drag one onto a rank to try it; it answers a one-line test prompt when you apply."),
        h(
          "div",
          { style: { display: "flex", flexWrap: "wrap", gap: "6px" } },
          scanned.map((s) =>
            h(
              Draggable,
              {
                key: `${s.provider}:${s.id}`,
                item: { type: "scan", provider: s.provider, id: s.id, label: s.id },
                disabled: locked,
                style: { display: "inline-flex", alignItems: "center", gap: "4px", padding: "3px 8px", borderRadius: "6px", border: `1px dashed ${BORDER}`, fontSize: "11px" },
              },
              h("span", { "aria-hidden": true, style: { color: MUTED } }, "⋮⋮"),
              h(Mono, null, s.id),
              h("span", { style: { color: MUTED } }, PROVIDER_LABELS[s.provider] ?? s.provider),
            ),
          ),
        ),
      ),
    h(SectionTitle, null, "Add a model by name"),
    h(AddModel, { draft, setDraft, options, locked }),
    h(Muted, null, "A model only goes active after it answers a one-line test prompt through its real CLI. That runs when you apply."),
  );
}

// ---- Fallback order -------------------------------------------------------

function exampleAgent(draft, group, chains) {
  const members = draft.agents.filter((a) => a.roleGroup === group && a.editable !== false);
  return members.find((a) => !a.pin && chains?.[a.id]) ?? members.find((a) => chains?.[a.id]) ?? null;
}

function GroupCard({ name, def, draft, setDraft, providersAll, locked, chains, baseChains }) {
  const users = draft.agents.filter((a) => a.roleGroup === name).length;
  const usedByModels = draft.models.some((m) => (m.groups ?? []).includes(name));
  const ranks = Object.keys(def.ranks ?? {}).sort((a, b) => Number(a) - Number(b));
  const setDef = (fn) => setDraft((d) => ({ ...d, roleGroups: { ...d.roleGroups, [name]: fn(d.roleGroups[name]) } }));
  const setRank = (r, list) => setDef((g) => ({ ...g, ranks: { ...g.ranks, [r]: list } }));
  const missingRanks = [1, 2, 3, 4, 5].map(String).filter((r) => !ranks.includes(r));
  const example = exampleAgent(draft, name, chains);
  const chipStyle = { display: "inline-flex", alignItems: "center", gap: "2px", padding: "2px 4px", border: `1px solid ${BORDER}`, borderRadius: "6px", backgroundColor: "var(--card, transparent)" };
  return h(
    Panel,
    null,
    h(
      "div",
      { style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "8px" } },
      h("span", { style: { fontSize: "13px", fontWeight: 600 } }, name, h("span", { style: { color: MUTED, fontWeight: 400, fontSize: "11px" } }, ` ${users} agent${users === 1 ? "" : "s"}`)),
      h(
        "span",
        { style: { display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: "8px" } },
        h(Select, {
          value: def.priority ?? "standard",
          disabled: locked,
          onChange: (v) =>
            setDef((g) => {
              const next = { ...g, priority: v };
              if (v === "standard") delete next.priority;
              return next;
            }),
          options: ["critical", "standard", "flexible"].map((t) => [t, `tier: ${TIER_LABELS[t]}`]),
        }),
        h(Toggle, {
          checked: Boolean(def.softShiftPeak),
          disabled: locked || draft.guards?.switching?.mode === "simple",
          label: "soft shift",
          title:
            draft.guards?.switching?.mode === "simple"
              ? "Not used with the simpler rules: the tier decides early moves (see How switching works)"
              : "At the soft limit, move to a healthier same-rank peer before the hard limit",
          onChange: (v) =>
            setDef((g) => {
              const next = { ...g, softShiftPeak: v };
              if (!v) delete next.softShiftPeak;
              return next;
            }),
        }),
        h(
          Button,
          {
            disabled: locked || users > 0 || usedByModels,
            title: users > 0 ? "Move its agents to another group first" : usedByModels ? "A model is limited to this group" : "Delete this group",
            onClick: () =>
              setDraft((d) => {
                const roleGroups = { ...d.roleGroups };
                delete roleGroups[name];
                return { ...d, roleGroups };
              }),
          },
          "Delete",
        ),
      ),
    ),
    ranks.map((r) => {
      const list = def.ranks[r] ?? [];
      const missing = providersAll.filter((p) => !list.includes(p));
      const move = (i, dir) => {
        const next = [...list];
        [next[i], next[i + dir]] = [next[i + dir], next[i]];
        setRank(r, next);
      };
      const mine = (it) => !locked && it.type === "provider" && it.group === name && it.rank === r;
      return h(
        "div",
        { key: r, style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px", fontSize: "12px" } },
        h("span", { style: { width: "52px", color: MUTED } }, `Rank ${r}`),
        h(
          DropZone,
          {
            accepts: mine,
            onDrop: (it) => setRank(r, placeProvider(list, it.provider)),
            style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px", padding: "2px", borderRadius: "6px", minHeight: "28px" },
          },
          list.map((p, i) =>
            h(
              DropZone,
              { key: p, accepts: (it) => mine(it) && it.provider !== p, onDrop: (it) => setRank(r, placeProvider(list, it.provider, p)), style: { borderRadius: "6px" } },
              h(
                Draggable,
                { item: { type: "provider", group: name, rank: r, provider: p, label: p }, disabled: locked, title: locked ? undefined : "Drag to change the order", style: chipStyle },
                !locked && h("span", { "aria-hidden": true, style: { color: MUTED, fontSize: "11px", paddingLeft: "2px" } }, "⋮⋮"),
                h(Button, { disabled: locked || i === 0, title: "Try earlier", onClick: () => move(i, -1) }, "←"),
                h("span", { style: { padding: "0 4px" } }, `${i + 1}. ${PROVIDER_LABELS[p] ?? p}`),
                h(Button, { disabled: locked || i === list.length - 1, title: "Try later", onClick: () => move(i, 1) }, "→"),
                h(Button, { disabled: locked || list.length === 1, title: "Don't use this provider at this rank", onClick: () => setRank(r, list.filter((x) => x !== p)) }, "×"),
              ),
            ),
          ),
        ),
        h(
          DropZone,
          {
            accepts: (it) => mine(it) && list.includes(it.provider) && list.length > 1,
            onDrop: (it) => setRank(r, list.filter((x) => x !== it.provider)),
            style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px", padding: "2px 6px", borderRadius: "6px", border: `1px dashed ${BORDER}`, minHeight: "24px" },
          },
          h("span", { style: { color: MUTED, fontSize: "11px" } }, missing.length ? "not used:" : "drop here to stop using"),
          missing.map((p) =>
            h(
              Draggable,
              { key: p, item: { type: "provider", group: name, rank: r, provider: p, label: p }, disabled: locked, title: "Drag into the order to use it", style: { ...chipStyle, borderStyle: "dashed", color: MUTED, padding: "2px 6px" } },
              PROVIDER_LABELS[p] ?? p,
            ),
          ),
        ),
        ranks.length > 1 &&
          h(
            Button,
            {
              disabled: locked,
              title: "Remove this rank from the group",
              onClick: () =>
                setDef((g) => {
                  const next = { ...g.ranks };
                  delete next[r];
                  return { ...g, ranks: next };
                }),
            },
            "Remove rank",
          ),
      );
    }),
    missingRanks.length > 0 &&
      h(
        "div",
        null,
        h(Select, {
          value: "",
          disabled: locked,
          onChange: (v) => v && setRank(v, [...providersAll]),
          options: [["", "+ add a rank"], ...missingRanks.map((r) => [r, `rank ${r}`])],
        }),
      ),
    example &&
      h(
        "div",
        { style: { display: "grid", gap: "2px", paddingTop: "4px", borderTop: `1px solid ${BORDER}` } },
        h(Muted, null, `Result for ${example.name}${example.pin ? ` (pinned to ${example.pin})` : ""}: the models it tries, in order`),
        h(ChainLine, { labels: chains?.[example.id] ?? null, before: baseChains?.[example.id] ?? null }),
      ),
  );
}

function FallbackSection({ draft, setDraft, options, locked, chains, baseChains }) {
  const providersAll = options.providers ?? ["claude", "codex", "gemini"];
  const [newName, setNewName] = useState("");
  const [copyFrom, setCopyFrom] = useState(Object.keys(draft.roleGroups)[0] ?? "");
  const name = newName.trim();
  const valid = /^[a-z][a-z0-9_]{0,39}$/.test(name) && !draft.roleGroups[name];
  return h(
    "div",
    { style: { display: "grid", gap: "10px" } },
    h(
      Panel,
      null,
      h(SectionTitle, null, "Fallback order by role group"),
      h(Muted, null, "For each rank, agents in a group try subscriptions left to right. Drag a subscription to reorder it, drag it to \"not used\" to skip it at that rank, or drag it back in. A pinned agent starts on its pin, then follows this order. Each card shows the result for one of its agents."),
      locked && h(Muted, { style: { color: TONES.info.fg } }, "Locked while a model change rolls out."),
      h(
        "div",
        { style: { display: "flex", flexWrap: "wrap", alignItems: "end", gap: "8px" } },
        h(Field, { label: "New group name", hint: "lowercase, digits and _" }, h("input", { value: newName, disabled: locked, onChange: (e) => setNewName(e.target.value), placeholder: "e.g. claude_review", style: { ...inputStyle, width: "180px" } })),
        h(Field, { label: "Copy order from" }, h(Select, { value: copyFrom, disabled: locked, onChange: setCopyFrom, options: Object.keys(draft.roleGroups).map((g) => [g, g]) })),
        h(
          Button,
          {
            disabled: locked || !valid || !draft.roleGroups[copyFrom],
            onClick: () => {
              setDraft((d) => ({ ...d, roleGroups: { ...d.roleGroups, [name]: cloneJson(d.roleGroups[copyFrom]) } }));
              setNewName("");
            },
          },
          "Create group",
        ),
      ),
    ),
    Object.entries(draft.roleGroups).map(([g, def]) => h(GroupCard, { key: g, name: g, def, draft, setDraft, providersAll, locked, chains, baseChains })),
  );
}

// ---- Change bar and preview ----------------------------------------------

function PreviewPanel({ preview, sim, confirm, setConfirm, careful, setCareful }) {
  if (!preview) return h(Muted, null, "Checking…");
  return h(
    "div",
    { style: { display: "grid", gap: "6px", maxHeight: "45vh", overflowY: "auto" } },
    preview.errors.length > 0 &&
      h(
        "div",
        { style: { display: "grid", gap: "2px" } },
        h("div", { style: { fontSize: "12px", fontWeight: 600, color: TONES.error.fg } }, "Fix before saving"),
        preview.errors.map((e, i) => h(Muted, { key: i, style: { color: TONES.error.fg } }, `• ${e}`)),
      ),
    preview.warnings.length > 0 &&
      h(
        "div",
        { style: { display: "grid", gap: "2px" } },
        h("div", { style: { fontSize: "12px", fontWeight: 600, color: TONES.warn.fg } }, "Warnings"),
        preview.warnings.map((w, i) => h(Muted, { key: i, style: { color: TONES.warn.fg } }, `• ${w}`)),
        h(Toggle, { checked: confirm, onChange: setConfirm, label: "I've read these; save anyway" }),
      ),
    preview.existingWarnings?.length > 0 &&
      h(Muted, null, `Already in policy.json before this edit (no confirm needed): ${preview.existingWarnings.join("; ")}`),
    preview.needsSmoke?.length > 0 && h(Muted, { style: { color: TONES.info.fg } }, `On save, ${preview.needsSmoke.join(", ")} must answer a one-line test prompt first (this can take a minute).`),
    h(
      "div",
      { style: { display: "grid", gap: "2px" } },
      h("div", { style: { fontSize: "12px", fontWeight: 600 } }, "Changes"),
      preview.changes.map((c, i) => h("div", { key: i, style: { fontSize: "12px" } }, `• ${c}`)),
    ),
    preview.affected.length > 0 &&
      h(
        "div",
        { style: { display: "grid", gap: "3px" } },
        h("div", { style: { fontSize: "12px", fontWeight: 600 } }, `Agents whose chain changes (${preview.affected.length})`),
        preview.affected.map((a) =>
          h(
            "div",
            { key: a.id, style: { fontSize: "12px" } },
            h("span", null, `${a.name}${a.peakChanged ? "" : " (fallbacks only)"}: `),
            h(Mono, null, `${a.before[0] ?? "—"} → ${a.after[0]}`),
          ),
        ),
        h(Muted, null, "Idle agents switch on the next check; running agents finish their work first."),
      ),
    preview.errors.length === 0 &&
      h("div", { style: { display: "grid", gap: "2px", paddingTop: "4px", borderTop: `1px solid ${BORDER}` } }, h("div", { style: { fontSize: "12px", fontWeight: 600 } }, "Dry run"), h(DryRunList, { sim, max: 8 })),
    preview.tableChanged && h(Toggle, { checked: careful, onChange: setCareful, label: "Roll out carefully: move one agent per group first and the rest after clean runs" }),
  );
}

function ChangeBar({ count, preview, sim, busy, open, setOpen, onDiscard, onApply, confirm, setConfirm, careful, setCareful }) {
  const switching = preview?.affected?.filter((a) => a.peakChanged).length ?? 0;
  const blocked = !preview || preview.errors.length > 0 || (preview.warnings.length > 0 && !confirm);
  return h(
    "div",
    {
      style: {
        position: "sticky",
        bottom: 0,
        zIndex: 5,
        display: "grid",
        gap: "8px",
        padding: "10px 12px",
        borderRadius: "8px",
        border: `1px solid ${preview?.errors?.length ? TONES.error.border : TONES.info.border}`,
        background: "var(--card, var(--background, #111))",
        boxShadow: "0 -4px 16px rgba(0,0,0,0.25)",
      },
    },
    h(
      "div",
      { style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "8px" } },
      h(
        "span",
        { style: { fontSize: "12px" } },
        `${count} unsaved change${count === 1 ? "" : "s"}`,
        preview ? ` · ${switching} agent${switching === 1 ? "" : "s"} would switch model or effort` : "",
        preview?.errors?.length ? h("span", { style: { color: TONES.error.fg } }, ` · ${preview.errors.length} problem${preview.errors.length === 1 ? "" : "s"}`) : null,
      ),
      h(
        "span",
        { style: { display: "inline-flex", gap: "6px" } },
        h(Button, { onClick: () => setOpen(!open) }, open ? "Hide preview" : "Preview"),
        h(Button, { disabled: Boolean(busy), onClick: onDiscard }, "Discard"),
        h(
          Button,
          { variant: "primary", disabled: Boolean(busy) || blocked, title: blocked ? "Open the preview to see what needs attention" : undefined, onClick: onApply },
          busy === "apply" ? "Saving…" : "Apply",
        ),
      ),
    ),
    open && h(PreviewPanel, { preview, sim, confirm, setConfirm, careful, setCareful }),
  );
}

// ---- Page -----------------------------------------------------------------

const SECTIONS = [
  ["agents", "Agents"],
  ["models", "Models"],
  ["fallback", "Fallback order"],
  ["switching", "How switching works"],
  ["guards", "Guards"],
];

export function QuotaRouterSettingsPage({ context }) {
  const { data, loading, error, refresh } = usePluginData("config", {});
  const runConfig = usePluginAction("config");
  const pushToast = usePluginToast();

  const [base, setBase] = useState(null);
  const [draft, setDraft] = useState(null);
  const [preview, setPreview] = useState(null);
  const [sim, setSim] = useState(null);
  const [section, setSection] = useState("agents");
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [careful, setCareful] = useState(false);
  const [busy, setBusy] = useState(null);
  const [actionError, setActionError] = useState(null);
  const previewSeq = useRef(0);

  const dirty = Boolean(base && draft && !sameJson(base.view, draft));

  // Take fresh data from the worker unless there are unsaved edits.
  useEffect(() => {
    if (!data) return;
    if (!base || !dirty) {
      setBase(data);
      setDraft(cloneJson(data.view));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const notify = useCallback(
    (title, body, tone = "info") => {
      try {
        pushToast({ title, body, tone });
      } catch {
        // host toast unavailable
      }
    },
    [pushToast],
  );

  // Ask the worker to check the draft shortly after each edit.
  useEffect(() => {
    if (!dirty) {
      setPreview(null);
      setSim(null);
      setConfirm(false);
      return undefined;
    }
    const seq = ++previewSeq.current;
    const t = setTimeout(async () => {
      let p = null;
      try {
        p = await runConfig({ kind: "preview", view: draft, baseVersion: base.version, companyId: context?.companyId });
        if (seq === previewSeq.current) setPreview(p);
      } catch (err) {
        if (seq === previewSeq.current) setActionError(err?.message || String(err));
      }
      // Dry run: where agents would land with this draft and the latest usage reading.
      if (!p || p.errors?.length) {
        if (seq === previewSeq.current) setSim(null);
        return;
      }
      try {
        const r = await runConfig({ kind: "simulate", view: draft, companyId: context?.companyId });
        if (seq === previewSeq.current) setSim(r);
      } catch (err) {
        if (seq === previewSeq.current) setSim({ error: err?.message || String(err) });
      }
    }, 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, dirty]);

  const discard = () => {
    setDraft(cloneJson(base.view));
    setPreview(null);
    setOpen(false);
    setActionError(null);
  };

  const reload = async () => {
    setBase(null);
    setDraft(null);
    setPreview(null);
    setActionError(null);
    const res = await runConfig({ kind: "read", companyId: context?.companyId }).catch((err) => {
      setActionError(err?.message || String(err));
      return null;
    });
    if (res) {
      setBase(res);
      setDraft(cloneJson(res.view));
    } else {
      refresh?.();
    }
  };

  const apply = async () => {
    setBusy("apply");
    setActionError(null);
    try {
      const res = await runConfig({ kind: "apply", view: draft, baseVersion: base.version, confirmWarnings: confirm, careful, companyId: context?.companyId });
      if (res?.config) {
        setBase(res.config);
        setDraft(cloneJson(res.config.view));
      }
      setPreview(null);
      setOpen(false);
      setConfirm(false);
      setCareful(false);
      notify("Quota Router settings saved", res?.saved ? `${res.summary}. Undo it from the Models tab's change history.` : "Nothing to save", "success");
    } catch (err) {
      const msg = err?.message || String(err);
      setActionError(msg);
      setOpen(true);
      notify("Quota Router settings not saved", msg, "error");
    } finally {
      setBusy(null);
    }
  };

  const changeCount = preview?.changes?.length ?? (dirty ? 1 : 0);
  const chains = preview?.chains ?? base?.chains;

  if (!base || !draft) {
    return h(
      "div",
      { style: { padding: "16px", display: "grid", gap: "8px" } },
      h("h1", { style: { fontSize: "18px", margin: 0 } }, "Quota Router settings"),
      error || actionError
        ? h(Muted, { style: { color: TONES.error.fg } }, String(error?.message ?? error ?? actionError))
        : h(Muted, null, loading ? "Loading…" : "No settings loaded"),
      (error || actionError) && h("div", null, h(Button, { onClick: reload }, "Try again")),
    );
  }

  return h(
    "div",
    { style: { padding: "16px", display: "grid", gap: "12px", maxWidth: "1200px", margin: "0 auto", minWidth: 0 } },
    h(
      "div",
      { style: { display: "flex", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", gap: "8px" } },
      h(
        "div",
        { style: { display: "grid", gap: "2px" } },
        h("h1", { style: { fontSize: "18px", fontWeight: 600, margin: 0 } }, "Quota Router settings"),
        h(Muted, null, "Changes stay in a draft until you apply them. Every save is backed up and can be undone from the Models tab's change history. Paperclip URL, company and CLI paths stay in policy.json."),
      ),
      h(Button, { disabled: Boolean(busy), onClick: reload, title: dirty ? "Reloading discards your draft" : undefined }, "Reload"),
    ),
    base.rolloutActive &&
      h(Panel, { style: { borderColor: TONES.info.border, backgroundColor: TONES.info.bg } }, h(Muted, null, "A model change is rolling out. Agent and guard edits are fine; model and fallback edits wait until it finishes or is rolled back.")),
    actionError && h(Panel, { style: { borderColor: TONES.error.border } }, h(Muted, { style: { color: TONES.error.fg } }, actionError)),
    h(
      "div",
      { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
      SECTIONS.map(([key, label]) => h(Button, { key, variant: section === key ? "primary" : "default", onClick: () => setSection(key) }, label)),
    ),
    section === "agents" && h(AgentsSection, { draft, setDraft, options: base.options ?? {}, chains, baseChains: base.chains }),
    section === "models" && h(ModelsSection, { draft, setDraft, options: base.options ?? {}, baseModels: base.view.models, locked: base.rolloutActive }),
    section === "fallback" && h(FallbackSection, { draft, setDraft, options: base.options ?? {}, locked: base.rolloutActive, chains, baseChains: base.chains }),
    section === "switching" && h(SwitchingSection, { draft, setDraft, baseMode: base.view.guards?.switching?.mode === "simple" ? "simple" : "classic", sim: dirty ? sim : null }),
    section === "guards" && h(GuardsSection, { draft, setDraft }),
    dirty &&
      h(ChangeBar, {
        count: changeCount,
        preview,
        sim,
        busy,
        open,
        setOpen,
        onDiscard: discard,
        onApply: apply,
        confirm,
        setConfirm,
        careful,
        setCareful,
      }),
  );
}
