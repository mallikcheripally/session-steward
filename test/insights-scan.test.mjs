import assert from "node:assert/strict";
import test from "node:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createInsightsScanStore, fileStamp, pendingScans, readInPart, scanSessions } from "../lib/insights-scan.mjs";

async function workspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "insights-scan-"));
  return { root, data: path.join(root, "data") };
}

function fact(id, filePath) {
  return { id, providerId: "codex", path: filePath, cwd: "/w/a", startedMs: 1, date: "2026-03-02", hour: 10, bytes: 1 };
}

const result = (asks, commands) => ({
  summary: { asks, commands, edits: 1 },
  tokens: { available: true, totals: { freshInput: 1, cachedInput: 2, cacheWrites: 3, output: 4 } },
});

test("a session is scanned once and then read from cache", async () => {
  const { root, data } = await workspace();
  const transcript = path.join(root, "a.jsonl");
  await fs.writeFile(transcript, "one\n");
  const store = await createInsightsScanStore({ dataDirectory: data });
  try {
    const facts = [fact("a", transcript)];
    let reads = 0;
    const readEvents = async () => { reads += 1; return result(3, 9); };

    const first = await pendingScans(facts, store.read());
    assert.equal(first.length, 1);
    await scanSessions({ pending: first, store, readEvents });
    assert.equal(reads, 1);

    const cached = store.read();
    assert.equal(cached.size, 1);
    assert.equal(cached.get("a").commands, 9);
    assert.equal(cached.get("a").cachedInput, 2);
    assert.equal((await pendingScans(facts, cached)).length, 0);
  } finally {
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a transcript that grows is scanned again", async () => {
  const { root, data } = await workspace();
  const transcript = path.join(root, "a.jsonl");
  await fs.writeFile(transcript, "one\n");
  const store = await createInsightsScanStore({ dataDirectory: data });
  try {
    const facts = [fact("a", transcript)];
    await scanSessions({ pending: await pendingScans(facts, store.read()), store, readEvents: async () => result(1, 1) });
    await fs.writeFile(transcript, "one\ntwo\nthree\n");
    const stale = await pendingScans(facts, store.read());
    assert.equal(stale.length, 1);
    await scanSessions({ pending: stale, store, readEvents: async () => result(5, 50) });
    assert.equal(store.read().get("a").commands, 50);
  } finally {
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("the compressed rollout reader refreshes existing Codex scans and keeps their saved figures", async () => {
  const { root, data } = await workspace();
  const codexTranscript = path.join(root, "a.jsonl.zst");
  const claudeTranscript = path.join(root, "b.jsonl");
  await fs.writeFile(codexTranscript, "fixture");
  await fs.writeFile(claudeTranscript, "fixture");
  const facts = [fact("a", codexTranscript), { ...fact("b", claudeTranscript), providerId: "claude-code" }];
  const first = await createInsightsScanStore({ dataDirectory: data });
  try {
    await scanSessions({ pending: await pendingScans(facts, first.read()), store: first, readEvents: async () => result(1, 4) });
  } finally {
    first.close();
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(data, "insights.sqlite"));
  db.exec("pragma user_version = 9");
  db.close();
  const store = await createInsightsScanStore({ dataDirectory: data });
  try {
    assert.equal(store.read().get("a").commands, 4);
    assert.equal(store.read().get("b").commands, 4);
    const pending = await pendingScans(facts, store.read());
    assert.deepEqual(pending.map(({ fact: { id } }) => id), ["a"]);
  } finally {
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("an unreadable transcript is skipped without failing the run", async () => {
  const { root, data } = await workspace();
  const good = path.join(root, "good.jsonl");
  const bad = path.join(root, "bad.jsonl");
  await fs.writeFile(good, "x\n");
  await fs.writeFile(bad, "x\n");
  const store = await createInsightsScanStore({ dataDirectory: data });
  try {
    const facts = [fact("good", good), fact("bad", bad)];
    const pending = await pendingScans(facts, store.read());
    let seen = 0;
    await scanSessions({
      pending,
      store,
      readEvents: async (item) => {
        if (item.id === "bad") throw new Error("unreadable");
        return result(2, 4);
      },
      onProgress: () => { seen += 1; },
    });
    // Both were attempted; only the readable one was kept.
    assert.equal(seen, 2);
    assert.equal(store.read().size, 1);
    assert.ok(store.read().has("good"));
  } finally {
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a session with no transcript on disk is never pending", async () => {
  const { root, data } = await workspace();
  const store = await createInsightsScanStore({ dataDirectory: data });
  try {
    assert.equal(await fileStamp(path.join(root, "missing.jsonl")), null);
    assert.equal(await fileStamp(""), null);
    const pending = await pendingScans([fact("gone", path.join(root, "missing.jsonl")), fact("none", "")], store.read());
    assert.equal(pending.length, 0);
  } finally {
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("an aborted scan keeps what it already read", async () => {
  const { root, data } = await workspace();
  const files = [];
  for (let index = 0; index < 4; index += 1) {
    const file = path.join(root, `${index}.jsonl`);
    await fs.writeFile(file, "x\n");
    files.push(fact(`s${index}`, file));
  }
  const store = await createInsightsScanStore({ dataDirectory: data });
  const controller = new AbortController();
  try {
    const pending = await pendingScans(files, store.read());
    let done = 0;
    await scanSessions({
      pending,
      store,
      readEvents: async () => result(1, 1),
      onProgress: () => { if ((done += 1) === 2) controller.abort(); },
      signal: controller.signal,
    });
    assert.equal(done, 2);
    // The remainder stays pending for the next run rather than being lost.
    assert.equal((await pendingScans(files, store.read())).length, 2);
  } finally {
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a shutdown during a transcript read keeps verified totals and leaves the change pending", async () => {
  const { root, data } = await workspace();
  const transcript = path.join(root, "resume.jsonl");
  await fs.writeFile(transcript, "first\n");
  const facts = [fact("resume", transcript)];
  const store = await createInsightsScanStore({ dataDirectory: data });
  try {
    await scanSessions({ pending: await pendingScans(facts, store.read()), store, readEvents: async () => result(3, 4) });
    await fs.appendFile(transcript, "second\n");
    const controller = new AbortController();
    await scanSessions({
      pending: await pendingScans(facts, store.read()), store, signal: controller.signal,
      readEvents: async () => { controller.abort(); return result(1, 1); },
    });
    assert.equal(store.read().get("resume").asks, 3);
    const remaining = await pendingScans(facts, store.read());
    assert.equal(remaining.length, 1);
    await scanSessions({ pending: remaining, store, readEvents: async () => result(5, 6) });
    assert.equal(store.read().get("resume").asks, 5);
    assert.equal((await pendingScans(facts, store.read())).length, 0);
  } finally {
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("the cache database uses owner-only POSIX permissions", { skip: process.platform === "win32" && "Windows does not expose POSIX file modes." }, async () => {
  const { root, data } = await workspace();
  const store = await createInsightsScanStore({ dataDirectory: data });
  try {
    const stat = await fs.stat(path.join(data, "insights.sqlite"));
    assert.equal(stat.mode & 0o777, 0o600);
  } finally {
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a relative data folder is refused", async () => {
  await assert.rejects(() => createInsightsScanStore({ dataDirectory: "relative/path" }), /absolute/u);
});

test("the ledger keeps a session after the index stops listing it", async () => {
  const { data } = await workspace();
  const first = await createInsightsScanStore({ dataDirectory: data });
  try {
    assert.equal(first.remember([fact("a", ""), fact("b", "")]), 2);
    // Nothing new: a poll writes nothing.
    assert.equal(first.remember([fact("a", ""), fact("b", "")]), 0);
    // Cleanup deleted "b"; the index lists only "a" now.
    assert.equal(first.remember([fact("a", "")]), 0);
    assert.deepEqual(first.ledger().map((row) => row.id).sort(), ["a", "b"]);
  } finally {
    first.close();
  }
  const reopened = await createInsightsScanStore({ dataDirectory: data });
  try {
    const rows = reopened.ledger();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.find((row) => row.id === "b"), { providerId: "codex", id: "b", cwd: "/w/a", startedMs: 1, bytes: 1, parentId: null });
  } finally {
    reopened.close();
  }
});

test("a session that moves is updated in the ledger, not duplicated", async () => {
  const { data } = await workspace();
  const store = await createInsightsScanStore({ dataDirectory: data });
  try {
    store.remember([fact("a", "")]);
    assert.equal(store.remember([{ ...fact("a", ""), cwd: "/w/renamed", bytes: 9 }]), 1);
    const rows = store.ledger();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].cwd, "/w/renamed");
    assert.equal(rows[0].bytes, 9);
  } finally {
    store.close();
  }
});

test("an older cache gains the ledger and keeps its scanned sessions", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { data } = await workspace();
  await fs.mkdir(data, { recursive: true });
  const db = new DatabaseSync(path.join(data, "insights.sqlite"));
  db.exec(`create table session_scan (
    provider_id text not null, session_id text not null, size_bytes integer not null, mtime_ms integer not null,
    asks integer not null, commands integer not null, edits integer not null, fresh_input integer not null,
    cached_input integer not null, cache_writes integer not null, output integer not null,
    active_ms integer not null default 0, event_count integer not null default 0, scanned_at_ms integer not null,
    primary key (provider_id, session_id));
  insert into session_scan values ('codex', 'old', 1, 1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 1);
  pragma user_version = 2;`);
  db.close();
  const store = await createInsightsScanStore({ dataDirectory: data });
  try {
    assert.equal(store.read().get("old").activeMs, 8);
    assert.deepEqual(store.ledger(), []);
  } finally {
    store.close();
  }
});

test("a scan keeps its hours and whether it read the whole transcript", async () => {
  const { root, data } = await workspace();
  const transcript = path.join(root, "a.jsonl");
  await fs.writeFile(transcript, "one\n");
  const store = await createInsightsScanStore({ dataDirectory: data });
  try {
    const slots = [{ date: "2026-03-02", hour: 10, activeMs: 500, events: 2, asks: 1, commands: 1, edits: 0, freshInput: 7, cachedInput: 0, cacheWrites: 0, output: 3 }];
    await scanSessions({
      pending: await pendingScans([fact("a", transcript)], store.read()), store,
      readEvents: async () => ({ ...result(1, 1), coverage: { unparseable: 2, oversized: 0 }, timing: { activeMs: 500, eventCount: 2, slots } }),
    });
    const row = store.read().get("a");
    assert.equal(row.partial, true);
    assert.deepEqual(row.slots, slots);
  } finally {
    store.close();
  }
});

test("a transcript is partial when lines could not be read or the pass stopped short", () => {
  assert.equal(readInPart({ coverage: { unparseable: 0, oversized: 0 }, tokens: { available: true, complete: true } }), false);
  assert.equal(readInPart({ coverage: { unparseable: 1 } }), true);
  // A record parsed but empty of text loses nothing; a line that is not JSON might.
  assert.equal(readInPart({ coverage: { unparseable: 3 }, timing: { malformed: 0 } }), false);
  assert.equal(readInPart({ coverage: { unparseable: 3 }, timing: { malformed: 1 } }), true);
  assert.equal(readInPart({ coverage: { oversized: 1 } }), true);
  assert.equal(readInPart({ coverage: {}, tokens: { complete: false } }), true);
  assert.equal(readInPart({ coverage: {}, window: { complete: false } }), true);
  // Unknown record types flag the read; types checked to carry no figures do not.
  assert.equal(readInPart({ coverage: { unmapped: 3, unmappedTypes: [{ type: "response_item:compaction", count: 2 }, { type: "event_msg:item_completed", count: 1 }] } }), false);
  assert.equal(readInPart({ coverage: { unmapped: 2, unmappedTypes: [{ type: "response_item:new_thing", count: 2 }] } }), true);
  // Records past the reader's named types are unknown.
  assert.equal(readInPart({ coverage: { unmapped: 5, unmappedTypes: [{ type: "response_item:compaction", count: 4 }] } }), true);
});

test("history can be turned off, letting go of sessions no longer on disk, and deleted", async () => {
  const { root, data } = await workspace();
  const transcript = path.join(root, "a.jsonl");
  await fs.writeFile(transcript, "one\n");
  const store = await createInsightsScanStore({ dataDirectory: data });
  try {
    assert.equal(store.historyEnabled(), true);
    const kept = fact("a", transcript);
    const gone = { ...fact("b", path.join(root, "b.jsonl")) };
    store.remember([kept, gone]);
    store.write([{ providerId: "codex", sessionId: "b", sizeBytes: 1, mtimeMs: 1, asks: 0, commands: 0, edits: 0, freshInput: 0, cachedInput: 0, cacheWrites: 0, output: 0, activeMs: 9, eventCount: 1, slots: [] }]);
    store.setHistoryEnabled(false);
    assert.equal(store.historyEnabled(), false);
    assert.equal(store.forget([kept]), 1);
    assert.deepEqual(store.ledger().map((row) => row.id), ["a"]);
    assert.equal(store.read().has("b"), false);
    store.setHistoryEnabled(true);
    store.clear();
    assert.deepEqual(store.ledger(), []);
    assert.equal(store.read().size, 0);
    assert.equal(store.historyEnabled(), true);
  } finally {
    store.close();
  }
});

test("a version 3 cache is marked for a fresh read and keeps its totals meanwhile", async () => {
  const { root, data } = await workspace();
  const transcript = path.join(root, "a.jsonl");
  await fs.writeFile(transcript, "one\n");
  const first = await createInsightsScanStore({ dataDirectory: data });
  await scanSessions({ pending: await pendingScans([fact("a", transcript)], first.read()), store: first, readEvents: async () => result(1, 4) });
  first.close();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(data, "insights.sqlite"));
  db.exec(`drop table session_activity; drop table insights_meta; drop table session_fork;
    create table scan_copy (
      provider_id text not null, session_id text not null, size_bytes integer not null, mtime_ms integer not null,
      asks integer not null, commands integer not null, edits integer not null, fresh_input integer not null,
      cached_input integer not null, cache_writes integer not null, output integer not null,
      active_ms integer not null default 0, event_count integer not null default 0, scanned_at_ms integer not null,
      primary key (provider_id, session_id));
    insert into scan_copy select provider_id, session_id, size_bytes, mtime_ms, asks, commands, edits, fresh_input, cached_input, cache_writes, output, active_ms, event_count, scanned_at_ms from session_scan;
    drop table session_scan; alter table scan_copy rename to session_scan; pragma user_version = 3;`);
  db.close();
  const store = await createInsightsScanStore({ dataDirectory: data });
  try {
    assert.equal(store.read().get("a").commands, 4);
    assert.equal((await pendingScans([fact("a", transcript)], store.read())).length, 1);
  } finally {
    store.close();
  }
});
