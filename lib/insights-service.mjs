// Joins the provider session indexes with the cached transcript scan and hands
// the UI a finished summary. The index is cheap and read on demand; the scan is
// slower, so it runs in the background and the summary says how far it has got.
import { promises as fs } from "node:fs";
import path from "node:path";

import { getProvider, listProviders } from "./providers/index.mjs";
import {
  addDays as addDaysISO, compiledCandidates, localDate, periodFor, projectName, sessionFact, shiftAnchor, summarizeInsights,
  withLedger, worthCompiling,
} from "./insights.mjs";
import { buildClaims } from "./insights-claims.mjs";
import { createInsightsScanStore, FORK_TOKENS_UNVERIFIED, pendingScans, scanSessions } from "./insights-scan.mjs";
import { getDefaultDataDirectory } from "./platform.mjs";
import { createClaudeTokenCollector } from "./providers/claude-code/tokens.mjs";
import { createCodexTokenCollector, readForkPrefix } from "./providers/codex/tokens.mjs";
import { SESSION_EVENT_KIND } from "./session-events.mjs";

const FACTS_TTL_MS = 30_000;
const PAGE_SIZE = 100;
// A pause longer than this is the person walking away, not working. Summing the
// gaps under it turns a transcript into time actually spent, which the index
// cannot give: created-to-updated measures how long a file stayed open and runs
// to months for sessions that were resumed.
const IDLE_CUTOFF_MS = 25 * 60 * 1000;

// Folds timestamps as the reader streams them, keeping running totals per
// local hour rather than the events, so a 90 MB transcript costs nothing to
// time. Each gap is credited to the hour the later event fell in, so work
// resumed weeks later is counted when it happened.
//
// Tokens are counted the same way: the provider's own token counter reads every
// record alongside, and what it adds while a record's hour is current is
// credited to that hour. A transcript with 99 tokens in January and 1 in
// February says exactly that. A record with no timestamp of its own belongs to
// the hour of the record before it.
//
// A Codex fork replays its parent's turns before its own. Given the parent's
// turns as `prefix`, the counter leaves the replay out, as the session's own
// total does, so a fork made in February of a January chat spends nothing in
// January.
const TOKEN_KINDS = ["freshInput", "cachedInput", "cacheWrites", "output"];
const TOKEN_COLLECTORS = {
  codex: ({ prefix }) => createCodexTokenCollector({ prefix }),
  "claude-code": () => createClaudeTokenCollector(),
};

export function createTimer(providerId, { prefix = null } = {}) {
  let previous = null;
  let activeMs = 0;
  let eventCount = 0;
  // Lines that are not JSON at all. The readers also call a record they parsed
  // but found no text in "unparseable" (an empty message, a compaction whose
  // summary is not text); those hold nothing Insights counts, while a line
  // that cannot be parsed might hold anything.
  let malformed = 0;
  const slots = new Map();
  const slotAt = (at) => {
    const date = localDate(at);
    const hour = new Date(at).getHours();
    const key = `${date} ${hour}`;
    if (!slots.has(key)) {
      slots.set(key, { date, hour, activeMs: 0, events: 0, asks: 0, commands: 0, edits: 0, freshInput: 0, cachedInput: 0, cacheWrites: 0, output: 0 });
    }
    return slots.get(key);
  };
  const collector = TOKEN_COLLECTORS[providerId]?.({ prefix }) ?? null;
  let tokenSlot = null;
  let counted = Object.fromEntries(TOKEN_KINDS.map((kind) => [kind, 0]));
  const settle = () => {
    if (!collector || !tokenSlot) return;
    const result = collector.result();
    const totals = result.fork?.own ?? result.totals;
    for (const kind of TOKEN_KINDS) {
      tokenSlot[kind] += Math.max(0, (totals[kind] ?? 0) - counted[kind]);
      counted[kind] = totals[kind] ?? 0;
    }
  };
  return {
    onRecord({ classification, events, entry }) {
      if (classification === "unparseable" && !(entry?.parsed && typeof entry.parsed === "object")) malformed += 1;
      if (collector && entry?.parsed && typeof entry.parsed === "object") {
        const stamped = Date.parse(entry.parsed.timestamp);
        const at = Number.isFinite(stamped) && stamped > 0 ? stamped : Number(events?.find((event) => Number(event?.atMs) > 0)?.atMs) || null;
        if (at) {
          const slot = slotAt(at);
          if (slot !== tokenSlot) { settle(); tokenSlot = slot; }
        }
        collector.record(entry.parsed);
      }
      for (const event of events ?? []) {
        const at = Number(event?.atMs);
        if (!Number.isFinite(at) || at <= 0) continue;
        eventCount += 1;
        const slot = slotAt(at);
        slot.events += 1;
        if (event.kind === SESSION_EVENT_KIND.ASK && !event.injected) slot.asks += 1;
        if (event.kind === SESSION_EVENT_KIND.RAN) slot.commands += 1;
        if (event.kind === SESSION_EVENT_KIND.EDIT) slot.edits += 1;
        if (previous !== null) {
          const gap = at - previous;
          if (gap > 0 && gap <= IDLE_CUTOFF_MS) { activeMs += gap; slot.activeMs += gap; }
        }
        previous = at;
      }
    },
    get timing() {
      settle();
      return { activeMs, eventCount, malformed, slots: [...slots.values()] };
    },
  };
}

