// Transcript-derived Insights facts, cached on disk. Reading a transcript is
// cheap (roughly 850 MB/s) but there are gigabytes of them, so each session is
// scanned once and re-scanned only when its file changes.
//
// Each scan also records when the work happened, hour by hour, so a session
// started in January and resumed in February credits each month its own time
// and tokens. And it records whether the transcript could be read in full: one
// with malformed or oversized lines is marked partial, so totals built on it
// can say they are a floor.
//
// The same file keeps a ledger of every session the index has ever listed.
// Cleanup deletes sessions, and without the ledger a month that has closed
// would lose sessions, hours and tokens each time it ran: the recap of a year
// would undercount its own early months. Keeping it is on by default and can
// be turned off, and everything kept can be deleted. Rows stay on this machine.
import { promises as fs } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { getDefaultDataDirectory } from "./platform.mjs";
import { SESSION_EVENT_REASON } from "./session-events.mjs";
import { TOKEN_UNAVAILABLE_REASON, TOKEN_WARNING } from "./session-tokens.mjs";

const SCHEMA_VERSION = 10;
const WRITE_BATCH = 64;

function error(message) {
  return Object.assign(new Error(message), { code: "INSIGHTS_SCAN_ERROR" });
}

const rowKey = (providerId, sessionId) => `${providerId}\u0000${sessionId}`;

export async function fileStamp(filePath) {
  if (!filePath) return null;
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return { sizeBytes: stat.size, mtimeMs: Math.round(stat.mtimeMs) };
  } catch (issue) {
    if (issue.code === "ENOENT" || issue.code === "EACCES") return null;
    throw issue;
  }
}

