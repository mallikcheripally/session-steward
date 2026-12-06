// Subagents do work for the session that started them. These tests run the
// whole Insights service over real transcripts and check what that work adds
// to a period: its tokens, commands and edits, never a session, an ask or time
// of its own, credited to the parent's project, and still counted once the
// subagent's transcript is deleted.
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";

import { createInsightsService } from "../lib/insights-service.mjs";
import { getProvider } from "../lib/providers/index.mjs";
import { insightsReport } from "../lib/insights-report.mjs";
import { createClaudeHomeFixture, removeClaudeHomeFixture } from "./fixtures/claude-home.mjs";
import { createCodexHomeFixture, fixtureSessionIds, removeCodexHomeFixture } from "./fixtures/codex-home.mjs";

const jsonl = (rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

const codexTurn = (stamp, total, last) => [
  { type: "response_item", timestamp: stamp, payload: { type: "message", role: "user", content: [{ type: "input_text", text: `request at ${stamp}` }] } },
  { type: "event_msg", timestamp: stamp, payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: total, output_tokens: 0, total_tokens: total },
    last_token_usage: { input_tokens: last, output_tokens: 0, total_tokens: last },
  } } },
];

async function codexWorld() {
  const fixture = await createCodexHomeFixture();
  const claudeHome = path.join(fixture.codexHome, "claude-home");
  await fs.mkdir(claudeHome, { recursive: true });
  const codex = getProvider("codex");
  const paths = {};
  for (const name of ["parent", "child"]) {
    paths[name] = (await codex.getSessionRecord({ codexHome: fixture.codexHome, id: fixtureSessionIds[name] })).rolloutPath;
  }
  const transcript = (name) => paths[name];
  const meta = (id, source) => ({ type: "session_meta", payload: { id, cwd: fixture.workspace, timestamp: "2026-01-10T10:00:00Z", source } });
  // The session asks once and spends 99 tokens over a minute of work.
  await fs.writeFile(transcript("parent"), jsonl([
    meta(fixtureSessionIds.parent, "cli"),
    ...codexTurn("2026-01-10T10:00:00Z", 90, 90),
    ...codexTurn("2026-01-10T10:01:00Z", 99, 9),
  ]));
  // Its subagent works for ten minutes and spends 5 tokens of its own.
  await fs.writeFile(transcript("child"), jsonl([
    meta(fixtureSessionIds.child, { subagent: { thread_spawn: { parent_thread_id: fixtureSessionIds.parent } } }),
    ...codexTurn("2026-01-10T10:02:00Z", 2, 2),
    ...codexTurn("2026-01-10T10:12:00Z", 5, 3),
  ]));
  const settings = { getHome: (id) => (id === "codex" ? fixture.codexHome : claudeHome) };
  const service = createInsightsService({ settings, dataDirectory: path.join(fixture.codexHome, "insights-data") });
  return {
    childTranscript: transcript("child"),
    read: (options = {}) => service.read({ scale: "month", anchor: "2026-01-15", provider: "codex", waitForScan: true, ...options }),
    // The index dates the fixture's sessions July 2025.
    sessionsStarted: async () => (await service.read({ scale: "year", anchor: "2025-07-01", provider: "codex", waitForScan: true })).summary.sessions,
    async close() {
      await service.close();
      await removeCodexHomeFixture(fixture.codexHome);
    },
  };
}

test("a Codex subagent adds its tokens to the period, and no session or time", async () => {
  const world = await codexWorld();
  try {
    const { summary } = await world.read();
    // The session and the fixture's other one; never the subagent.
    assert.equal(await world.sessionsStarted(), 2);
    assert.equal(summary.tokens.total, 104);
    // A minute of the session's own work; the subagent's ten ran alongside it.
    assert.equal(summary.time.activeMs, 60_000);
    assert.equal(summary.events.asks, 2);
    // Its work is the parent's project's.
    assert.deepEqual(summary.projects.map((entry) => entry.tokens), [104]);
    const year = (await world.read({ scale: "year", anchor: "2025-07-01" })).summary;
    assert.deepEqual(year.coverage.subagents, { found: 1, read: 1 });
  } finally {
    await world.close();
  }
});

test("a Codex subagent stays counted after its transcript is deleted", async () => {
  const world = await codexWorld();
  try {
    assert.equal((await world.read()).summary.tokens.total, 104);
    await fs.rm(world.childTranscript);
    const result = await world.read({ refresh: true });
    assert.equal(result.summary.tokens.total, 104);
    assert.equal(await world.sessionsStarted(), 2);
  } finally {
    await world.close();
  }
});

