import assert from "node:assert/strict";
import test from "node:test";

import {
  addDays, compiledCandidates, localDate, periodFor, projectName, sessionFact, shiftAnchor, summarizeInsights, withLedger, worthCompiling,
} from "../lib/insights.mjs";
import { buildClaims } from "../lib/insights-claims.mjs";

const at = (date, hour) => new Date(`${date}T${String(hour).padStart(2, "0")}:30:00`).getTime();

function records() {
  const rows = [];
  let index = 0;
  const push = (date, hour, cwd, providerId) => {
    rows.push(sessionFact({
      id: `s-${index += 1}`,
      createdAtMs: at(date, hour),
      updatedAtMs: at(date, hour) + 60000,
      cwd,
      transcriptBytes: 1000,
      rolloutPath: `/tmp/${index}.jsonl`,
    }, providerId));
  };
  // Eleven consecutive days in one project, a weekend-leaning second project,
  // and a third that is opened exactly once.
  for (let day = 0; day < 11; day += 1) push(addDays("2026-03-02", day), 10, "/w/alpha", "codex");
  push("2026-03-07", 22, "/w/beta", "claude-code");
  push("2026-03-08", 23, "/w/beta", "claude-code");
  push("2026-03-14", 22, "/w/beta", "codex");
  push("2026-03-21", 9, "/w/gamma", "codex");
  return rows;
}

const period = periodFor("month", "2026-03-10", "2026-03-31");
const summary = summarizeInsights(records(), { period });

test("period maths stay inside the calendar", () => {
  assert.equal(period.from, "2026-03-01");
  assert.equal(period.to, "2026-03-31");
  assert.equal(periodFor("year", "2026-07-04", "2026-12-31").from, "2026-01-01");
  assert.equal(periodFor("week", "2026-03-04", "2026-12-31").from, "2026-03-02");
  assert.equal(shiftAnchor("month", "2026-03-31", -1), "2026-02-28");
  assert.equal(addDays("2026-02-28", 1), "2026-03-01");
  assert.equal(localDate(at("2026-03-02", 10)), "2026-03-02");
});

test("observedTo never runs past today", () => {
  const partial = periodFor("month", "2026-03-10", "2026-03-09");
  assert.equal(partial.to, "2026-03-31");
  assert.equal(partial.observedTo, "2026-03-09");
});

test("every breakdown reconciles with the session total", () => {
  assert.equal(summary.sessions, 15);
  assert.equal(summary.agents.reduce((sum, agent) => sum + agent.sessions, 0), summary.sessions);
  assert.equal(summary.projects.reduce((sum, item) => sum + item.sessions, 0), summary.sessions);
  assert.equal(summary.daily.reduce((sum, day) => sum + day.total, 0), summary.sessions);
  assert.equal(summary.chart.reduce((sum, row) => sum + row.total, 0), summary.sessions);
  assert.equal(summary.hours.reduce((sum, hour) => sum + hour.sessions, 0), summary.sessions);
  assert.equal(summary.weekdays.reduce((sum, day) => sum + day.sessions, 0), summary.sessions);
  assert.equal(summary.rhythm.flat().reduce((sum, count) => sum + count, 0), summary.sessions);
  assert.equal(summary.daily.filter((day) => day.total).length, summary.activeDays);
  assert.equal(summary.agents.reduce((sum, agent) => sum + agent.percent, 0), 100);
});

test("streaks, gaps and returning projects are counted from real dates", () => {
  assert.equal(summary.longestStreak, 11);
  assert.equal(summary.projectsStarted, 3);
  assert.equal(summary.projectsReturned, 2);
  assert.equal(summary.projectsOnce, 1);
  assert.equal(summary.projects.find((item) => item.name === "gamma").returned, false);
  assert.ok(summary.longestGap >= 5);
});

test("a project is named by its folder, whatever the separator", () => {
  assert.equal(projectName("/Users/me/dev/colore-js"), "colore-js");
  assert.equal(projectName("C:\\work\\atlas"), "atlas");
  assert.equal(projectName(""), "Unknown");
});

