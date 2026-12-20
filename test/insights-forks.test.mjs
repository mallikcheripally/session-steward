// A Codex fork replays its parent's turns before its own. These tests drive the
// whole Insights service over real transcripts, so the replay is checked where
// it matters: in the figures a month reports, with the parent on disk, after
// cleanup removed it, and when it went before Insights ever read it.
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";

import { createInsightsService } from "../lib/insights-service.mjs";
import { createInsightsScanStore, readInPart, TOKEN_REASON_EFFECT, TOKEN_WARNING_EFFECT, FORK_TOKENS_UNVERIFIED } from "../lib/insights-scan.mjs";
import { SESSION_EVENT_REASON } from "../lib/session-events.mjs";
import { TOKEN_UNAVAILABLE_REASON, TOKEN_WARNING } from "../lib/session-tokens.mjs";
import { getProvider } from "../lib/providers/index.mjs";
import { createCodexHomeFixture, fixtureSessionIds, removeCodexHomeFixture } from "./fixtures/codex-home.mjs";

const turn = (date, total, last) => [
  { type: "response_item", timestamp: `${date}T10:00:00Z`, payload: { type: "message", role: "user", content: [{ type: "input_text", text: `${date} request` }] } },
  { type: "event_msg", timestamp: `${date}T10:01:00Z`, payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: total, output_tokens: 0, total_tokens: total },
    last_token_usage: { input_tokens: last, output_tokens: 0, total_tokens: last },
  } } },
];