// The parent turns a Codex fork replays. Read from the parent while it is on
// disk and whole, and kept, so that once cleanup removes the parent the fork
// can still be told apart from what it inherited. Without them, a fork's own
// tokens cannot be known.
//
// A lineage that cannot be read at all is not taken to mean "not a fork": the
// session is treated as a fork whose parent could not be read, so its tokens
// come from turns kept earlier or are not shown, and never from a guess.
async function forkPrefixFor(fact, options, cache, signal) {
  if (fact.providerId !== "codex") return { fork: false, prefix: null };
  let fork;
  try {
    fork = await readForkPrefix({ codexHome: options.codexHome, id: fact.id, signal });
  } catch {
    fork = { parentId: null, prefix: null };
  }
  if (!fork) return { fork: false, prefix: null };
  if (fork.prefix) {
    cache.keepForkPrefix(fact.providerId, fact.id, fork.parentId, fork.prefix);
    return { fork: true, prefix: fork.prefix };
  }
  const kept = cache.forkPrefix(fact.providerId, fact.id);
  const usable = kept && (fork.parentId === null || kept.parentId === fork.parentId);
  return { fork: true, prefix: usable ? kept.prefix : null };
}

// A fork's tokens come from the timer, never from the provider. The timer,
// given the parent's turns, counts exactly the fork's own, hour by hour. The
// provider cannot be relied on for a fork: it keeps an earlier count in memory
// and reports it after the parent is gone, and it fails the whole read when
// the parent cannot be opened, even where Insights kept the parent's turns.
// Without the parent's turns the fork's own share cannot be known: the count
// is dropped and the read marked partial, rather than showing inherited turns
// as new spend.
function ownTokens(result, timing, { fork, prefix }) {
  if (!fork) return { tokens: result?.tokens, timing };
  if (!prefix) {
    const slots = timing.slots.map((slot) => ({ ...slot, ...Object.fromEntries(TOKEN_KINDS.map((kind) => [kind, 0])) }));
    return { tokens: { available: false, reason: FORK_TOKENS_UNVERIFIED }, timing: { ...timing, slots } };
  }
  const totals = Object.fromEntries(TOKEN_KINDS.map((kind) => [kind, timing.slots.reduce((sum, slot) => sum + (slot[kind] ?? 0), 0)]));
  totals.total = TOKEN_KINDS.reduce((sum, kind) => sum + totals[kind], 0);
  return { tokens: { available: true, totals, total: totals.total, warnings: [] }, timing };
}

// When a transcript's first stamped record was written: a subagent is started
// when its first record is, which the file's own dates do not say reliably.
async function firstTimestamp(filePath) {
  let handle;
  try {
    handle = await fs.open(filePath, "r");
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    for (const line of buffer.subarray(0, bytesRead).toString("utf8").split("\n")) {
      try {
        const at = Date.parse(JSON.parse(line)?.timestamp);
        if (Number.isFinite(at) && at > 0) return at;
      } catch { /* a partial or unrelated line */ }
    }
  } catch { /* unreadable: the caller falls back */ } finally {
    await handle?.close();
  }
  return 0;
}