test("a Codex subagent whose transcript was never read makes the figures a floor", async () => {
  const world = await codexWorld();
  try {
    await fs.rm(world.childTranscript);
    assert.equal((await world.read()).summary.tokens.total, 99);
    const result = await world.read({ scale: "year", anchor: "2025-07-01" });
    assert.deepEqual(result.summary.coverage.subagents, { found: 1, read: 0 });
    const notes = insightsReport(result).completeness.notes;
    assert.ok(notes.some((note) => note.startsWith("1 of 1 subagents started in this period have no transcript")), notes.join("\n"));
  } finally {
    await world.close();
  }
});

test("a Claude Code subagent's transcript beside its session adds its tokens and commands", async () => {
  const fixture = await createClaudeHomeFixture();
  const dataDirectory = path.join(fixture.root, "insights-data");
  await fs.mkdir(path.join(fixture.root, "no-codex"), { recursive: true });
  const usage = (input, output) => ({ input_tokens: input, output_tokens: output });
  // The session: one ask and a 100-token reply.
  await fs.appendFile(fixture.cliTranscript, jsonl([
    { type: "assistant", sessionId: fixture.cliId, timestamp: "2026-01-01T00:00:30.000Z", requestId: "req-main",
      message: { id: "msg-main", role: "assistant", model: "claude-test", content: [{ type: "text", text: "done" }], usage: usage(60, 40) } },
  ]));
  // Its subagent ran a command and spent 10 tokens, recorded in its own file.
  await fs.writeFile(path.join(path.dirname(fixture.cliTranscript), fixture.cliId, "subagents", "agent-helper.jsonl"), jsonl([
    { type: "user", isSidechain: true, agentId: "helper", sessionId: fixture.cliId, timestamp: "2026-01-01T00:00:10.000Z",
      message: { role: "user", content: "Look around the repository." } },
    { type: "assistant", isSidechain: true, agentId: "helper", sessionId: fixture.cliId, timestamp: "2026-01-01T00:00:20.000Z", requestId: "req-sub",
      message: { id: "msg-sub", role: "assistant", model: "claude-test", usage: usage(7, 3),
        content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "ls" } }] } },
  ]));
  const settings = { getHome: (id) => (id === "claude-code" ? fixture.claudeHome : path.join(fixture.root, "no-codex")) };
  const service = createInsightsService({ settings, dataDirectory });
  try {
    const all = await service.read({ scale: "month", anchor: "2026-01-15", provider: "claude-code", waitForScan: true });
    const before = all.summary;
    assert.equal(before.coverage.subagents.found, 1);
    assert.equal(before.coverage.subagents.read, 1);
    assert.equal(before.tokens.total, 110);
    assert.equal(before.events.commands, 1);
    // The subagent's prompt was the agent's, not the person's.
    const project = await service.read({ scale: "month", anchor: "2026-01-15", provider: "claude-code", project: "/workspace/demo" });
    assert.equal(project.summary.tokens.total, 110);
    assert.equal(project.summary.sessions, before.projects.find((entry) => entry.id === "/workspace/demo").sessions);
  } finally {
    await service.close();
    await removeClaudeHomeFixture(fixture);
  }
});

test("a compaction with no text keeps a read whole; a line that is not JSON makes it partial", async () => {
  const fixture = await createCodexHomeFixture();
  const claudeHome = path.join(fixture.codexHome, "claude-home");
  await fs.mkdir(claudeHome, { recursive: true });
  const codex = getProvider("codex");
  const parent = await codex.getSessionRecord({ codexHome: fixture.codexHome, id: fixtureSessionIds.parent });
  const standalone = await codex.getSessionRecord({ codexHome: fixture.codexHome, id: fixtureSessionIds.standalone });
  const meta = (id) => ({ type: "session_meta", payload: { id, cwd: fixture.workspace, timestamp: "2026-01-10T10:00:00Z", source: "cli" } });
  // Codex writes a compaction whose summary is a list of items, not text.
  await fs.writeFile(parent.rolloutPath, jsonl([meta(parent.id), ...codexTurn("2026-01-10T10:00:00Z", 9, 9),
    { type: "compacted", timestamp: "2026-01-10T10:05:00Z", payload: { replacement_history: [] } }]));
  await fs.writeFile(standalone.rolloutPath, `${jsonl([meta(standalone.id), ...codexTurn("2026-01-11T10:00:00Z", 4, 4)])}{"type":"event_msg","timest\n`);
  const settings = { getHome: (id) => (id === "codex" ? fixture.codexHome : claudeHome) };
  const service = createInsightsService({ settings, dataDirectory: path.join(fixture.codexHome, "insights-data") });
  try {
    const { summary } = await service.read({ scale: "month", anchor: "2026-01-15", provider: "codex", waitForScan: true });
    assert.equal(summary.tokens.total, 13);
    assert.equal(summary.coverage.partial, 1);
  } finally {
    await service.close();
    await removeCodexHomeFixture(fixture.codexHome);
  }
});
