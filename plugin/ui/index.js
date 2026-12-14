import React, { useCallback, useEffect, useState } from "react";
import { usePluginAction, usePluginData, usePluginToast } from "@paperclipai/plugin-sdk/ui";

const h = React.createElement;

function formatRelativeTime(iso) {
  if (!iso) return "Never";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso);
  const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}

function formatResetEta(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const diffMs = ms - Date.now();
  if (diffMs <= 0) return "resetting";
  const totalMin = Math.round(diffMs / 60_000);
  if (totalMin < 60) return `resets in ${totalMin}m`;
  const totalHr = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHr < 24) return `resets in ${totalHr}h ${remMin}m`;
  const days = Math.floor(totalHr / 24);
  const remHr = totalHr % 24;
  return `resets in ${days}d ${remHr}h`;
}

function shortAdapter(adapterType) {
  if (adapterType === "agy_local") return "agy";
  if (adapterType === "codex_local") return "codex";
  if (adapterType === "claude_local") return "claude";
  return adapterType || "-";
}

function meterColors(quota, thresholds) {
  const soft = thresholds?.softPct ?? 80;
  const hard = thresholds?.hardPct ?? 93;
  if (!quota.ok || quota.reactiveExhausted || (quota.worstUsedPct ?? 0) >= hard) {
    return { bar: "#ef4444", text: "#dc2626", bg: "rgba(239, 68, 68, 0.12)" };
  }
  if ((quota.worstUsedPct ?? 0) >= soft) {
    return { bar: "#f59e0b", text: "#d97706", bg: "rgba(245, 158, 11, 0.12)" };
  }
  return { bar: "#10b981", text: "#059669", bg: "rgba(16, 185, 129, 0.12)" };
}

function statusBadgeStyle(tone) {
  const palette = {
    ok: { color: "#059669", bg: "rgba(16, 185, 129, 0.14)", border: "rgba(16, 185, 129, 0.35)" },
    warn: { color: "#d97706", bg: "rgba(245, 158, 11, 0.14)", border: "rgba(245, 158, 11, 0.35)" },
    error: { color: "#dc2626", bg: "rgba(239, 68, 68, 0.14)", border: "rgba(239, 68, 68, 0.35)" },
    muted: {
      color: "var(--muted-foreground, #6b7280)",
      bg: "var(--muted, rgba(128,128,128,0.1))",
      border: "var(--border, rgba(128,128,128,0.25))",
    },
  };
  const c = palette[tone] || palette.muted;
  return {
    display: "inline-flex",
    alignItems: "center",
    padding: "2px 8px",
    borderRadius: "999px",
    fontSize: "11px",
    fontWeight: 600,
    lineHeight: 1.4,
    color: c.color,
    backgroundColor: c.bg,
    border: `1px solid ${c.border}`,
    whiteSpace: "nowrap",
  };
}

function buttonStyle(variant, disabled) {
  const isPrimary = variant === "primary";
  return {
    padding: "4px 10px",
    fontSize: "12px",
    fontWeight: 500,
    borderRadius: "6px",
    border: isPrimary ? "1px solid transparent" : "1px solid var(--border, rgba(128,128,128,0.3))",
    backgroundColor: isPrimary
      ? "var(--primary, #18181b)"
      : "var(--background, transparent)",
    color: isPrimary
      ? "var(--primary-foreground, #ffffff)"
      : "var(--foreground, inherit)",
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.55 : 1,
    lineHeight: 1.4,
  };
}

