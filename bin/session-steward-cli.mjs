#!/usr/bin/env node

import { parseArgs } from "node:util";

import { assertSupportedNode } from "../lib/runtime.mjs";

assertSupportedNode();

const { runCli } = await import("../lib/cli.mjs");

const { values } = parseArgs({
  allowPositionals: false,
  options: {
    "archive-status": {
      type: "string",
    },
    backups: {
      type: "boolean",
    },
    "codex-home": {
      type: "string",
    },
    "claude-home": {
      type: "string",
    },
    cleanup: {
      type: "string",
    },
    events: {
      type: "boolean",
    },
    tokens: {
      type: "boolean",
    },
    "events-limit": {
      type: "string",
    },
    help: {
      short: "h",
      type: "boolean",
    },
    "inactive-days": {
      type: "string",
    },
    "include-internals": {
      type: "boolean",
    },
    "include-supporting": {
      type: "boolean",
    },
    json: {
      type: "boolean",
    },
    limit: {
      type: "string",
    },
    overview: {
      type: "boolean",
    },
    insights: {
      type: "boolean",
    },
    scale: {
      type: "string",
    },
    date: {
      type: "string",
    },
    project: {
      type: "string",
    },
    provider: {
      type: "string",
    },
    search: {
      type: "string",
    },
    sort: {
      type: "string",
    },
    workspace: {
      type: "string",
    },
  },
});

const numericLimit =
  values.limit && Number.isFinite(Number.parseInt(values.limit, 10))
    ? Number.parseInt(values.limit, 10)
    : null;
const eventsLimit = values["events-limit"] === undefined
  ? 100
  : Number(values["events-limit"]);

async function main() {
  const help = values.help ?? false;
  if (help) {
    await runCli({ help: true });
    return;
  }
  const { createProviderSettings } = await import("../lib/settings.mjs");
  let settings = await createProviderSettings();
  const providerId = values.provider || settings.getActiveProviderId();
  if (values.insights) {
    if (values.overview || values.backups) throw new Error("Choose one of overview, backups or insights.");
    // Insights reads both agents unless one is named; each keeps its own home.
    const overrides = {};
    if (values["codex-home"] !== undefined) overrides.codex = values["codex-home"];
    if (values["claude-home"] !== undefined) overrides["claude-code"] = values["claude-home"];
    if (Object.keys(overrides).length) settings = await createProviderSettings({ providerHomeOverrides: overrides });
    await runCli({
      insights: true,
      insightsProvider: values.provider ?? "all",
      json: values.json ?? false,
      date: values.date,
      project: values.project,
      providerHome: settings.getHome(values.provider || "codex"),
      providerId: values.provider || "codex",
      scale: values.scale,
      settings,
    });
    return;
  }
  if (!["codex", "claude-code"].includes(providerId)) throw new Error("Provider must be codex or claude-code.");
  const homeOption = providerId === "codex" ? values["codex-home"] : values["claude-home"];

  if (homeOption !== undefined) {
    settings = await createProviderSettings({
      providerHomeOverrides: { [providerId]: homeOption },
    });
  }
  const providerHome = settings.getHome(providerId);
  if (!Number.isSafeInteger(eventsLimit) || eventsLimit < 1 || eventsLimit > 1_000) {
    throw new Error("Events limit must be between 1 and 1000.");
  }

  await runCli({
    archiveStatus: values["archive-status"],
    backups: values.backups ?? false,
    cleanup: values.cleanup,
    configDirectory: settings.getConfigDirectory(),
    events: values.events ?? false,
    eventsLimit,
    help,
    inactiveDays: values["inactive-days"],
    includeInternals: values["include-internals"] ?? false,
    includeSupporting: values["include-supporting"] ?? false,
    json: values.json ?? false,
    limit: numericLimit,
    overview: values.overview ?? false,
    providerHome,
    providerId,
    search: values.search ?? "",
    sort: values.sort ?? "updated",
    tokens: values.tokens ?? false,
    workspace: values.workspace,
  });
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