test("a session with no start time is not a fact", () => {
  assert.equal(sessionFact({ id: "x", createdAtMs: 0, cwd: "/w/a" }, "codex"), null);
});

test("filters narrow every derived figure together", () => {
  const filtered = summarizeInsights(records(), { period, provider: "claude-code" });
  assert.equal(filtered.sessions, 2);
  assert.equal(filtered.projects.length, 1);
  assert.equal(filtered.projects[0].name, "beta");
  assert.equal(filtered.daily.reduce((sum, day) => sum + day.total, 0), 2);
});

test("transcript figures only count sessions that were scanned", () => {
  const facts = records();
  const scans = new Map([[facts[0].id, {
    asks: 4, commands: 30, edits: 2, freshInput: 10, cachedInput: 20, cacheWrites: 5, output: 5,
  }]]);
  const scanned = summarizeInsights(facts, { period, scans });
  assert.equal(scanned.coverage.scanned, 1);
  assert.equal(scanned.coverage.sessions, 15);
  assert.equal(scanned.events.asks, 4);
  assert.equal(scanned.tokens.total, 40);
  // Nothing scanned means the panel says so rather than showing a confident nil.
  assert.equal(summarizeInsights(facts, { period }).tokens, null);
  assert.equal(summarizeInsights(facts, { period }).events, null);
});

test("claims are chosen by the data and never repeat a family", () => {
  const claims = buildClaims(summary);
  assert.ok(claims.length >= 2 && claims.length <= 3);
  assert.equal(new Set(claims.map((claim) => claim.family)).size, claims.length);
  for (const claim of claims) {
    assert.ok(claim.headline.length > 0);
    assert.ok(claim.score > 0);
    assert.ok(["pair", "name", "percent", "count", "clock", "split", "duration"].includes(claim.shape));
  }
  assert.ok(claims.some((claim) => claim.id === "persistence-streak"));
});

test("a quiet history still produces one honest claim", () => {
  const single = [sessionFact({
    id: "only", createdAtMs: at("2026-03-04", 11), updatedAtMs: at("2026-03-04", 11),
    cwd: "/w/a", transcriptBytes: 1, rolloutPath: "/tmp/a.jsonl",
  }, "codex")];
  const claims = buildClaims(summarizeInsights(single, { period }));
  assert.equal(claims.length, 1);
  assert.match(claims[0].headline, /1 session/u);
});

test("an empty period produces no claims and no NaN", () => {
  const empty = summarizeInsights([], { period });
  assert.equal(empty.sessions, 0);
  assert.equal(empty.activeDays, 0);
  assert.equal(empty.longestStreak, 0);
  assert.equal(empty.weekendShare, 0);
  assert.equal(empty.averageSessions, 0);
  assert.deepEqual(buildClaims(empty), []);
});

test("Compiled is the year through December and January, the month just gone otherwise", () => {
  assert.deepEqual(compiledCandidates("2026-12-05"), [
    { scale: "year", anchor: "2026-01-01" },
    { scale: "month", anchor: "2026-11-01" }, { scale: "month", anchor: "2026-10-01" }, { scale: "month", anchor: "2026-09-01" },
  ]);
  assert.deepEqual(compiledCandidates("2027-01-20")[0], { scale: "year", anchor: "2026-01-01" });
  assert.deepEqual(compiledCandidates("2027-01-20")[1], { scale: "month", anchor: "2026-12-01" });
  // The rest of the year offers no year at all, only the last three months.
  assert.deepEqual(compiledCandidates("2027-03-10"), [
    { scale: "month", anchor: "2027-02-01" }, { scale: "month", anchor: "2027-01-01" }, { scale: "month", anchor: "2026-12-01" },
  ]);
  assert.ok(compiledCandidates("2027-07-31").every((item) => item.scale === "month"));
});