export function QuotaRouterDashboardWidget({ context }) {
  const { data: fetchedSnapshot, loading, error, refresh } = usePluginData("snapshot", {});
  const runRefreshAction = usePluginAction("refresh");
  const runDryRunAction = usePluginAction("dry-run");
  const runReconcileAction = usePluginAction("reconcile");
  const pushToast = usePluginToast();

  const [actionSnapshot, setActionSnapshot] = useState(null);
  const [busyAction, setBusyAction] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [dryRunPlan, setDryRunPlan] = useState(null);
  const [activeTab, setActiveTab] = useState(null);

  useEffect(() => {
    setActionSnapshot(null);
  }, [fetchedSnapshot]);

  useEffect(() => {
    const id = setInterval(() => {
      refresh();
    }, 60_000);
    return () => clearInterval(id);
  }, [refresh]);

  const snapshot = actionSnapshot ?? fetchedSnapshot;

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

  const handleRefresh = useCallback(async () => {
    setBusyAction("refresh");
    setActionError(null);
    try {
      const next = await runRefreshAction({ companyId: context?.companyId });
      setActionSnapshot(next);
      notify("Quota Router refreshed", "Live subscription meters updated.", "success");
    } catch (err) {
      const msg = err?.message || String(err);
      setActionError(msg);
      notify("Quota Router refresh failed", msg, "error");
    } finally {
      setBusyAction(null);
    }
  }, [context?.companyId, notify, runRefreshAction]);

  const handleDryRun = useCallback(async () => {
    setBusyAction("dry-run");
    setActionError(null);
    try {
      const res = await runDryRunAction({ companyId: context?.companyId });
      if (res?.snapshot) setActionSnapshot(res.snapshot);
      setDryRunPlan(res?.planned ?? null);
      const count = res?.planned?.wouldChange ?? 0;
      notify(
        "Dry run complete",
        count > 0 ? `${count} agent(s) would switch.` : "No agent switches needed.",
        "info",
      );
    } catch (err) {
      const msg = err?.message || String(err);
      setActionError(msg);
      notify("Dry run failed", msg, "error");
    } finally {
      setBusyAction(null);
    }
  }, [context?.companyId, notify, runDryRunAction]);

  const handleReconcile = useCallback(async () => {
    setBusyAction("reconcile");
    setActionError(null);
    try {
      const res = await runReconcileAction({ companyId: context?.companyId });
      if (res?.snapshot) setActionSnapshot(res.snapshot);
      setDryRunPlan(null);
      const changed = res?.applied?.changed ?? 0;
      const deferred = res?.applied?.deferred ?? 0;
      notify(
        "Reconciliation complete",
        `${changed} switched, ${deferred} deferred.`,
        changed > 0 ? "success" : "info",
      );
    } catch (err) {
      const msg = err?.message || String(err);
      setActionError(msg);
      notify("Reconcile failed", msg, "error");
    } finally {
      setBusyAction(null);
    }
  }, [context?.companyId, notify, runReconcileAction]);

  if (loading && !snapshot) {
    return h(
      "div",
      { style: { fontSize: "13px", color: "var(--muted-foreground, #6b7280)", padding: "8px 0" } },
      "Loading Quota Router...",
    );
  }

  if (error && !snapshot) {
    return h(
      "div",
      { style: { display: "grid", gap: "8px", fontSize: "13px" } },
      h("div", { style: { fontWeight: 600 } }, "Quota Router"),
      h(
        "div",
        { style: { color: "var(--destructive, #dc2626)" } },
        error.message || "Failed to load quota router state.",
      ),
      h(
        "div",
        null,
        h(
          "button",
          { type: "button", style: buttonStyle("default", false), onClick: () => refresh() },
          "Retry",
        ),
      ),
    );
  }

  const summary = snapshot?.summary ?? {
    total: 0,
    peak: 0,
    failover: 0,
    downgrade: 0,
    deferred: 0,
    running: 0,
    idle: 0,
    missing: 0,
    byAdapter: { agy_local: 0, codex_local: 0, claude_local: 0 },
  };
  const thresholds = snapshot?.thresholds ?? { softPct: 80, hardPct: 93, restorePct: 70 };
  const quotas = Array.isArray(snapshot?.quotas) ? snapshot.quotas : [];
  const agents = Array.isArray(snapshot?.agents) ? snapshot.agents : [];
  const history = Array.isArray(snapshot?.history) ? snapshot.history : [];
  const nonPeakAgents = agents.filter((a) => a.isFailover || a.isDowngrade || a.deferred || a.missing);

  let overallTone = "ok";
  let overallLabel = "All Peak";
  if (!snapshot?.ok) {
    overallTone = "error";
    overallLabel = "Error";
  } else if (summary.downgrade > 0) {
    overallTone = "error";
    overallLabel = `${summary.downgrade} Downgrade`;
  } else if (summary.failover > 0) {
    overallTone = "warn";
    overallLabel = `${summary.failover} Failover`;
  }

  const isBusy = busyAction !== null;

  return h(
    "div",
    { style: { display: "grid", gap: "12px", color: "var(--foreground, inherit)" } },
    // Header
    h(
      "div",
      {
        style: {
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
        },
      },
      h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
        h("span", { style: { fontSize: "14px", fontWeight: 600 } }, "Quota Router"),
        h("span", { style: statusBadgeStyle(overallTone) }, overallLabel),
        h(
          "span",
          {
            title: snapshot?.lastCheckedAt || undefined,
            style: { fontSize: "11px", color: "var(--muted-foreground, #6b7280)" },
          },
          `Updated ${formatRelativeTime(snapshot?.lastCheckedAt)}`,
        ),
      ),
      h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" } },
        h(
          "button",
          {
            type: "button",
            disabled: isBusy,
            style: buttonStyle("default", isBusy),
            onClick: handleRefresh,
          },
          busyAction === "refresh" ? "Refreshing..." : "Refresh",
        ),
        h(
          "button",
          {
            type: "button",
            disabled: isBusy,
            style: buttonStyle("default", isBusy),
            onClick: handleDryRun,
          },
          busyAction === "dry-run" ? "Checking..." : "Dry Run",
        ),
        h(
          "button",
          {
            type: "button",
            disabled: isBusy,
            style: buttonStyle("primary", isBusy),
            onClick: handleReconcile,
          },
          busyAction === "reconcile" ? "Running..." : "Reconcile",
        ),
      ),
    ),

    // Error banner
    (actionError || (snapshot && snapshot.ok === false && snapshot.error)) &&
      h(
        "div",
        {
          style: {
            fontSize: "12px",
            color: "#dc2626",
            backgroundColor: "rgba(239, 68, 68, 0.08)",
            border: "1px solid rgba(239, 68, 68, 0.25)",
            borderRadius: "6px",
            padding: "8px 10px",
          },
        },
        actionError || snapshot.error,
      ),

    // Quota 2x2 Grid
    quotas.length > 0 &&
      h(
        "div",
        {
          style: {
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
            gap: "8px",
          },
        },
        quotas.map((q) => {
          const colors = meterColors(q, thresholds);
          const pct = typeof q.worstUsedPct === "number" ? Math.max(0, Math.min(100, q.worstUsedPct)) : 0;
          const resetLabel = formatResetEta(q.resetAt);
          const windowBits = [];
          if (typeof q.fiveHourUsedPct === "number") windowBits.push(`5h ${q.fiveHourUsedPct}%`);
          if (typeof q.weeklyUsedPct === "number") windowBits.push(`7d ${q.weeklyUsedPct}%`);
          if (resetLabel) windowBits.push(resetLabel);
          if (q.reactiveExhausted) {
            windowBits.push(`cooldown (${q.reactiveAgent || "quota"})`);
          }

          return h(
            "div",
            {
              key: q.key,
              style: {
                border: "1px solid var(--border, rgba(128,128,128,0.22))",
                borderRadius: "8px",
                padding: "8px 10px",
                display: "grid",
                gap: "6px",
                backgroundColor: "var(--background, transparent)",
              },
            },
            h(
              "div",
              {
                style: {
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "6px",
                },
              },
              h(
                "div",
                { style: { display: "flex", alignItems: "center", gap: "6px", minWidth: 0 } },
                h("span", { style: { fontSize: "12px", fontWeight: 600 } }, q.label),
                q.planType &&
                  h(
                    "span",
                    {
                      style: {
                        fontSize: "10px",
                        padding: "1px 5px",
                        borderRadius: "4px",
                        backgroundColor: "var(--muted, rgba(128,128,128,0.12))",
                        color: "var(--muted-foreground, #6b7280)",
                      },
                    },
                    `plan:${q.planType}`,
                  ),
              ),
              h(
                "span",
                { style: { fontSize: "12px", fontWeight: 700, color: colors.text } },
                q.ok && typeof q.worstUsedPct === "number" ? `${q.worstUsedPct}%` : "ERR",
              ),
            ),
            h(
              "div",
              {
                style: {
                  height: "6px",
                  borderRadius: "999px",
                  backgroundColor: "var(--muted, rgba(128,128,128,0.18))",
                  overflow: "hidden",
                },
              },
              h("div", {
                style: {
                  width: `${q.ok ? pct : 100}%`,
                  height: "100%",
                  borderRadius: "999px",
                  backgroundColor: colors.bar,
                  transition: "width 200ms ease",
                },
              }),
            ),
            h(
              "div",
              {
                title: q.resetAt || q.error || undefined,
                style: {
                  fontSize: "11px",
                  color: q.ok ? "var(--muted-foreground, #6b7280)" : "#dc2626",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                },
              },
              q.ok ? windowBits.join(" · ") || "healthy" : q.error || "Probe failed",
            ),
          );
        }),
      ),

    // Fleet Summary Bar
    h(
      "div",
      {
        style: {
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "6px",
          fontSize: "12px",
          padding: "6px 10px",
          borderRadius: "6px",
          backgroundColor: "var(--muted, rgba(128,128,128,0.08))",
        },
      },
      h(
        "span",
        null,
        `${summary.total} agents · ${summary.peak} peak · ${summary.failover} failover · ${summary.downgrade} downgrade · ${summary.deferred} deferred · ${summary.running} running`,
      ),
      h(
        "span",
        { style: { color: "var(--muted-foreground, #6b7280)", fontSize: "11px" } },
        `agy ${summary.byAdapter?.agy_local ?? 0} · codex ${summary.byAdapter?.codex_local ?? 0} · claude ${summary.byAdapter?.claude_local ?? 0}`,
      ),
    ),

    // Dry-Run Preview Banner
    dryRunPlan &&
      h(
        "div",
        {
          style: {
            border: "1px solid rgba(59, 130, 246, 0.35)",
            backgroundColor: "rgba(59, 130, 246, 0.08)",
            borderRadius: "8px",
            padding: "8px 10px",
            display: "grid",
            gap: "6px",
            fontSize: "12px",
          },
        },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" } },
          h(
            "strong",
            null,
            `Dry Run: ${dryRunPlan.wouldChange} would switch, ${dryRunPlan.deferred} deferred (of ${dryRunPlan.total})`,
          ),
          h(
            "div",
            { style: { display: "flex", gap: "6px" } },
            dryRunPlan.wouldChange > 0 &&
              h(
                "button",
                {
                  type: "button",
                  disabled: isBusy,
                  style: buttonStyle("primary", isBusy),
                  onClick: handleReconcile,
                },
                "Apply Now",
              ),
            h(
              "button",
              {
                type: "button",
                style: buttonStyle("default", false),
                onClick: () => setDryRunPlan(null),
              },
              "Dismiss",
            ),
          ),
        ),
        Array.isArray(dryRunPlan.items) &&
          dryRunPlan.items.length > 0 &&
          h(
            "div",
            { style: { display: "grid", gap: "2px", fontSize: "11px" } },
            dryRunPlan.items.slice(0, 8).map((item) =>
              h(
                "div",
                { key: item.agentId },
                `${item.deferred ? "[DEFER]" : "[SWITCH]"} ${item.name} -> ${shortAdapter(item.targetAdapter)}/${item.targetModel} (${item.reason})`,
              ),
            ),
          ),
      ),

    // Non-Peak / Deferred Highlights
    nonPeakAgents.length > 0 &&
      h(
        "div",
        {
          style: {
            border: "1px solid var(--border, rgba(128,128,128,0.22))",
            borderRadius: "8px",
            padding: "8px 10px",
            display: "grid",
            gap: "4px",
          },
        },
        h(
          "div",
          {
            style: {
              fontSize: "11px",
              fontWeight: 600,
              textTransform: "uppercase",
              letterSpacing: "0.04em",
              color: "var(--muted-foreground, #6b7280)",
            },
          },
          `Active Failovers & Alerts (${nonPeakAgents.length})`,
        ),
        h(
          "div",
          { style: { display: "grid", gap: "4px", maxHeight: "140px", overflowY: "auto" } },
          nonPeakAgents.map((a) =>
            h(
              "div",
              {
                key: a.id,
                style: {
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "6px",
                  fontSize: "12px",
                },
              },
              h(
                "span",
                { style: { fontWeight: 500 } },
                a.name,
                a.deferred ? " (deferred)" : "",
              ),
              h(
                "span",
                { style: { fontSize: "11px", color: "var(--muted-foreground, #6b7280)" } },
                `${a.primaryModel || "-"} -> ${shortAdapter(a.adapterType)}/${a.model || "-"} (R${a.qualityRank ?? "?"})`,
              ),
            ),
          ),
        ),
      ),

    // Collapsible Footer Toggles
    h(
      "div",
      { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
      h(
        "button",
        {
          type: "button",
          style: buttonStyle(activeTab === "agents" ? "primary" : "default", false),
          onClick: () => setActiveTab((prev) => (prev === "agents" ? null : "agents")),
        },
        `All Agents (${agents.length})`,
      ),
      h(
        "button",
        {
          type: "button",
          style: buttonStyle(activeTab === "history" ? "primary" : "default", false),
          onClick: () => setActiveTab((prev) => (prev === "history" ? null : "history")),
        },
        `Recent Switches (${history.length})`,
      ),
    ),

    // Expanded All Agents Table
    activeTab === "agents" &&
      h(
        "div",
        {
          style: {
            border: "1px solid var(--border, rgba(128,128,128,0.22))",
            borderRadius: "8px",
            maxHeight: "260px",
            overflow: "auto",
          },
        },
        h(
          "table",
          { style: { width: "100%", borderCollapse: "collapse", fontSize: "11px" } },
          h(
            "thead",
            null,
            h(
              "tr",
              {
                style: {
                  textAlign: "left",
                  borderBottom: "1px solid var(--border, rgba(128,128,128,0.22))",
                  color: "var(--muted-foreground, #6b7280)",
                },
              },
              h("th", { style: { padding: "6px 8px" } }, "Agent"),
              h("th", { style: { padding: "6px 8px" } }, "Status"),
              h("th", { style: { padding: "6px 8px" } }, "Active Model"),
              h("th", { style: { padding: "6px 8px" } }, "Effort"),
              h("th", { style: { padding: "6px 8px" } }, "Routing"),
            ),
          ),
          h(
            "tbody",
            null,
            agents.map((a) =>
              h(
                "tr",
                {
                  key: a.id,
                  style: { borderBottom: "1px solid var(--border, rgba(128,128,128,0.12))" },
                },
                h("td", { style: { padding: "5px 8px", fontWeight: 500 } }, a.name),
                h("td", { style: { padding: "5px 8px" } }, a.status),
                h(
                  "td",
                  { style: { padding: "5px 8px", fontFamily: "monospace" } },
                  a.missing ? "missing" : `${shortAdapter(a.adapterType)}/${a.model || "-"}`,
                ),
                h("td", { style: { padding: "5px 8px" } }, a.effort || "-"),
                h(
                  "td",
                  { style: { padding: "5px 8px", color: "var(--muted-foreground, #6b7280)" } },
                  a.reason,
                ),
              ),
            ),
          ),
        ),
      ),

    // Expanded Recent Switches
    activeTab === "history" &&
      h(
        "div",
        {
          style: {
            border: "1px solid var(--border, rgba(128,128,128,0.22))",
            borderRadius: "8px",
            maxHeight: "220px",
            overflowY: "auto",
            padding: "8px 10px",
            display: "grid",
            gap: "6px",
            fontSize: "11px",
          },
        },
        history.length === 0
          ? h(
              "div",
              { style: { color: "var(--muted-foreground, #6b7280)" } },
              "No switches recorded yet.",
            )
          : history.map((item, idx) =>
              h(
                "div",
                {
                  key: `${item.at}-${item.agentId}-${idx}`,
                  style: {
                    display: "grid",
                    gap: "2px",
                    paddingBottom: "6px",
                    borderBottom:
                      idx < history.length - 1
                        ? "1px solid var(--border, rgba(128,128,128,0.12))"
                        : "none",
                  },
                },
                h(
                  "div",
                  { style: { display: "flex", justifyContent: "space-between", gap: "8px" } },
                  h(
                    "strong",
                    null,
                    `${item.name}: ${shortAdapter(item.fromAdapter)}/${item.fromModel || "-"} -> ${shortAdapter(item.toAdapter)}/${item.toModel || "-"}`,
                  ),
                  h(
                    "span",
                    { title: item.at, style: { color: "var(--muted-foreground, #6b7280)" } },
                    formatRelativeTime(item.at),
                  ),
                ),
                h(
                  "div",
                  { style: { color: "var(--muted-foreground, #6b7280)" } },
                  `${item.reason}${item.sessionReset ? " · session reset" : ""}`,
                ),
              ),
            ),
      ),
  );
}