// Claude Code writes each subagent's transcript into a folder named for the
// session that started it: <session>.jsonl beside <session>/subagents/*.jsonl.
// Their requests are not in the session's own transcript, so they add to it
// rather than repeat it. A folder or file that exists but cannot be read is
// counted as unreadable, so the figures say they may be short, rather than
// skipped as if there were nothing there.
const ABSENT = new Set(["ENOENT", "ENOTDIR"]);
async function claudeSubagents(parent) {
  if (!parent.path?.endsWith(".jsonl")) return { facts: [], unreadable: 0 };
  const folder = path.join(parent.path.slice(0, -".jsonl".length), "subagents");
  let names;
  try { names = await fs.readdir(folder); } catch (issue) {
    return { facts: [], unreadable: ABSENT.has(issue?.code) ? 0 : 1 };
  }
  const facts = [];
  let unreadable = 0;
  for (const name of names.sort()) {
    if (!name.endsWith(".jsonl")) continue;
    const filePath = path.join(folder, name);
    let stat;
    try { stat = await fs.lstat(filePath); } catch (issue) {
      if (!ABSENT.has(issue?.code)) unreadable += 1;
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    const fact = sessionFact({
      id: `${parent.id}:${name.slice(0, -".jsonl".length)}`,
      createdAtMs: await firstTimestamp(filePath) || parent.startedMs,
      cwd: parent.cwd, transcriptBytes: stat.size, rolloutPath: filePath,
    }, "claude-code", { parentId: parent.id });
    if (fact) facts.push(fact);
  }
  return { facts, unreadable };
}

function providerOptions(providerId, home) {
  return providerId === "codex" ? { codexHome: home } : { claudeHome: home };
}

export function createInsightsService({ settings, dataDirectory = getDefaultDataDirectory() }) {
  let closed = false;
  let closePromise = null;
  const scanController = new AbortController();
  const indexing = new Set();
  let factsCache = null;
  let storePromise = null;
  let scanPromise = null;
  let scans = new Map();
  let scanState = { running: false, done: 0, total: 0, scannedSessions: 0 };
  // When the transcripts were last compared with the cache. Checking is cheap
  // but not free, and a panel that polls while a scan runs must not start a
  // fresh check on every poll: that is what kept an idle scan reporting itself
  // as running forever.
  let checkedAtMs = 0;
  let scanFailed = false;

  function store() {
    if (closed) throw new Error("Insights is closed.");
    storePromise ??= createInsightsScanStore({ dataDirectory }).catch((issue) => {
      storePromise = null;
      throw issue;
    });
    return storePromise;
  }

  // The index as it stands. With history on, it is recorded in the ledger and
  // joined with what the ledger remembers of sessions since deleted; with it
  // off, whatever was kept of sessions no longer on disk is let go. A ledger
  // that cannot be opened leaves the live index, never an error.
  let history = { enabled: true, kept: 0, unavailable: false };
  // Subagent transcripts that exist but could not be opened, by the session
  // that started them.
  let unreadable = [];
  // Sessions whose transcript could not be read again after it changed. What
  // was read of them before is kept, and counted as partial until a read
  // succeeds.
  const failedScans = new Set();
  const forSummary = () => {
    if (!failedScans.size) return scans;
    const marked = new Map(scans);
    for (const id of failedScans) if (marked.has(id)) marked.set(id, { ...marked.get(id), partial: true });
    return marked;
  };
  async function collectFacts({ refresh = false } = {}) {
    if (!refresh && factsCache && factsCache.expiresAtMs > Date.now()) return factsCache.facts;
    const operation = indexFacts({ refresh });
    indexing.add(operation);
    let live;
    try { live = await operation; } finally { indexing.delete(operation); }
    let facts = live;
    try {
      const cache = await store();
      if (cache.historyEnabled()) {
        cache.remember(live);
        facts = withLedger(live, cache.ledger());
      } else if (cache.forget(live)) {
        scans = cache.read();
      }
      const sessionsIn = (list) => list.filter((fact) => !fact.parentId).length;
      history = { enabled: cache.historyEnabled(), kept: sessionsIn(facts) - sessionsIn(live), unavailable: false };
    } catch {
      // Without the cache, sessions deleted from disk drop out and nothing can
      // be read; the answer says so rather than passing for the whole.
      facts = live;
      history = { ...history, unavailable: true };
    }
    factsCache = { facts, live, expiresAtMs: Date.now() + FACTS_TTL_MS };
    return facts;
  }

  // Every session, and every subagent a session started. Codex lists its
  // subagent threads when asked; Claude Code keeps them beside the session, in
  // files the index does not list. A subagent's work is credited to the
  // project of the session that started it.
  async function indexFacts({ refresh }) {
    const facts = [];
    for (const provider of listProviders()) {
      const options = providerOptions(provider.id, settings.getHome(provider.id));
      let page = 1;
      let pageCount = 1;
      do {
        const result = await provider.listSessions({ ...options, page, pageSize: PAGE_SIZE, refresh: refresh && page === 1, includeInternals: true });
        pageCount = result.pageCount;
        for (const record of result.records) {
          const parentId = record.isSubagent ? record.parentThreadId || null : null;
          const fact = sessionFact(record, provider.id, { parentId });
          if (fact) facts.push(fact);
        }
        page += 1;
      } while (page <= pageCount);
    }
    const sessions = new Map(facts.filter((fact) => !fact.parentId).map((fact) => [`${fact.providerId}\u0000${fact.id}`, fact]));
    for (const fact of facts) {
      const parent = fact.parentId && sessions.get(`${fact.providerId}\u0000${fact.parentId}`);
      if (parent?.cwd) fact.cwd = parent.cwd;
    }
    unreadable = [];
    for (const parent of sessions.values()) {
      if (parent.providerId !== "claude-code") continue;
      const found = await claudeSubagents(parent);
      facts.push(...found.facts);
      if (found.unreadable) unreadable.push({ providerId: parent.providerId, cwd: parent.cwd, date: parent.date, count: found.unreadable });
    }
    return facts;
  }

  // Which recap the panel offers. A month or year the person is looking at
  // wins when it is over and full enough; otherwise the one on the calendar.
  // Always every agent and every project: a recap is of the whole period.
  function compiledFor({ facts, summary, scale, provider, project, today }) {
    const unfiltered = provider === "all" && project === "all";
    if (unfiltered && (scale === "month" || scale === "year")) {
      const scheduled = compiledCandidates(today).some((item) => periodFor(item.scale, item.anchor, today).id === summary.period.id);
      if ((summary.period.to < today || scheduled) && worthCompiling(summary)) return summary;
    }
    for (const item of compiledCandidates(today)) {
      const candidate = summarizeInsights(facts, { period: periodFor(item.scale, item.anchor, today), scans: forSummary(), unreadable });
      if (worthCompiling(candidate)) return candidate;
    }
    return null;
  }

  // Fire-and-forget: the panel renders from the index straight away and the
  // transcript-derived figures appear when the scan finishes.
  function ensureScan(facts, { force = false } = {}) {
    if (closed || scanPromise) return;
    if (!force && checkedAtMs && Date.now() - checkedAtMs < FACTS_TTL_MS) return;
    scanPromise = (async () => {
      const cache = await store();
      scans = cache.read();
      const pending = await pendingScans(facts, scans);
      checkedAtMs = Date.now();
      scanFailed = false;
      for (const item of pending) failedScans.delete(item.fact.id);
      // Only work that exists is reported as running. A check that finds the
      // cache current is not a scan, and saying otherwise starts another poll.
      scanState = { running: pending.length > 0, done: 0, total: pending.length, scannedSessions: scans.size };
      if (!pending.length) return;
      await scanSessions({
        pending,
        store: cache,
        signal: scanController.signal,
        readEvents: async (fact) => {
          const options = providerOptions(fact.providerId, settings.getHome(fact.providerId));
          const lineage = await forkPrefixFor(fact, options, cache, scanController.signal);
          const timer = createTimer(fact.providerId, { prefix: lineage.prefix });
          // A Claude Code subagent has no index entry; its transcript is read
          // from where it was found.
          const sessionRecord = fact.providerId === "claude-code" && fact.parentId
            ? { id: fact.id, rolloutPath: fact.path, cwd: fact.cwd }
            : undefined;
          const result = await getProvider(fact.providerId).readSessionEvents({
            ...options,
            id: fact.id, sessionRecord, limit: 1, tokens: !lineage.fork, onRecord: timer.onRecord, signal: scanController.signal,
          });
          return result && { ...result, ...ownTokens(result, timer.timing, lineage) };
        },
        onProgress: ({ done, total }) => { scanState = { ...scanState, done, total }; },
        onFailure: (fact) => { failedScans.add(fact.id); },
      });
      scans = cache.read();
      scanState = { running: false, done: pending.length, total: pending.length, scannedSessions: scans.size };
    })().catch(() => {
      // A cache that cannot be built must not take the panel down with it,
      // and must not pass for a finished read either.
      checkedAtMs = Date.now();
      scanFailed = true;
      scanState = { ...scanState, running: false };
    }).finally(() => { scanPromise = null; });
  }

  return {
    // The panel asks again while a scan runs; an agent or the terminal asks
    // once, so waitForScan holds the answer until every transcript is read.
    async read({ scale = "year", anchor, provider = "all", project = "all", refresh = false, waitForScan = false } = {}) {
      if (closed) throw new Error("Insights is closed.");
      const facts = await collectFacts({ refresh });
      if (closed) throw new Error("Insights is closed.");
      const today = localDate(Date.now());
      const period = periodFor(scale, anchor || today, today);
      // Only sessions still on disk can be scanned; the ledger adds none.
      ensureScan(factsCache?.live ?? facts, { force: refresh });
      if (waitForScan && scanPromise) await scanPromise;
      const summary = summarizeInsights(facts, { period, provider, project, scans: forSummary(), unreadable });
      // The comparison is cut to the same number of elapsed days, so a year in
      // progress is never measured against a whole one.
      const earlier = periodFor(scale, shiftAnchor(scale, anchor || today, -1), today);
      const elapsed = Math.round((new Date(`${period.observedTo}T00:00:00`) - new Date(`${period.from}T00:00:00`)) / 86400000);
      const previous = summarizeInsights(facts, {
        period: { ...earlier, observedTo: earlier.observedTo > addDaysISO(earlier.from, elapsed) ? addDaysISO(earlier.from, elapsed) : earlier.observedTo },
        provider, project, scans: forSummary(), unreadable,
      });
      const workspaces = [...new Map(facts.map((fact) => [fact.cwd, projectName(fact.cwd)])).entries()]
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const bounds = facts.reduce((range, fact) => ({
        from: fact.date < range.from ? fact.date : range.from,
        to: fact.date > range.to ? fact.date : range.to,
      }), { from: today, to: today });
      return {
        summary,
        previous: { period: previous.period, sessions: previous.sessions },
        claims: buildClaims(summary),
        compiled: compiledFor({ facts, summary, scale, provider, project, today }),
        workspaces,
        bounds,
        today,
        history,
        scan: {
          // Before the first check has finished the answer is unknown, and the
          // panel says it is reading rather than claiming a finished scan.
          running: scanState.running || (!checkedAtMs && scanPromise !== null),
          done: scanState.done,
          total: scanState.total,
          percent: scanState.total ? Math.round(scanState.done / scanState.total * 100) : scanState.running ? 0 : 100,
          failed: scanFailed,
          coverage: summary.coverage,
        },
      };
    },
    // Whether a year's recap is ready to play: the one the panel offers in
    // December and January, when the year has enough in it. Read from the
    // index and what is already cached, without starting a transcript scan,
    // so the app can ask on every load.
    async yearRecap() {
      const facts = await collectFacts({});
      const today = localDate(Date.now());
      const item = compiledCandidates(today).find((candidate) => candidate.scale === "year");
      if (!item) return { ready: false };
      const summary = summarizeInsights(facts, { period: periodFor("year", item.anchor, today), scans: forSummary(), unreadable });
      if (!worthCompiling(summary)) return { ready: false };
      const { id, label, storyLabel } = summary.period;
      return { ready: true, period: { id, label, storyLabel } };
    },
    // History is on until turned off. Turning it off lets go of what was kept
    // of sessions no longer on disk at the next read.
    async setHistory(enabled) {
      const cache = await store();
      cache.setHistoryEnabled(Boolean(enabled));
      factsCache = null;
      await collectFacts({});
      return history;
    },
    // Deletes everything Insights kept: the ledger and every scan. Transcripts
    // still on disk are read again straight away.
    async deleteHistory() {
      const cache = await store();
      if (scanPromise) await scanPromise.catch(() => {});
      cache.clear();
      scans = new Map();
      factsCache = null;
      checkedAtMs = 0;
      const facts = await collectFacts({});
      ensureScan(factsCache?.live ?? facts, { force: true });
      return history;
    },
    close() {
      closePromise ??= (async () => {
        closed = true;
        scanController.abort();
        await Promise.allSettled([...indexing]);
        await scanPromise;
        if (!storePromise) return;
        try { (await storePromise).close(); } catch { /* already gone */ }
        storePromise = null;
      })();
      return closePromise;
    },
  };
}