test("a period too quiet to recap is not offered", () => {
  const march = summarizeInsights(records(), { period: periodFor("month", "2026-03-01", "2026-12-05") });
  assert.equal(worthCompiling(march), true);
  const april = summarizeInsights(records(), { period: periodFor("month", "2026-04-01", "2026-12-05") });
  assert.equal(worthCompiling(april), false);
  // Fifteen sessions are a month's worth but not a year's.
  const year = summarizeInsights(records(), { period: periodFor("year", "2026-01-01", "2026-12-05") });
  assert.equal(worthCompiling(year), false);
  // Neither a day nor a week is ever compiled.
  const week = summarizeInsights(records(), { period: periodFor("week", "2026-03-02", "2026-12-05") });
  assert.equal(worthCompiling(week), false);
});

test("sessions cleanup deleted still count, and a live record wins over the ledger", () => {
  const live = records().slice(0, 3);
  const deleted = records()[5];
  const ledger = [
    { providerId: live[0].providerId, id: live[0].id, cwd: "/w/stale", startedMs: live[0].startedMs, bytes: 1 },
    { providerId: deleted.providerId, id: deleted.id, cwd: deleted.cwd, startedMs: deleted.startedMs, bytes: deleted.bytes },
  ];
  const merged = withLedger(live, ledger);
  assert.equal(merged.length, 4);
  assert.equal(merged.find((item) => item.id === live[0].id).cwd, live[0].cwd);
  const kept = merged.find((item) => item.id === deleted.id);
  assert.equal(kept.date, deleted.date);
  // Its transcript is gone, so it is never queued for a scan.
  assert.equal(kept.path, "");
});

test("work resumed in a later month is counted when it was done", () => {
  const fact = sessionFact({ id: "long", createdAtMs: new Date("2026-01-30T10:00:00").getTime(), cwd: "/w/resumed" }, "codex");
  const scans = new Map([["long", {
    asks: 4, commands: 10, edits: 2, freshInput: 1000, cachedInput: 0, cacheWrites: 0, output: 0, activeMs: 3 * 3_600_000, partial: false,
    slots: [
      { date: "2026-01-30", hour: 10, activeMs: 3_600_000, events: 1, asks: 1, commands: 2, edits: 1 },
      { date: "2026-02-03", hour: 9, activeMs: 2 * 3_600_000, events: 3, asks: 3, commands: 8, edits: 1 },
    ],
  }]]);
  const today = "2026-03-01";
  const january = summarizeInsights([fact], { period: periodFor("month", "2026-01-15", today), scans });
  const february = summarizeInsights([fact], { period: periodFor("month", "2026-02-15", today), scans });
  assert.equal(january.sessions, 1);
  assert.equal(february.sessions, 0);
  assert.equal(january.time.activeMs, 3_600_000);
  assert.equal(february.time.activeMs, 2 * 3_600_000);
  assert.equal(january.events.commands, 2);
  assert.equal(february.events.commands, 8);
  // Tokens follow the events: one of four in January, three in February.
  assert.equal(january.tokens.total, 250);
  assert.equal(february.tokens.total, 750);
  // February's working days are active and count toward its streak.
  assert.equal(february.activeDays, 1);
  assert.equal(february.longestStreak, 1);
  // February lists the project it worked in, with no session started there.
  assert.deepEqual(february.projects.map((entry) => [entry.name, entry.sessions, entry.activeDays]), [["resumed", 0, 1]]);
  assert.equal(february.projectsStarted, 0);
  const year = summarizeInsights([fact], { period: periodFor("year", "2026-01-01", today), scans });
  assert.equal(year.time.activeMs, 3 * 3_600_000);
  assert.equal(year.tokens.total, 1000);
  assert.equal(year.chart[1].activeMs, 2 * 3_600_000);
});

test("a scan read before hours were recorded credits the day the session started", () => {
  const fact = sessionFact({ id: "old", createdAtMs: new Date("2026-01-30T10:00:00").getTime(), cwd: "/w/a" }, "codex");
  const scans = new Map([["old", { asks: 1, commands: 5, edits: 0, freshInput: 10, cachedInput: 0, cacheWrites: 0, output: 0, activeMs: 60_000, slots: [] }]]);
  const january = summarizeInsights([fact], { period: periodFor("month", "2026-01-15", "2026-03-01"), scans });
  assert.equal(january.time.activeMs, 60_000);
  assert.equal(january.events.commands, 5);
  assert.equal(january.tokens.total, 10);
});

