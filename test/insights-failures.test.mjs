// What Insights does when something cannot be read. Every path here once fell
// back to an answer that looked complete; each must now either keep what was
// verified before or say the figures are short. The tests run the whole
// service over real transcripts and break one thing at a time.
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";

import { createInsightsService } from "../lib/insights-service.mjs";
import { insightsReport } from "../lib/insights-report.mjs";
import { createInsightsScanStore } from "../lib/insights-scan.mjs";
import { getProvider } from "../lib/providers/index.mjs";
import { createClaudeHomeFixture, removeClaudeHomeFixture } from "./fixtures/claude-home.mjs";
import { createCodexHomeFixture, fixtureSessionIds, removeCodexHomeFixture } from "./fixtures/codex-home.mjs";

// Permissions do not stop root, and Windows does not honour these modes.
const permissions = process.platform !== "win32" && process.getuid?.() !== 0;

const jsonl = (rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const turn = (date, total, last) => [
  { type: "response_item", timestamp: `${date}T10:00:00Z`, payload: { type: "message", role: "user", content: [{ type: "input_text", text: `${date} request` }] } },
  { type: "event_msg", timestamp: `${date}T10:01:00Z`, payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: total, output_tokens: 0, total_tokens: total },
    last_token_usage: { input_tokens: last, output_tokens: 0, total_tokens: last },
  } } },
];

// A parent that spends 99 tokens in January, and a fork of it that replays
// them and spends 1 of its own in February.
async function forkWorld({ parentRows } = {}) {
  const fixture = await createCodexHomeFixture();
  const claudeHome = path.join(fixture.codexHome, "claude-home");
  const dataDirectory = path.join(fixture.codexHome, "insights-data");
  await fs.mkdir(claudeHome, { recursive: true });
  const codex = getProvider("codex");
  const parent = await codex.getSessionRecord({ codexHome: fixture.codexHome, id: fixtureSessionIds.parent });
  const fork = await codex.getSessionRecord({ codexHome: fixture.codexHome, id: fixtureSessionIds.standalone });
  const meta = (id, forkedFrom) => ({ type: "session_meta", payload: { id, source: "cli", cwd: fixture.workspace, timestamp: "2026-01-30T10:00:00Z", ...(forkedFrom ? { forked_from_id: forkedFrom } : {}) } });
  const inherited = turn("2026-01-30", 99, 99);
  const forkRows = [meta(fork.id, parent.id), ...inherited, ...turn("2026-02-03", 100, 1)];
  await fs.writeFile(parent.rolloutPath, parentRows ? parentRows(meta(parent.id), inherited) : jsonl([meta(parent.id), ...inherited]));
  await fs.writeFile(fork.rolloutPath, jsonl(forkRows));
  const settings = { getHome: (id) => (id === "codex" ? fixture.codexHome : claudeHome) };
  let service = createInsightsService({ settings, dataDirectory });
  const locked = [];
  return {
    async lock(file) {
      // A changed stamp, so the file is read again rather than taken from cache.
      const stamp = await fs.stat(file);
      await fs.utimes(file, stamp.atime, new Date(stamp.mtimeMs + 5000));
      await fs.chmod(file, 0);
      locked.push(file);
    },
    parentPath: parent.rolloutPath,
    forkPath: fork.rolloutPath,
    growFork: () => fs.writeFile(fork.rolloutPath, jsonl([...forkRows, ...turn("2026-03-04", 102, 2)])),
    service: () => service,
    async tokens(month, { refresh = false } = {}) {
      const { summary } = await service.read({ scale: "month", anchor: month, refresh, waitForScan: true });
      return summary.tokens?.total ?? 0;
    },
    async row(id = fork.id) {
      await service.close();
      const store = await createInsightsScanStore({ dataDirectory });
      try { return store.read().get(id); } finally {
        store.close();
        service = createInsightsService({ settings, dataDirectory });
      }
    },
    async close() {
      for (const file of locked) await fs.chmod(file, 0o600).catch(() => {});
      await service.close();
      await removeCodexHomeFixture(fixture.codexHome);
    },
  };
}

test("a fork whose parent cannot be read, and was never read before, shows no tokens and is partial", { skip: !permissions }, async () => {
  const world = await forkWorld();
  try {
    assert.equal(await world.tokens("2026-02-15"), 1);
    await world.lock(world.parentPath);
    await world.service().deleteHistory();
    assert.equal(await world.tokens("2026-01-15", { refresh: true }), 0);
    assert.equal(await world.tokens("2026-02-15"), 0);
    const row = await world.row();
    assert.equal(row.freshInput, 0);
    assert.equal(row.partial, true);
  } finally {
    await world.close();
  }
});

