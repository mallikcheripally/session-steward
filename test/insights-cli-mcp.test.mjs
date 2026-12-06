import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";

import { createMcpServer } from "../lib/mcp.mjs";
import { createSessionProtectionStore } from "../lib/session-protections.mjs";
import { createInsightsService } from "../lib/insights-service.mjs";
import { createCodexHomeFixture, removeCodexHomeFixture } from "./fixtures/codex-home.mjs";

const repositoryRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

async function fixtureHomes(context, beforeCleanup = async () => {}) {
  const fixture = await createCodexHomeFixture();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "insights-surfaces-"));
  const claudeHome = path.join(root, "claude-home");
  await fs.mkdir(claudeHome, { recursive: true });
  context.after(async () => {
    await beforeCleanup();
    await removeCodexHomeFixture(fixture.codexHome);
    await fs.rm(root, { recursive: true, force: true });
  });
  return { codexHome: fixture.codexHome, claudeHome, root };
}

test("get_insights reports a period for agents, with its completeness", async (context) => {
  let client;
  let server;
  const homes = await fixtureHomes(context, async () => {
    await client?.close();
    await server?.close();
  });
  const settings = { getHome: (id) => id === "codex" ? homes.codexHome : homes.claudeHome };
  const insights = createInsightsService({ settings, dataDirectory: path.join(homes.root, "data") });
  server = createMcpServer({
    settings,
    insightsService: insights,
    protectionStore: createSessionProtectionStore({ configDirectory: path.join(homes.root, "config") }),
  });
  client = new Client({ name: "insights-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  const result = await client.callTool({ name: "get_insights", arguments: { scale: "year", date: "2026-03-10" } });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  const report = result.structuredContent;
  assert.equal(report.period.scale, "year");
  assert.equal(report.period.from, "2026-01-01");
  assert.equal(report.agents.reduce((sum, agent) => sum + agent.sessions, 0), report.sessions);
  assert.equal(report.timeline.length, 12);
  assert.equal(report.completeness.sessions, report.sessions);
  assert.ok(Array.isArray(report.completeness.notes));
  assert.match(result.content[0].text, /^2026: /u);

  const refused = await client.callTool({ name: "get_insights", arguments: { scale: "fortnight" } });
  assert.equal(refused.isError, true);
  await client.close();
  await server.close();
  await assert.rejects(insights.read(), /closed/u);
  await server.close();
});

test("the CLI prints Insights as text or JSON and refuses an unknown scale", async (context) => {
  const homes = await fixtureHomes(context);
  const run = (args) => promisify(execFile)(process.execPath, [
    path.join(repositoryRoot, "bin", "session-steward-cli.mjs"),
    "--insights", "--codex-home", homes.codexHome, "--claude-home", homes.claudeHome, ...args,
  ], { cwd: repositoryRoot, env: { ...process.env, HOME: homes.root, XDG_CONFIG_HOME: path.join(homes.root, "config"), XDG_DATA_HOME: path.join(homes.root, "data") } });

  const text = await run(["--scale", "year", "--date", "2026-03-10"]);
  assert.match(text.stdout, /^Insights: 2026\n2026-01-01 to /u);
  assert.match(text.stdout, /\nSessions {6}\d+ on \d+ days?\n/u);

  const json = JSON.parse((await run(["--scale", "month", "--date", "2026-03-10", "--json"])).stdout);
  assert.equal(json.period.label, "March 2026");
  assert.equal(json.filters.provider, "all");

  await assert.rejects(run(["--scale", "fortnight"]), /Scale must be day, week, month, or year/u);
});
