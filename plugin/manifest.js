/**
 * Paperclip plugin manifest for paperclip-quota-router.
 * @type {import("@paperclipai/plugin-sdk").PaperclipPluginManifestV1}
 */
const manifest = {
  id: "doubledlab.quota-router",
  apiVersion: 1,
  version: "1.6.0",
  displayName: "Quota Router",
  description:
    "3-subscription quality-first quota monitor and auto-failover controller for Claude, Codex, and Gemini agents, with a model ranking table, AI-assisted model suggestions and safe canary rollouts.",
  author: "DoubleD Lab",
  categories: ["automation", "ui"],
  minimumHostVersion: "2026.1207.0",
  capabilities: [
    "jobs.schedule",
    "events.subscribe",
    "activity.log.write",
    "ui.dashboardWidget.register",
    "ui.page.register",
    "issues.read",
    "issues.create",
    "issues.update",
    "issue.comments.create",
  ],
  entrypoints: {
    worker: "./plugin/worker.js",
    ui: "./plugin/ui",
  },
  instanceConfigSchema: {
    type: "object",
    properties: {
      policyPath: {
        type: "string",
        title: "Policy File Path",
        description:
          "Optional override path to policy.json (defaults to config/policy.json in the plugin directory).",
      },
    },
  },
  jobs: [
    {
      jobKey: "reconcile-quotas",
      displayName: "Reconcile Subscription Quotas",
      description:
        "Probe Gemini, Codex, and Claude usage limits and route idle agents to the highest healthy quality rank.",
      schedule: "*/3 * * * *",
    },
  ],
  ui: {
    slots: [
      {
        type: "dashboardWidget",
        id: "quota-router-dashboard",
        displayName: "Quota Router",
        exportName: "QuotaRouterDashboardWidget",
        order: 10,
      },
      {
        type: "page",
        id: "quota-router-settings",
        displayName: "Quota Router settings",
        exportName: "QuotaRouterSettingsPage",
        routePath: "quota-router",
      },
    ],
  },
};

export default manifest;