async function forkWorld() {
  const fixture = await createCodexHomeFixture();
  const claudeHome = path.join(fixture.codexHome, "claude-home");
  const dataDirectory = path.join(fixture.codexHome, "insights-data");
  await fs.mkdir(claudeHome, { recursive: true });
  const provider = getProvider("codex");
  const parent = await provider.getSessionRecord({ codexHome: fixture.codexHome, id: fixtureSessionIds.parent });
  const fork = await provider.getSessionRecord({ codexHome: fixture.codexHome, id: fixtureSessionIds.standalone });
  const meta = (id, forkedFrom) => ({ type: "session_meta", payload: { id, source: "cli", cwd: fixture.workspace, timestamp: "2026-01-30T10:00:00Z", ...(forkedFrom ? { forked_from_id: forkedFrom } : {}) } });
  const write = (file, rows) => fs.writeFile(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  // The parent spends 99 tokens in January; the fork replays them and spends 1
  // of its own in February.
  const inherited = turn("2026-01-30", 99, 99);
  const forkRows = [meta(fork.id, parent.id), ...inherited, ...turn("2026-02-03", 100, 1)];
  await write(parent.rolloutPath, [meta(parent.id), ...inherited]);
  await write(fork.rolloutPath, forkRows);
  const settings = { getHome: (id) => (id === "codex" ? fixture.codexHome : claudeHome) };
  let service = createInsightsService({ settings, dataDirectory });
  return {
    fork,
    async compress() {
      for (const file of [parent.rolloutPath, fork.rolloutPath]) {
        await fs.writeFile(`${file}.zst`, zstdCompressSync(await fs.readFile(file)));
        await fs.rm(file);
      }
    },
    removeParent: () => fs.rm(parent.rolloutPath),
    // The fork resumed in March after the parent was gone: 2 more tokens.
    growFork: () => write(fork.rolloutPath, [...forkRows, ...turn("2026-03-04", 102, 2)]),
    service: () => service,
    async tokens(month, { refresh = false } = {}) {
      const { summary } = await service.read({ scale: "month", anchor: month, refresh, waitForScan: true });
      return summary.tokens?.total ?? 0;
    },
    async forkRow() {
      await service.close();
      const store = await createInsightsScanStore({ dataDirectory });
      try { return store.read().get(fork.id); } finally {
        store.close();
        service = createInsightsService({ settings, dataDirectory });
      }
    },
    async close() {
      await service.close();
      await removeCodexHomeFixture(fixture.codexHome);
    },
  };
}

test("a fork's tokens leave out the parent turns it replays", async () => {
  const world = await forkWorld();
  try {
    // January holds only the parent's 99; the fork adds nothing there.
    assert.equal(await world.tokens("2026-01-15"), 99);
    assert.equal(await world.tokens("2026-02-15"), 1);
    const row = await world.forkRow();
    assert.equal(row.freshInput, 1);
    assert.equal(row.partial, false);
  } finally {
    await world.close();
  }
});

test("Insights counts compressed parent and fork transcripts without double counting", async () => {
  const world = await forkWorld();
  try {
    await world.compress();
    assert.equal(await world.tokens("2026-01-15"), 99);
    assert.equal(await world.tokens("2026-02-15"), 1);
    const row = await world.forkRow();
    assert.equal(row.freshInput, 1);
    assert.equal(row.partial, false);
  } finally {
    await world.close();
  }
});

test("a fork keeps counting only its own tokens after cleanup removes its parent", async () => {
  const world = await forkWorld();
  try {
    assert.equal(await world.tokens("2026-02-15"), 1);
    await world.removeParent();
    await world.growFork();
    // The fork is read again without its parent, using the turns kept from it.
    assert.equal(await world.tokens("2026-03-15", { refresh: true }), 2);
    assert.equal(await world.tokens("2026-02-15"), 1);
    assert.equal(await world.tokens("2026-01-15"), 99);
    const row = await world.forkRow();
    assert.equal(row.freshInput, 3);
    assert.equal(row.partial, false);
  } finally {
    await world.close();
  }
});

test("a fork whose parent went before Insights read it shows no tokens and says it is partial", async () => {
  const world = await forkWorld();
  try {
    await world.removeParent();
    // The parent's January is gone with it, and the fork's 100 are not shown as
    // its own: only 1 of them is, and which one cannot be known.
    assert.equal(await world.tokens("2026-01-15"), 0);
    assert.equal(await world.tokens("2026-02-15"), 0);
    const { summary } = await world.service().read({ scale: "month", anchor: "2026-02-15" });
    assert.equal(summary.coverage.partial, 1);
    const row = await world.forkRow();
    assert.equal(row.freshInput, 0);
    assert.equal(row.slots.reduce((sum, slot) => sum + slot.freshInput, 0), 0);
    assert.equal(row.partial, true);
  } finally {
    await world.close();
  }
});

test("deleting Insights history lets go of the parent turns kept for a fork", async () => {
  const world = await forkWorld();
  try {
    assert.equal(await world.tokens("2026-02-15"), 1);
    await world.removeParent();
    await world.service().deleteHistory();
    assert.equal(await world.tokens("2026-02-15", { refresh: true }), 0);
    assert.equal((await world.forkRow()).partial, true);
  } finally {
    await world.close();
  }
});

// Every caveat the token reader can attach, and every reason it can give for
// having no count, has a decided meaning for Insights. One added later fails
// here until it is given one.
test("every token caveat and reason has a decided effect on completeness", () => {
  assert.deepEqual(Object.keys(TOKEN_WARNING_EFFECT).sort(), Object.values(TOKEN_WARNING).sort());
  assert.deepEqual(
    Object.keys(TOKEN_REASON_EFFECT).sort(),
    [...Object.values(TOKEN_UNAVAILABLE_REASON), ...Object.values(SESSION_EVENT_REASON), FORK_TOKENS_UNVERIFIED].sort(),
  );
  for (const [warning, effect] of Object.entries(TOKEN_WARNING_EFFECT)) {
    assert.equal(readInPart({ coverage: {}, tokens: { available: true, warnings: [warning] } }), effect === "partial", warning);
  }
  for (const [reason, effect] of Object.entries(TOKEN_REASON_EFFECT)) {
    assert.equal(readInPart({ coverage: {}, tokens: { available: false, reason } }), effect === "partial", reason);
  }
  // Anything not yet decided is a floor, never a whole count.
  assert.equal(readInPart({ coverage: {}, tokens: { available: true, warnings: ["something-new"] } }), true);
  assert.equal(readInPart({ coverage: {}, tokens: { available: false, reason: "something-new" } }), true);
});