test("transcripts read only in part are counted, in the period they touch", () => {
  const fact = sessionFact({ id: "torn", createdAtMs: new Date("2026-01-30T10:00:00").getTime(), cwd: "/w/a" }, "codex");
  const scans = new Map([["torn", {
    asks: 0, commands: 0, edits: 0, freshInput: 0, cachedInput: 0, cacheWrites: 0, output: 0, activeMs: 0, partial: true,
    slots: [{ date: "2026-02-03", hour: 9, activeMs: 1000, events: 2, asks: 0, commands: 0, edits: 0 }],
  }]]);
  const february = summarizeInsights([fact], { period: periodFor("month", "2026-02-15", "2026-03-01"), scans });
  assert.equal(february.coverage.partial, 1);
  const march = summarizeInsights([fact], { period: periodFor("month", "2026-03-01", "2026-03-01"), scans });
  assert.equal(march.coverage.partial, 0);
});

test("the scan timer credits each gap to the hour it ended in", async () => {
  const { createTimer } = await import("../lib/insights-service.mjs");
  const timer = createTimer();
  const at = (text) => new Date(text).getTime();
  timer.onRecord({ events: [
    { atMs: at("2026-01-30T10:00:00"), kind: "ask" },
    { atMs: at("2026-01-30T10:10:00"), kind: "ran" },
    // Weeks later: the gap is idle, the work after it counts in February.
    { atMs: at("2026-02-03T09:00:00"), kind: "ask" },
    { atMs: at("2026-02-03T09:20:00"), kind: "edit" },
  ] });
  const { activeMs, eventCount, slots } = timer.timing;
  assert.equal(eventCount, 4);
  assert.equal(activeMs, 30 * 60_000);
  assert.deepEqual(slots.map((slot) => [slot.date, slot.hour, slot.activeMs / 60_000, slot.events, slot.asks, slot.commands, slot.edits]), [
    ["2026-01-30", 10, 10, 2, 1, 1, 0],
    ["2026-02-03", 9, 20, 2, 1, 0, 1],
  ]);
});

test("tokens land in the hour they were spent, not shared by events", async () => {
  const { createTimer } = await import("../lib/insights-service.mjs");
  const timer = createTimer("codex");
  const turn = (timestamp, total, last) => ({
    entry: { parsed: { timestamp, type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 0, total_tokens: total },
      last_token_usage: { input_tokens: last, cached_input_tokens: 0, output_tokens: 0, total_tokens: last },
    } } } },
    events: [],
  });
  // Many events in February, few tokens; the reverse in January.
  timer.onRecord({ entry: { parsed: { timestamp: "2026-01-30T10:00:00" } }, events: [{ atMs: new Date("2026-01-30T10:00:00").getTime(), kind: "ask" }] });
  timer.onRecord(turn("2026-01-30T10:05:00", 99, 99));
  timer.onRecord({ entry: { parsed: { timestamp: "2026-02-03T09:00:00" } }, events: Array.from({ length: 9 }, (_, index) => ({ atMs: new Date("2026-02-03T09:00:00").getTime() + index * 1000, kind: "ran" })) });
  timer.onRecord(turn("2026-02-03T09:05:00", 100, 1));
  const slots = timer.timing.slots;
  const january = slots.find((slot) => slot.date === "2026-01-30");
  const february = slots.find((slot) => slot.date === "2026-02-03");
  assert.equal(january.freshInput, 99);
  assert.equal(february.freshInput, 1);

  const fact = sessionFact({ id: "split", createdAtMs: new Date("2026-01-30T10:00:00").getTime(), cwd: "/w/a" }, "codex");
  const scans = new Map([["split", { asks: 1, commands: 9, edits: 0, freshInput: 100, cachedInput: 0, cacheWrites: 0, output: 0, activeMs: 0, slots }]]);
  const today = "2026-03-01";
  assert.equal(summarizeInsights([fact], { period: periodFor("month", "2026-01-15", today), scans }).tokens.total, 99);
  assert.equal(summarizeInsights([fact], { period: periodFor("month", "2026-02-15", today), scans }).tokens.total, 1);
});