test("a fork whose parent cannot be read keeps counting with the parent turns read before", { skip: !permissions }, async () => {
  const world = await forkWorld();
  try {
    assert.equal(await world.tokens("2026-02-15"), 1);
    await world.lock(world.parentPath);
    await world.growFork();
    assert.equal(await world.tokens("2026-03-15", { refresh: true }), 2);
    assert.equal(await world.tokens("2026-02-15"), 1);
    const row = await world.row();
    assert.equal(row.freshInput, 3);
    assert.equal(row.partial, false);
  } finally {
    await world.close();
  }
});

test("a parent with a line that cannot be read is not trusted to say which turns a fork replays", async () => {
  // The parent's 99-token turn sits behind a malformed line: matched against
  // what could be read, the fork would claim the replay as its own.
  const world = await forkWorld({ parentRows: (meta, inherited) => `${jsonl([meta])}{"type":"event_msg",\n${jsonl(inherited)}` });
  try {
    await world.tokens("2026-02-15");
    const row = await world.row();
    assert.equal(row.freshInput, 0);
    assert.equal(row.partial, true);
  } finally {
    await world.close();
  }
});

test("a transcript that cannot be read again keeps what was read before, marked partial", { skip: !permissions }, async () => {
  const world = await forkWorld();
  try {
    await world.tokens("2026-01-15");
    await world.lock(world.parentPath);
    const { summary } = await world.service().read({ scale: "month", anchor: "2026-01-15", refresh: true, waitForScan: true });
    assert.equal(summary.tokens.total, 99);
    assert.equal(summary.coverage.partial, 1);
  } finally {
    await world.close();
  }
});

test("a Claude Code subagent folder that cannot be opened is reported, not skipped", { skip: !permissions }, async () => {
  const fixture = await createClaudeHomeFixture();
  const folder = path.join(path.dirname(fixture.cliTranscript), fixture.cliId, "subagents");
  await fs.mkdir(path.join(fixture.root, "no-codex"), { recursive: true });
  const settings = { getHome: (id) => (id === "claude-code" ? fixture.claudeHome : path.join(fixture.root, "no-codex")) };
  const service = createInsightsService({ settings, dataDirectory: path.join(fixture.root, "insights-data") });
  await fs.chmod(folder, 0);
  try {
    const result = await service.read({ scale: "year", anchor: "2026-01-01", provider: "claude-code", waitForScan: true });
    assert.equal(result.summary.coverage.unreadable, 1);
    assert.ok(insightsReport(result).completeness.notes.some((note) => note.startsWith("1 subagent transcript or folder could not be opened")));
  } finally {
    await fs.chmod(folder, 0o700);
    await service.close();
    await removeClaudeHomeFixture(fixture);
  }
});

test("an Insights cache that cannot be opened says so", async () => {
  const fixture = await createCodexHomeFixture();
  const claudeHome = path.join(fixture.codexHome, "claude-home");
  const dataDirectory = path.join(fixture.codexHome, "insights-data");
  await fs.mkdir(path.join(dataDirectory, "insights.sqlite"), { recursive: true });
  await fs.mkdir(claudeHome, { recursive: true });
  const settings = { getHome: (id) => (id === "codex" ? fixture.codexHome : claudeHome) };
  const service = createInsightsService({ settings, dataDirectory });
  try {
    const result = await service.read({ scale: "year", anchor: "2025-07-01", waitForScan: true });
    assert.equal(result.history.unavailable, true);
    assert.equal(result.scan.failed, true);
    const notes = insightsReport(result).completeness.notes;
    assert.ok(notes.some((note) => note.startsWith("The Insights cache could not be opened")));
    assert.ok(notes.some((note) => note.startsWith("Reading transcripts failed")));
  } finally {
    await service.close();
    await removeCodexHomeFixture(fixture.codexHome);
  }
});

test("closing Insights waits for an in-flight index read and prevents reopening", async () => {
  const world = await forkWorld();
  try {
    const reading = assert.rejects(world.service().read({ scale: "year" }), /closed/u);
    await Promise.all([world.service().close(), world.service().close()]);
    await reading;
    await assert.rejects(world.service().read(), /closed/u);
  } finally {
    await world.close();
  }
});

test("closing Insights joins a background scan before releasing the cache", async () => {
  const world = await forkWorld();
  try {
    const result = await world.service().read({ scale: "month", anchor: "2026-02-15" });
    assert.equal(result.scan.running, true);
    await world.service().close();
    await assert.rejects(world.service().read(), /closed/u);
  } finally {
    await world.close();
  }
});
