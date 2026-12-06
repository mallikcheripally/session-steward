// Aggregates real sessions from every provider into the Insights summary and
// the claims the share cards are built from. Pure: callers supply the records.

export const INSIGHT_SCALES = Object.freeze(["day", "week", "month", "year"]);
const AGENTS = Object.freeze([
  { id: "codex", name: "Codex" },
  { id: "claude-code", name: "Claude Code" },
]);
const WEEKDAYS = Object.freeze(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
const WEEKDAY_NAMES = Object.freeze({
  Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday", Thu: "Thursday",
  Fri: "Friday", Sat: "Saturday", Sun: "Sunday",
});

const pad = (value) => String(value).padStart(2, "0");
// Local time throughout: "when you work" is only meaningful in the user's own day.
export function localDate(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
const dateValue = (iso) => new Date(`${iso}T00:00:00`);
export function addDays(iso, count) {
  const date = dateValue(iso);
  date.setDate(date.getDate() + count);
  return localDate(date.getTime());
}
const dayIndex = (iso) => (dateValue(iso).getDay() + 6) % 7;
const format = (iso, options) =>
  new Intl.DateTimeFormat("en", { month: "short", day: "numeric", ...options }).format(dateValue(iso));
export const insightDate = format;
export const compactCount = (value) =>
  new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value);

export function projectName(cwd) {
  if (!cwd) return "Unknown";
  const parts = String(cwd).split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

export function periodFor(scale, anchor, today) {
  const date = dateValue(anchor);
  let from = anchor;
  let to = anchor;
  if (scale === "week") {
    from = addDays(anchor, -dayIndex(anchor));
    to = addDays(from, 6);
  }
  if (scale === "month") {
    from = `${anchor.slice(0, 7)}-01`;
    to = localDate(new Date(date.getFullYear(), date.getMonth() + 1, 0).getTime());
  }
  if (scale === "year") {
    from = `${anchor.slice(0, 4)}-01-01`;
    to = `${anchor.slice(0, 4)}-12-31`;
  }
  const label = scale === "year" ? anchor.slice(0, 4)
    : scale === "month" ? format(from, { month: "long", day: undefined, year: "numeric" })
    : scale === "week" ? `${format(from)} – ${format(to, { year: "numeric" })}`
    : format(from, { weekday: "short", year: "numeric" });
  const storyLabel = scale === "year" ? anchor.slice(0, 4)
    : scale === "month" ? format(from, { month: "long", day: undefined })
    : scale === "week" ? "week" : format(from);
  return { id: `${scale}-${from}`, scale, from, to, label, storyLabel, observedTo: to > today ? today : to };
}

export function shiftAnchor(scale, anchor, direction) {
  const date = dateValue(anchor);
  if (scale === "year") return `${Number(anchor.slice(0, 4)) + direction}${anchor.slice(4)}`;
  if (scale === "month") {
    const moved = new Date(date.getFullYear(), date.getMonth() + direction, 1);
    const last = new Date(moved.getFullYear(), moved.getMonth() + 1, 0).getDate();
    moved.setDate(Math.min(date.getDate(), last));
    return localDate(moved.getTime());
  }
  return addDays(anchor, (scale === "week" ? 7 : 1) * direction);
}

// One record per session, built from the provider index alone. Deliberately
// carries no duration: created→updated measures how long the transcript file
// stayed open, which for half of all sessions is minutes and for some is months.
//
// A subagent is a fact too, with the session that started it as `parentId`.
// Its tokens, commands and edits are work done for that session and count in
// full; it is not a session of its own, its prompts were written by the agent
// rather than the person, and its time ran alongside its parent's, so it adds
// no sessions, asks or time.
export function sessionFact(record, providerId, { parentId = null } = {}) {
  const startedMs = Number(record.createdAtMs) || 0;
  if (!startedMs) return null;
  return {
    id: record.id,
    providerId,
    parentId,
    cwd: record.cwd || "",
    startedMs,
    date: localDate(startedMs),
    hour: new Date(startedMs).getHours(),
    bytes: Number(record.transcriptBytes) || 0,
    path: record.rolloutPath || "",
  };
}

// Sessions the index no longer lists, from the local ledger, joined to the
// live ones. A live record always wins: it is the newer word on that session.
export function withLedger(facts, ledger) {
  const live = new Set(facts.map((fact) => `${fact.providerId}\u0000${fact.id}`));
  const kept = [];
  for (const row of ledger) {
    if (live.has(`${row.providerId}\u0000${row.id}`)) continue;
    const fact = sessionFact({ id: row.id, createdAtMs: row.startedMs, cwd: row.cwd, transcriptBytes: row.bytes }, row.providerId, { parentId: row.parentId ?? null });
    if (fact) kept.push(fact);
  }
  return kept.length ? [...facts, ...kept] : facts;
}

// Compiled is a recap of a period that is over, or all but over: the year
// through December and January, the month just gone for the rest of it. A
// day or a week is too short to say anything a recap should, so neither has
// one. Each candidate is tried in turn and the first with enough in it wins;
// a quiet stretch falls back up to three months rather than showing a thin one.
export const COMPILED_MINIMUM = Object.freeze({
  month: Object.freeze({ sessions: 10, days: 3 }),
  year: Object.freeze({ sessions: 20, days: 7 }),
});

export function compiledCandidates(today) {
  const month = Number(today.slice(5, 7));
  const year = Number(today.slice(0, 4));
  const first = `${today.slice(0, 7)}-01`;
  const months = [1, 2, 3].map((back) => ({ scale: "month", anchor: shiftAnchor("month", first, -back) }));
  if (month === 12) return [{ scale: "year", anchor: `${year}-01-01` }, ...months];
  if (month === 1) return [{ scale: "year", anchor: `${year - 1}-01-01` }, ...months];
  return months;
}

export function worthCompiling(summary) {
  const minimum = COMPILED_MINIMUM[summary?.period?.scale];
  return Boolean(minimum && summary.sessions >= minimum.sessions && summary.activeDays >= minimum.days);
}

const TOKEN_KINDS = Object.freeze(["freshInput", "cachedInput", "cacheWrites", "output"]);

// Where a session's work fell, hour by hour. Time, asks, commands, edits and
// tokens are each recorded per hour as the transcript is read. The session's
// token totals are what the provider reports, and each hour takes the share of
// them it was seen to add, so the hours always add up to the session. A scan
// that saw no tokens by the hour falls back to sharing them by events. A
// session read before hours were recorded, or deleted since, has no hours: its
// work is credited to the hour it started. Counts the timeline missed, events
// with no timestamp, go to the busiest hour.
export function workOf(fact, scan) {
  if (!scan) return [];
  const slots = scan.slots?.length
    ? scan.slots
    : [{ date: fact.date, hour: fact.hour, activeMs: scan.activeMs ?? 0, events: 1, asks: scan.asks, commands: scan.commands, edits: scan.edits }];
  const events = slots.reduce((sum, slot) => sum + slot.events, 0);
  const seen = Object.fromEntries(TOKEN_KINDS.map((kind) => [kind, slots.reduce((sum, slot) => sum + (slot[kind] ?? 0), 0)]));
  const busiest = slots.reduce((best, slot, index) => slot.events > slots[best].events ? index : best, 0);
  const left = { asks: scan.asks, commands: scan.commands, edits: scan.edits };
  for (const slot of slots) for (const key of Object.keys(left)) left[key] -= slot[key];
  return slots.map((slot, index) => {
    const byEvents = events ? slot.events / events : 1 / slots.length;
    const work = { fact, scan, date: slot.date, hour: slot.hour, events: slot.events, activeMs: slot.activeMs, asks: slot.asks, commands: slot.commands, edits: slot.edits };
    if (index === busiest) for (const key of Object.keys(left)) work[key] += Math.max(0, left[key]);
    for (const kind of TOKEN_KINDS) {
      const share = seen[kind] > 0 ? (slot[kind] ?? 0) / seen[kind] : byEvents;
      work[kind] = (scan[kind] ?? 0) * share;
    }
    work.tokens = TOKEN_KINDS.reduce((sum, kind) => sum + work[kind], 0);
    if (fact.parentId) { work.activeMs = 0; work.asks = 0; }
    return work;
  });
}

export function summarizeInsights(facts, { period, provider = "all", project = "all", scans = new Map(), unreadable = [] } = {}) {
  const scoped = facts.filter((fact) =>
    (provider === "all" || fact.providerId === provider)
    && (project === "all" || fact.cwd === project));
  // Sessions are counted on the day they started; the work in them on the day
  // it was done. A session begun in January and resumed in February is one of
  // January's sessions, and February keeps the time and tokens it spent then.
  const rows = scoped.filter((fact) => !fact.parentId && fact.date >= period.from && fact.date <= period.observedTo);
  const work = [];
  for (const fact of scoped) {
    for (const part of workOf(fact, scans.get(fact.id))) {
      if (part.date >= period.from && part.date <= period.observedTo) work.push(part);
    }
  }

  // A day is active when a session started on it or work was done in one,
  // so a session resumed in February makes its February days active too.
  const startDates = new Set(rows.map((row) => row.date));
  const dates = new Set(startDates);
  for (const part of work) if (part.events > 0 || part.activeMs > 0) dates.add(part.date);
  const byProject = new Map();
  const projectEntry = (cwd) => {
    if (!byProject.has(cwd)) byProject.set(cwd, { id: cwd, name: projectName(cwd), sessions: 0, days: new Set(), bytes: 0, tokens: 0, commands: 0, activeMs: 0, firstMs: Infinity, lastMs: 0 });
    return byProject.get(cwd);
  };
  for (const row of rows) {
    const current = projectEntry(row.cwd);
    current.sessions += 1;
    current.days.add(row.date);
    current.bytes += row.bytes;
    current.firstMs = Math.min(current.firstMs, row.startedMs);
    current.lastMs = Math.max(current.lastMs, row.startedMs);
  }
  for (const part of work) {
    const current = projectEntry(part.fact.cwd);
    current.tokens += part.tokens;
    current.commands += part.commands;
    current.activeMs += part.activeMs;
    if (part.activeMs > 0 || part.events) current.days.add(part.date);
  }
  // A project only resumed in this period is listed with its work and no
  // sessions; the counts of projects started are of those with sessions.
  const projects = [...byProject.values()]
    // The days themselves travel with the count, so a group of projects can say
    // how many distinct days it was active on rather than adding overlaps.
    .map((entry) => ({ ...entry, tokens: Math.round(entry.tokens), activeDays: entry.days.size, dates: [...entry.days].sort(), returned: entry.days.size >= 2, days: undefined }))
    .sort((a, b) => b.sessions - a.sessions || b.activeDays - a.activeDays || a.name.localeCompare(b.name));
  const started = projects.filter((entry) => entry.sessions > 0);

  const agents = AGENTS.map((agent) => ({ ...agent, sessions: rows.filter((row) => row.providerId === agent.id).length }));
  // Largest-remainder so the shares always read as 100.
  const order = agents
    .map((agent, index) => ({ index, exact: agent.sessions / Math.max(1, rows.length) * 100 }))
    .sort((a, b) => (b.exact % 1) - (a.exact % 1));
  for (const item of order) agents[item.index].percent = Math.floor(item.exact);
  let remainder = rows.length ? 100 - agents.reduce((total, agent) => total + agent.percent, 0) : 0;
  for (let index = 0; index < remainder; index += 1) agents[order[index].index].percent += 1;

  const bucket = (subset, parts, date, label) => {
    let tokens = 0;
    let commands = 0;
    let activeMs = 0;
    for (const part of parts) {
      tokens += part.tokens;
      commands += part.commands;
      activeMs += part.activeMs;
    }
    return {
      date, label, total: subset.length, tokens: Math.round(tokens), commands, activeMs,
      bytes: subset.reduce((sum, row) => sum + row.bytes, 0),
      codex: subset.filter((row) => row.providerId === "codex").length,
      claude: subset.filter((row) => row.providerId === "claude-code").length,
    };
  };
  const daily = [];
  for (let date = period.from; date <= period.to; date = addDays(date, 1)) {
    daily.push(bucket(rows.filter((row) => row.date === date), work.filter((part) => part.date === date), date,
      format(date, period.scale === "week" ? { weekday: "short", month: undefined, day: undefined } : { month: undefined })));
  }
  const chart = period.scale === "year"
    ? Array.from({ length: 12 }, (_, month) => {
      const date = `${period.from.slice(0, 4)}-${pad(month + 1)}-01`;
      return bucket(rows.filter((row) => row.date.slice(0, 7) === date.slice(0, 7)), work.filter((part) => part.date.slice(0, 7) === date.slice(0, 7)), date, format(date, { day: undefined }));
    })
    : period.scale === "day"
      ? Array.from({ length: 24 }, (_, hour) => bucket(rows.filter((row) => row.hour === hour), work.filter((part) => part.hour === hour), period.from,
        hour === 0 ? "12a" : hour < 12 ? `${hour}a` : hour === 12 ? "12p" : `${hour - 12}p`))
      : daily;

  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, sessions: rows.filter((row) => row.hour === hour).length }));
  const weekdays = WEEKDAYS.map((name, index) => ({ name, fullName: WEEKDAY_NAMES[name], sessions: rows.filter((row) => dayIndex(row.date) === index).length }));
  const rhythm = WEEKDAYS.map((_, day) => Array.from({ length: 24 }, (_, hour) =>
    rows.filter((row) => dayIndex(row.date) === day && row.hour === hour).length));

  let longestStreak = 0;
  let streak = 0;
  for (const day of daily) {
    if (day.date > period.observedTo) break;
    streak = dates.has(day.date) ? streak + 1 : 0;
    longestStreak = Math.max(streak, longestStreak);
  }
  const active = [...dates].sort();
  let longestGap = 0;
  for (let index = 1; index < active.length; index += 1) {
    longestGap = Math.max(longestGap, Math.round((dateValue(active[index]) - dateValue(active[index - 1])) / 86400000) - 1);
  }

  const weekendRows = rows.filter((row) => dayIndex(row.date) >= 5);
  const nightRows = rows.filter((row) => row.hour >= 21 || row.hour < 5);
  const events = { asks: 0, commands: 0, edits: 0, sessions: 0 };
  const tokens = { freshInput: 0, cachedInput: 0, cacheWrites: 0, output: 0 };
  // Time, tokens and events are what was done in the period, from whichever
  // session it was done in. The longest single session and the median are
  // about sessions, so they are taken whole from the sessions started in it.
  const time = { activeMs: 0, sessions: 0, longestMs: 0, longestDate: null, longestProject: null };
  const working = new Set();
  const read = new Set();
  const partial = new Set();
  for (const part of work) {
    time.activeMs += part.activeMs;
    if (part.activeMs > 0) working.add(part.fact);
    if (!part.fact.parentId) read.add(part.fact);
    if (part.scan.partial) partial.add(part.fact);
    events.asks += part.asks; events.commands += part.commands; events.edits += part.edits;
    for (const kind of TOKEN_KINDS) tokens[kind] += part[kind];
  }
  for (const kind of TOKEN_KINDS) tokens[kind] = Math.round(tokens[kind]);
  time.sessions = working.size;
  events.sessions = read.size;
  const durations = [];
  let scanned = 0;
  for (const row of rows) {
    const scan = scans.get(row.id);
    if (!scan) continue;
    scanned += 1;
    if (scan.partial) partial.add(row);
    const activeMs = scan.activeMs ?? 0;
    if (activeMs > 0) {
      durations.push(activeMs);
      if (activeMs > time.longestMs) {
        time.longestMs = activeMs;
        time.longestDate = row.date;
        time.longestProject = projectName(row.cwd);
      }
    }
  }
  // Subagents started in the period, and how many of their transcripts could
  // be read. One deleted from disk takes its tokens, commands and edits with
  // it, so the figures are a floor until every one is read.
  const subagents = { found: 0, read: 0 };
  for (const fact of scoped) {
    if (!fact.parentId || fact.date < period.from || fact.date > period.observedTo) continue;
    subagents.found += 1;
    if (scans.has(fact.id)) subagents.read += 1;
  }
  // Subagent transcripts that exist but could not be opened, under sessions
  // in scope that started in the period.
  const unreadableSubagents = unreadable
    .filter((entry) => (provider === "all" || entry.providerId === provider)
      && (project === "all" || entry.cwd === project)
      && entry.date >= period.from && entry.date <= period.observedTo)
    .reduce((sum, entry) => sum + entry.count, 0);
  const tokenTotal = Object.values(tokens).reduce((a, b) => a + b, 0);
  durations.sort((a, b) => a - b);
  // The median, not the mean: a handful of sessions that ran for days drag the
  // mean to hours when the typical session is minutes.
  const medianMs = durations.length
    ? (durations.length % 2 ? durations[(durations.length - 1) / 2] : (durations[durations.length / 2 - 1] + durations[durations.length / 2]) / 2)
    : 0;

  return {
    period, scale: period.scale, provider, project,
    sessions: rows.length, activeDays: dates.size,
    bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    projects, agents, daily, chart, hours, weekdays, rhythm,
    peakHour: [...hours].sort((a, b) => b.sessions - a.sessions)[0] ?? { hour: 0, sessions: 0 },
    peakWeekday: [...weekdays].sort((a, b) => b.sessions - a.sessions)[0] ?? { name: "Mon", fullName: "Monday", sessions: 0 },
    peakDay: [...daily].sort((a, b) => b.total - a.total)[0] ?? null,
    longestStreak, longestGap,
    projectsStarted: started.length,
    projectsOnce: started.filter((entry) => !entry.returned).length,
    projectsReturned: started.filter((entry) => entry.returned).length,
    weekendSessions: weekendRows.length,
    weekendShare: rows.length ? weekendRows.length / rows.length : 0,
    weekendDays: new Set(weekendRows.map((row) => row.date)).size,
    nightShare: rows.length ? nightRows.length / rows.length : 0,
    averageSessions: rows.length / Math.max(1, startDates.size),
    events: events.sessions ? events : null,
    time: time.activeMs ? {
      ...time,
      hours: time.activeMs / 3_600_000,
      medianMs,
    } : null,
    tokens: tokenTotal ? { ...tokens, total: tokenTotal } : null,
    // Partial counts every transcript, a subagent's included, that could not
    // all be read and whose session started in the period or did work in it.
    coverage: { sessions: rows.length, scanned, partial: partial.size, subagents, unreadable: unreadableSubagents },
  };
}