export async function createInsightsScanStore({ dataDirectory = getDefaultDataDirectory() } = {}) {
  if (typeof dataDirectory !== "string" || !path.isAbsolute(dataDirectory)) {
    throw error("Choose an absolute application data folder.");
  }
  await fs.mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  const databasePath = path.join(dataDirectory, "insights.sqlite");
  try {
    const stat = await fs.lstat(databasePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw error("The insights cache path is not a regular file.");
  } catch (issue) {
    if (issue.code !== "ENOENT") throw issue;
  }

  const db = new DatabaseSync(databasePath, { timeout: 5000 });
  try {
    db.exec("begin immediate");
    const { user_version: version } = db.prepare("pragma user_version").get();
    if (version > SCHEMA_VERSION) throw error("This insights cache version is not supported.");
    if (version === 0) {
      db.exec(`create table session_scan (
        provider_id text not null,
        session_id text not null,
        size_bytes integer not null,
        mtime_ms integer not null,
        asks integer not null,
        commands integer not null,
        edits integer not null,
        fresh_input integer not null,
        cached_input integer not null,
        cache_writes integer not null,
        output integer not null,
        active_ms integer not null default 0,
        event_count integer not null default 0,
        scanned_at_ms integer not null,
        primary key (provider_id, session_id)
      );`);
    } else if (version === 1) {
      // Active time arrived after the first release, and a cached row cannot
      // gain it without reading the transcript again. Clearing is honest and
      // costs seconds: the whole corpus re-scans at roughly 850 MB/s, where
      // keeping the rows would leave every old session reporting no time at all.
      db.exec(`alter table session_scan add column active_ms integer not null default 0;
      alter table session_scan add column event_count integer not null default 0;
      delete from session_scan;`);
    }
    if (version < 3) {
      db.exec(`create table session_ledger (
        provider_id text not null,
        session_id text not null,
        cwd text not null,
        started_ms integer not null,
        bytes integer not null,
        first_seen_ms integer not null,
        primary key (provider_id, session_id)
      );`);
    }
    if (version < 4) {
      // Rows from before the hourly record keep their totals, credited to the
      // day the session started, until the transcript is read again: marking
      // them stale re-reads every session still on disk, and one since deleted
      // keeps what was known of it.
      db.exec(`alter table session_scan add column partial integer not null default 0;
      update session_scan set mtime_ms = -1;
      create table session_activity (
        provider_id text not null,
        session_id text not null,
        date text not null,
        hour integer not null,
        active_ms integer not null,
        events integer not null,
        asks integer not null,
        commands integer not null,
        edits integer not null,
        primary key (provider_id, session_id, date, hour)
      );
      create table insights_meta (key text primary key, value text not null);`);
    }
    if (version < 5) {
      // Tokens per hour arrived after hours themselves; each session is read
      // again to count them, and keeps its totals until it is.
      db.exec(`alter table session_activity add column fresh_input integer not null default 0;
      alter table session_activity add column cached_input integer not null default 0;
      alter table session_activity add column cache_writes integer not null default 0;
      alter table session_activity add column output integer not null default 0;
      update session_scan set mtime_ms = -1;`);
    }
    if (version < 6) {
      // A fork's hours counted the parent turns it replays, and records of an
      // unknown type did not mark a read as partial. Each session is read again.
      db.exec("update session_scan set mtime_ms = -1;");
    }
    if (version < 7) {
      // A Codex fork replays its parent's turns, and only the parent says which
      // they are. They are kept here while the parent is on disk, so a fork
      // whose parent is later cleaned up still counts only its own tokens.
      // Sessions are read again: a fork read without its parent counted the
      // replay as its own spend.
      db.exec(`create table session_fork (
        provider_id text not null,
        session_id text not null,
        parent_id text not null,
        running_totals text not null,
        turn_totals text not null,
        primary key (provider_id, session_id)
      );
      update session_scan set mtime_ms = -1;`);
    }
    if (version < 8) {
      // Subagents are kept in the ledger beside the sessions that started
      // them, so their work stays counted, and never as a session, once
      // cleanup removes them.
      const columns = db.prepare("pragma table_info(session_ledger)").all().map((column) => column.name);
      if (!columns.includes("parent_id")) db.exec("alter table session_ledger add column parent_id text;");
    }
    if (version < 9) {
      // Records parsed but empty of text no longer mark a read as partial;
      // only lines that are not JSON do. Each session is read again.
      db.exec("update session_scan set mtime_ms = -1;");
    }
    if (version < 10) {
      // Compressed Codex rollouts can now be read; refresh older scans that
      // may have counted them as missing or unreadable.
      db.exec("update session_scan set mtime_ms = -1 where provider_id = 'codex';");
    }
    if (version < SCHEMA_VERSION) db.exec(`pragma user_version = ${SCHEMA_VERSION};`);
    db.exec("commit");
    db.exec("pragma journal_mode = wal");
    await fs.chmod(databasePath, 0o600);
  } catch (issue) {
    if (db.isTransaction) db.exec("rollback");
    db.close();
    throw issue;
  }

  const selectAll = db.prepare("select * from session_scan");
  const selectActivity = db.prepare("select * from session_activity order by date, hour");
  const upsert = db.prepare(`insert into session_scan
    (provider_id, session_id, size_bytes, mtime_ms, asks, commands, edits, fresh_input, cached_input, cache_writes, output, active_ms, event_count, partial, scanned_at_ms)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(provider_id, session_id) do update set
      size_bytes = excluded.size_bytes, mtime_ms = excluded.mtime_ms,
      asks = excluded.asks, commands = excluded.commands, edits = excluded.edits,
      fresh_input = excluded.fresh_input, cached_input = excluded.cached_input,
      cache_writes = excluded.cache_writes, output = excluded.output,
      active_ms = excluded.active_ms, event_count = excluded.event_count,
      partial = excluded.partial, scanned_at_ms = excluded.scanned_at_ms`);
  const clearActivity = db.prepare("delete from session_activity where provider_id = ? and session_id = ?");
  const addActivity = db.prepare(`insert into session_activity
    (provider_id, session_id, date, hour, active_ms, events, asks, commands, edits, fresh_input, cached_input, cache_writes, output)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const readMeta = db.prepare("select value from insights_meta where key = ?");
  const writeMeta = db.prepare(`insert into insights_meta (key, value) values (?, ?)
    on conflict(key) do update set value = excluded.value`);

  const selectLedger = db.prepare("select provider_id, session_id, cwd, started_ms, bytes, parent_id from session_ledger");
  const keep = db.prepare(`insert into session_ledger (provider_id, session_id, cwd, started_ms, bytes, first_seen_ms, parent_id)
    values (?, ?, ?, ?, ?, ?, ?)
    on conflict(provider_id, session_id) do update set
      cwd = excluded.cwd, started_ms = excluded.started_ms, bytes = excluded.bytes, parent_id = excluded.parent_id`);
  const ledgerValue = (cwd, startedMs, bytes, parentId) => `${cwd}\u0000${startedMs}\u0000${bytes}\u0000${parentId ?? ""}`;
  // What the ledger already holds, so a poll that finds nothing new writes
  // nothing.
  const kept = new Map(selectLedger.all().map((row) => [rowKey(row.provider_id, row.session_id), ledgerValue(row.cwd, row.started_ms, row.bytes, row.parent_id)]));

  const selectFork = db.prepare("select parent_id, running_totals, turn_totals from session_fork where provider_id = ? and session_id = ?");
  const keepFork = db.prepare(`insert into session_fork (provider_id, session_id, parent_id, running_totals, turn_totals)
    values (?, ?, ?, ?, ?)
    on conflict(provider_id, session_id) do update set
      parent_id = excluded.parent_id, running_totals = excluded.running_totals, turn_totals = excluded.turn_totals`);
  const dropFork = db.prepare("delete from session_fork where provider_id = ? and session_id = ?");
  const dropLedger = db.prepare("delete from session_ledger where provider_id = ? and session_id = ?");
  const dropScan = db.prepare("delete from session_scan where provider_id = ? and session_id = ?");

  let closed = false;

  return {
    // Keyed by session id so the summariser can join without knowing providers.
    read() {
      if (closed) throw error("The insights cache is closed.");
      const slots = new Map();
      for (const row of selectActivity.all()) {
        const key = rowKey(row.provider_id, row.session_id);
        if (!slots.has(key)) slots.set(key, []);
        slots.get(key).push({
          date: row.date, hour: row.hour, activeMs: row.active_ms, events: row.events,
          asks: row.asks, commands: row.commands, edits: row.edits,
          freshInput: row.fresh_input, cachedInput: row.cached_input, cacheWrites: row.cache_writes, output: row.output,
        });
      }
      const byId = new Map();
      for (const row of selectAll.all()) {
        byId.set(row.session_id, {
          providerId: row.provider_id, sessionId: row.session_id,
          sizeBytes: row.size_bytes, mtimeMs: row.mtime_ms,
          asks: row.asks, commands: row.commands, edits: row.edits,
          freshInput: row.fresh_input, cachedInput: row.cached_input,
          cacheWrites: row.cache_writes, output: row.output,
          activeMs: row.active_ms ?? 0, eventCount: row.event_count ?? 0,
          partial: Boolean(row.partial),
          slots: slots.get(rowKey(row.provider_id, row.session_id)) ?? [],
        });
      }
      return byId;
    },
    write(rows, now = Date.now()) {
      if (closed) throw error("The insights cache is closed.");
      if (!rows.length) return;
      db.exec("begin immediate");
      try {
        for (const row of rows) {
          upsert.run(row.providerId, row.sessionId, row.sizeBytes, row.mtimeMs,
            row.asks, row.commands, row.edits,
            row.freshInput, row.cachedInput, row.cacheWrites, row.output,
            row.activeMs, row.eventCount, row.partial ? 1 : 0, now);
          clearActivity.run(row.providerId, row.sessionId);
          for (const slot of row.slots ?? []) {
            addActivity.run(row.providerId, row.sessionId, slot.date, slot.hour,
              slot.activeMs, slot.events, slot.asks, slot.commands, slot.edits,
              Math.round(slot.freshInput ?? 0), Math.round(slot.cachedInput ?? 0), Math.round(slot.cacheWrites ?? 0), Math.round(slot.output ?? 0));
          }
        }
        db.exec("commit");
      } catch (issue) {
        if (db.isTransaction) db.exec("rollback");
        throw issue;
      }
    },
    // Records the sessions the index lists now. Nothing is ever removed: a
    // session deleted from disk is still work that was done.
    remember(facts, now = Date.now()) {
      if (closed) throw error("The insights cache is closed.");
      const changed = [];
      for (const fact of facts) {
        const key = rowKey(fact.providerId, fact.id);
        const value = ledgerValue(fact.cwd, fact.startedMs, fact.bytes, fact.parentId);
        if (kept.get(key) !== value) changed.push([key, value, fact]);
      }
      if (!changed.length) return 0;
      db.exec("begin immediate");
      try {
        for (const [, , fact] of changed) keep.run(fact.providerId, fact.id, fact.cwd, fact.startedMs, fact.bytes, now, fact.parentId ?? null);
        db.exec("commit");
      } catch (issue) {
        if (db.isTransaction) db.exec("rollback");
        throw issue;
      }
      for (const [key, value] of changed) kept.set(key, value);
      return changed.length;
    },
    ledger() {
      if (closed) throw error("The insights cache is closed.");
      return selectLedger.all().map((row) => ({
        providerId: row.provider_id, id: row.session_id, cwd: row.cwd, startedMs: row.started_ms, bytes: row.bytes,
        parentId: row.parent_id ?? null,
      }));
    },
    // The parent turns a fork replays, as read while the parent was on disk.
    forkPrefix(providerId, sessionId) {
      if (closed) throw error("The insights cache is closed.");
      const row = selectFork.get(providerId, sessionId);
      if (!row) return null;
      try {
        return { parentId: row.parent_id, prefix: { runningTotals: JSON.parse(row.running_totals), turnTotals: JSON.parse(row.turn_totals) } };
      } catch {
        return null;
      }
    },
    keepForkPrefix(providerId, sessionId, parentId, prefix) {
      if (closed) throw error("The insights cache is closed.");
      keepFork.run(providerId, sessionId, parentId, JSON.stringify(prefix.runningTotals ?? []), JSON.stringify(prefix.turnTotals ?? []));
    },
    // Whether sessions deleted from disk stay counted. On unless turned off.
    historyEnabled() {
      if (closed) throw error("The insights cache is closed.");
      return readMeta.get("history")?.value !== "off";
    },
    setHistoryEnabled(enabled) {
      if (closed) throw error("The insights cache is closed.");
      writeMeta.run("history", enabled ? "on" : "off");
    },
    // Without history, what is kept of sessions no longer on disk goes: their
    // ledger rows and what their transcripts said.
    forget(liveFacts) {
      if (closed) throw error("The insights cache is closed.");
      const live = new Set(liveFacts.map((fact) => rowKey(fact.providerId, fact.id)));
      const gone = [...kept.keys()].filter((key) => !live.has(key));
      const scanned = selectAll.all().map((row) => rowKey(row.provider_id, row.session_id)).filter((key) => !live.has(key));
      const keys = [...new Set([...gone, ...scanned])];
      if (!keys.length) return 0;
      db.exec("begin immediate");
      try {
        for (const key of keys) {
          const [providerId, sessionId] = key.split("\u0000");
          dropLedger.run(providerId, sessionId);
          dropScan.run(providerId, sessionId);
          clearActivity.run(providerId, sessionId);
          dropFork.run(providerId, sessionId);
        }
        db.exec("commit");
      } catch (issue) {
        if (db.isTransaction) db.exec("rollback");
        throw issue;
      }
      for (const key of gone) kept.delete(key);
      return keys.length;
    },
    // Deletes everything Insights has kept. Transcripts still on disk are read
    // again the next time the panel opens.
    clear() {
      if (closed) throw error("The insights cache is closed.");
      db.exec("begin immediate");
      try {
        db.exec("delete from session_ledger; delete from session_scan; delete from session_activity; delete from session_fork;");
        db.exec("commit");
      } catch (issue) {
        if (db.isTransaction) db.exec("rollback");
        throw issue;
      }
      kept.clear();
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

// Record types the readers do not map but that were checked against real
// transcripts and carry no asks, commands, edits or tokens: Codex's completion
// echoes, compaction summaries and settings changes, and Claude Code's
// bookkeeping records. Skipping them loses nothing Insights counts.
const UNMAPPED_WITHOUT_FIGURES = new Set([
  "event_msg:item_completed",
  "response_item:compaction",
  "response_item:configuration_update",
  "claude:denial-counts",
  "claude:pr-link",
  "claude:artifact-autoreact-ledger",
]);

// Unmapped records of any other type. The reader lists only its most common
// types, so whatever it does not name is counted as unknown.
function unknownRecords(coverage) {
  const known = (coverage.unmappedTypes ?? [])
    .filter((entry) => UNMAPPED_WITHOUT_FIGURES.has(entry?.type))
    .reduce((sum, entry) => sum + (Number(entry.count) || 0), 0);
  return Math.max(0, (coverage.unmapped ?? 0) - known);
}

// What each caveat on a token count means for Insights. "partial" marks the
// read as a floor; "none" leaves it whole. A caveat or reason not listed here
// is treated as partial, and a test fails until it is listed.
//
// A fork whose parent is gone carries the parent's replayed turns in its total.
// The scan replaces that total with the fork's own turns when it kept the
// parent's earlier, and otherwise drops the count and says so with the reason
// below; either way the replay is never shown as the fork's spend.
export const FORK_TOKENS_UNVERIFIED = "fork-tokens-unverified";
export const TOKEN_WARNING_EFFECT = Object.freeze({
  // Fresh input is approximate; the total is exact, and Insights shows totals.
  [TOKEN_WARNING.CACHE_WRITE_UNDERFLOW]: "none",
  [TOKEN_WARNING.FORK_PARENT_MISSING]: "partial",
  [TOKEN_WARNING.INCOMPLETE_SCAN]: "partial",
});
export const TOKEN_REASON_EFFECT = Object.freeze({
  // The transcript has no billed turns: nothing was missed.
  [TOKEN_UNAVAILABLE_REASON.ABSENT]: "none",
  [TOKEN_UNAVAILABLE_REASON.INCOMPLETE]: "partial",
  [SESSION_EVENT_REASON.NO_RECOGNIZED_EVENTS]: "none",
  // No transcript to read: the session is not counted as scanned at all.
  [SESSION_EVENT_REASON.NO_TRANSCRIPT_PATH]: "none",
  [SESSION_EVENT_REASON.TRANSCRIPT_MISSING]: "none",
  [FORK_TOKENS_UNVERIFIED]: "partial",
});

function tokensInPart(tokens) {
  if (!tokens) return false;
  if (tokens.complete === false) return true;
  if (tokens.available === false) return (TOKEN_REASON_EFFECT[tokens.reason] ?? "partial") === "partial";
  return (tokens.warnings ?? []).some((warning) => (TOKEN_WARNING_EFFECT[warning] ?? "partial") === "partial");
}

// A transcript was read only in part when lines were not JSON, were too large
// to read or were of a type the reader does not know, or when the token count
// carries a caveat that makes it a floor. The reader's own "unparseable" count
// also holds records it parsed but found no text in, which lose nothing; the
// scan's timer counts the lines that were not JSON, and that count is used
// when there is one.
export function readInPart(result) {
  const coverage = result?.coverage ?? {};
  const malformed = Number.isFinite(result?.timing?.malformed) ? result.timing.malformed : coverage.unparseable ?? 0;
  if (malformed > 0 || (coverage.oversized ?? 0) > 0) return true;
  if (unknownRecords(coverage) > 0) return true;
  if (result?.window?.complete === false) return true;
  return tokensInPart(result?.tokens);
}

// Which sessions still need reading: never scanned, or the transcript moved on.
export async function pendingScans(facts, cached) {
  const pending = [];
  for (const fact of facts) {
    if (!fact.path) continue;
    const stamp = await fileStamp(fact.path);
    if (!stamp) continue;
    const row = cached.get(fact.id);
    if (row && row.sizeBytes === stamp.sizeBytes && row.mtimeMs === stamp.mtimeMs) continue;
    pending.push({ fact, stamp });
  }
  return pending;
}

export async function scanSessions({ pending, readEvents, onProgress = () => {}, onFailure = () => {}, signal, store }) {
  const written = [];
  let batch = [];
  let done = 0;
  for (const item of pending) {
    if (signal?.aborted) break;
    let result = null;
    try {
      result = await readEvents(item.fact);
    } catch {
      // A transcript that cannot be read is skipped rather than failing the run;
      // it is retried the next time its file changes, and reported meanwhile.
      result = null;
    }
    // An interrupted transcript must stay pending, with any earlier verified
    // totals intact, rather than caching the current file stamp for half a read.
    if (signal?.aborted) break;
    done += 1;
    if (!result) onFailure(item.fact);
    if (result) {
      const totals = result.tokens?.available ? result.tokens.totals ?? {} : {};
      const row = {
        providerId: item.fact.providerId, sessionId: item.fact.id,
        sizeBytes: item.stamp.sizeBytes, mtimeMs: item.stamp.mtimeMs,
        asks: result.summary?.asks ?? 0,
        commands: result.summary?.commands ?? 0,
        edits: result.summary?.edits ?? 0,
        freshInput: totals.freshInput ?? 0, cachedInput: totals.cachedInput ?? 0,
        cacheWrites: totals.cacheWrites ?? 0, output: totals.output ?? 0,
        activeMs: result.timing?.activeMs ?? 0, eventCount: result.timing?.eventCount ?? 0,
        partial: readInPart(result),
        slots: result.timing?.slots ?? [],
      };
      batch.push(row);
      written.push(row);
    }
    if (batch.length >= WRITE_BATCH) { store.write(batch); batch = []; }
    onProgress({ done, total: pending.length });
  }
  if (batch.length) store.write(batch);
  return written;
}
