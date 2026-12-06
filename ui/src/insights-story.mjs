// What the recap says, card by card, built from the summary. Drawing lives in
// insights-cards.mjs; this file decides the content and the order, and drops
// any card whose data is missing so a short history gets a short story.
//
// The order is a story, not a ranking: how much time, where it went, when it
// happened, how steadily, with which agent, how deep it got, then the summary
// a person posts.
import { SCHEMES } from "./insights-cards.mjs";

export const BEAT_MS = 5200;

// Each recap opens in colours of its own: the year in midnight blue, each
// month in one of the others, so November never opens like October in a feed.
// Neighbouring months take opposite tones.
const MONTH_OPENINGS = ["ember", "sand", "violet", "mint", "oxblood", "bone", "forest", "paper"];
const isDark = (scheme) => [1, 3, 5].reduce((sum, at) => sum + parseInt(scheme.ground.slice(at, at + 2), 16), 0) < 384;
const DARK = SCHEMES.filter(isDark);
const LIGHT = SCHEMES.filter((scheme) => !isDark(scheme));

export function periodScheme(period) {
  if (period?.scale !== "month") return SCHEMES[0];
  const month = Number(period.from.slice(5, 7)) - 1;
  return SCHEMES.find((scheme) => scheme.id === MONTH_OPENINGS[month % MONTH_OPENINGS.length]);
}

// The colours down a story: it opens in the period's own, then dark and light
// alternate, each tone stepping through its schemes, so no two cards in a row
// match however long the story runs.
export function storySchemes(period, count) {
  const first = periodScheme(period);
  const [own, other] = isDark(first) ? [DARK, LIGHT] : [LIGHT, DARK];
  const start = own.indexOf(first);
  return Array.from({ length: count }, (_, index) => {
    const step = Math.floor(index / 2);
    return index % 2 ? other[(start + step) % other.length] : own[(start + step) % own.length];
  });
}

const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const plural = (count, word) => `${Number(count).toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`;
const hourName = (hour) => hour === 0 ? "midnight" : hour === 12 ? "noon" : hour < 12 ? `${hour}am` : `${hour - 12}pm`;
const shortDate = (date) => new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(new Date(`${date}T00:00:00`));
const longDate = (date) => new Intl.DateTimeFormat("en", { month: "long", day: "numeric" }).format(new Date(`${date}T00:00:00`));
const monthOf = (date) => new Intl.DateTimeFormat("en", { month: "short" }).format(new Date(`${date}T00:00:00`));

// What the recap is called: the period, then "Compiled". "2026 Compiled",
// "November Compiled", "Week of Nov 30 Compiled".
export function periodTitle(period) {
  if (period.scale === "week") return `Week of ${shortDate(period.from)}`;
  return period.storyLabel;
}
export const compiledName = (period) => `${periodTitle(period)} Compiled`;
const scaleWord = (period) => ({ year: "year", month: "month", week: "week", day: "day" })[period.scale] ?? "year";
// A period still running says so: December's "2026 Compiled" is the year so far.
const leadFor = (period) => `Your ${scaleWord(period)} with an agent${period.observedTo < period.to ? ", so far" : ""}`;

// The panel's way in: the cover, drawn large enough to read at tile size.
export function coverBeat(summary) {
  if (!summary?.sessions) return null;
  const spent = summary.time && summary.time.activeMs >= 3_600_000 ? duration(summary.time.activeMs) : null;
  return {
    id: "cover", kind: "cover", title: periodTitle(summary.period), name: "Compiled",
    lead: leadFor(summary.period),
    agents: summary.agents.filter((agent) => agent.sessions).sort((a, b) => b.sessions - a.sessions).map((agent) => ({ id: agent.id, name: agent.name })),
    stats: [
      spent ? { figure: `${spent.figure}${floor(summary)}`, label: spent.unit } : null,
      { figure: summary.sessions.toLocaleString("en-US"), label: summary.sessions === 1 ? "session" : "sessions" },
    ].filter(Boolean),
    scheme: periodScheme(summary.period),
  };
}

export function compactNumber(value) {
  const number = Number(value) || 0;
  for (const [limit, suffix] of [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]]) {
    if (number >= limit) {
      const scaled = number / limit;
      return `${scaled >= 100 ? Math.round(scaled) : scaled.toFixed(1).replace(/\.0$/u, "")}${suffix}`;
    }
  }
  return Math.round(number).toLocaleString("en-US");
}

export function duration(ms) {
  const hours = ms / 3_600_000;
  if (hours < 1) {
    const minutes = Math.max(1, Math.round(ms / 60000));
    return { figure: String(minutes), unit: minutes === 1 ? "minute" : "minutes" };
  }
  if (hours < 10) return { figure: hours.toFixed(1).replace(/\.0$/u, ""), unit: hours === 1 ? "hour" : "hours" };
  return { figure: Math.round(hours).toLocaleString("en-US"), unit: "hours" };
}

// Sessions whose transcript is gone cannot be timed or counted, so a figure
// read from transcripts is a floor until every session has been read.
// "+" marks a figure as a floor: some sessions or subagents are not read yet,
// or were read only in part.
const floor = (summary) => {
  const { scanned, sessions, partial, subagents, unreadable } = summary.coverage;
  return scanned < sessions || partial > 0 || unreadable > 0 || (subagents && subagents.read < subagents.found) ? "+" : "";
};

// The longest run of hours, wrapping past midnight, in which almost nothing
// started. Only worth saying when it is long enough to be a habit.
function quietHours(hours, sessions) {
  const quiet = hours.map((hour) => hour.sessions <= sessions * 0.01);
  if (quiet.every(Boolean)) return null;
  let best = { from: 0, length: 0 };
  for (let start = 0; start < 24; start += 1) {
    if (!quiet[start] || quiet[(start + 23) % 24]) continue;
    let length = 0;
    while (length < 24 && quiet[(start + length) % 24]) length += 1;
    if (length > best.length) best = { from: start, length };
  }
  return best.length >= 4 ? best : null;
}

function calendar(summary) {
  const days = summary.daily.filter((day) => day.date <= summary.period.observedTo);
  const first = days.findIndex((day) => day.total);
  if (first < 0) return null;
  const visible = days.slice(first);
  let best = { from: -1, to: -1, length: 0 };
  let start = 0;
  visible.forEach((day, index) => {
    if (!day.total) { start = index + 1; return; }
    if (index - start + 1 > best.length) best = { from: start, to: index, length: index - start + 1 };
  });
  const peak = visible.reduce((top, day) => day.total > top.total ? day : top, visible[0]);
  // Weeks start on Monday; the first week is padded so days line up in rows.
  const lead = (new Date(`${visible[0].date}T00:00:00`).getDay() + 6) % 7;
  const cells = [...Array(lead).fill(null), ...visible.map((day, index) => ({
    total: day.total, inRun: index >= best.from && index <= best.to, busiest: day === peak && day.total > 0, date: day.date,
  }))];
  const weeks = [];
  for (let index = 0; index < cells.length; index += 7) {
    const week = cells.slice(index, index + 7);
    while (week.length < 7) week.push(null);
    const firstDay = week.find(Boolean);
    weeks.push({ month: firstDay ? monthOf(firstDay.date) : "", days: week });
  }
  const column = (offset) => Math.floor((offset + lead) / 7);
  return { weeks, run: best.length ? { from: column(best.from), to: column(best.to) } : null, peak };
}

export function storyBeats(summary) {
  if (!summary?.sessions) return [];
  const beats = [];
  const plus = floor(summary);
  const agents = summary.agents.filter((agent) => agent.sessions).sort((a, b) => b.sessions - a.sessions);

  beats.push({
    id: "opener", kind: "opener", title: periodTitle(summary.period), name: "Compiled",
    lead: leadFor(summary.period),
    agents: agents.map((agent) => ({ id: agent.id, name: agent.name })),
    stats: [
      { figure: summary.sessions.toLocaleString("en-US"), label: summary.sessions === 1 ? "session" : "sessions" },
      { figure: summary.activeDays.toLocaleString("en-US"), label: summary.activeDays === 1 ? "day at it" : "days at it" },
      { figure: summary.projectsStarted.toLocaleString("en-US"), label: summary.projectsStarted === 1 ? "project" : "projects" },
    ],
    line: `${plural(summary.sessions, "session")} across ${plural(summary.activeDays, "day")} and ${plural(summary.projectsStarted, "project")}.`,
  });

  if (summary.time && summary.time.activeMs >= 3_600_000) {
    const spent = duration(summary.time.activeMs);
    const workdays = Math.round(summary.time.activeMs / 3_600_000 / 8);
    const rows = summary.chart.filter((row) => row.date <= summary.period.observedTo);
    const firstActive = rows.findIndex((row) => row.activeMs > 0);
    const shown = rows.slice(Math.max(0, firstActive));
    const parts = [];
    if (workdays >= 2) parts.push(`About ${plural(workdays, "eight-hour day")}`);
    if (plus) parts.push(parts.length ? "and that's only the sessions still on this machine." : "Counting only the sessions still on this machine.");
    beats.push({
      id: "hours", kind: "hours", figure: `${spent.figure}${plus}`, label: `${spent.unit} of agent work`,
      detail: parts.length === 1 && !plus ? `${parts[0]}.` : parts.join(", "),
      months: shown.map((row) => ({
        label: summary.period.scale === "year" || shown.length <= 12 ? row.label : "",
        hours: row.activeMs / 3_600_000,
      })),
    });
  }

  if (summary.projects.length) {
    // "1 in every N" only when the top project is a real share of the year.
    const ratio = summary.sessions / Math.max(1, summary.projects[0].sessions);
    beats.push({
      id: "projects", kind: "projects",
      oneIn: ratio >= 1.5 && ratio <= 20 ? Math.round(ratio) : null,
      top: summary.projects.slice(0, 5).map((project) => ({ name: project.name, sessions: project.sessions, activeDays: project.activeDays })),
      footnote: summary.projectsOnce
        ? `${plural(summary.projectsStarted, "project")} in all. ${summary.projectsOnce} ${summary.projectsOnce === 1 ? "was" : "were"} opened on just one day.`
        : `${plural(summary.projectsStarted, "project")} in all, every one opened on more than one day.`,
    });
  }

  if (summary.sessions >= 10) {
    // The single busiest cell, so the headline and the outlined square agree.
    let peak = { day: 0, hour: 0, count: -1 };
    summary.rhythm.forEach((row, day) => row.forEach((count, hour) => {
      if (count > peak.count) peak = { day, hour, count };
    }));
    beats.push({
      id: "rhythm", kind: "rhythm", rhythm: summary.rhythm, peak,
      peakDayName: DAY_NAMES[peak.day],
      headline: `${DAY_NAMES[peak.day]}s, around ${hourName(peak.hour)}.`,
      quiet: quietHours(summary.hours, summary.sessions),
    });
  }

  if (summary.sessions >= 10 && summary.weekendShare >= 0.15) {
    beats.push({
      id: "weekend", kind: "weekend", figure: `${Math.round(summary.weekendShare * 100)}%`,
      weekdays: summary.weekdays,
      detail: `${plural(summary.weekendSessions, "session")} across ${plural(summary.weekendDays, "weekend day")}.`,
    });
  }

  const days = calendar(summary);
  if (days && summary.longestStreak >= 3) {
    beats.push({
      id: "streak", kind: "streak", figure: String(summary.longestStreak),
      weeks: days.weeks, run: days.run,
      facts: [
        { label: "Longest break", figure: plural(summary.longestGap, "day") },
        { label: "Busiest day", figure: shortDate(days.peak.date), detail: plural(days.peak.total, "session") },
      ],
    });
  }

  if (agents.length) {
    beats.push({
      id: "agents", kind: "agents", periodLabel: summary.period.storyLabel,
      agents: agents.map((agent) => ({ id: agent.id, name: agent.name, sessions: agent.sessions, percent: agent.percent, figure: agent.sessions.toLocaleString("en-US") })),
    });
  }

  if (summary.tokens) {
    const tokens = summary.tokens;
    beats.push({
      id: "tokens", kind: "tokens", figure: `${compactNumber(tokens.total)}${plus}`,
      cacheShare: Math.round(tokens.cachedInput / Math.max(1, tokens.total) * 100),
      parts: [
        { value: tokens.cachedInput, figure: compactNumber(tokens.cachedInput), label: "read from cache" },
        { value: tokens.freshInput, figure: compactNumber(tokens.freshInput), label: "fresh input" },
        { value: tokens.cacheWrites, figure: compactNumber(tokens.cacheWrites), label: "written to cache" },
        { value: tokens.output, figure: compactNumber(tokens.output), label: "generated" },
      ],
    });
  }

  if (summary.time && summary.time.longestMs >= 30 * 60 * 1000) {
    const longestRun = duration(summary.time.longestMs);
    const typical = duration(summary.time.medianMs);
    beats.push({
      id: "longest", kind: "longest", figure: longestRun.figure, unit: longestRun.unit,
      detail: summary.time.longestDate
        ? `It started on ${longDate(summary.time.longestDate)}${summary.time.longestProject ? `, in ${summary.time.longestProject}` : ""}.`
        : null,
      typical: `${typical.figure} ${typical.unit}`,
      typicalShare: summary.time.medianMs / Math.max(1, summary.time.longestMs),
    });
  }

  const spent = summary.time ? duration(summary.time.activeMs) : null;
  beats.push({
    id: "summary", kind: "summary", heading: `My ${compiledName(summary.period)}`,
    headline: [
      spent ? { figure: `${spent.figure}${plus}`, label: `${spent.unit} of agent work` } : { figure: String(summary.activeDays), label: "days at it" },
      { figure: summary.sessions.toLocaleString("en-US"), label: summary.sessions === 1 ? "session" : "sessions" },
    ],
    projects: summary.projects.slice(0, 5).map((project) => ({ name: project.name })),
    agents: agents.map((agent) => ({ id: agent.id, name: agent.name, sessions: agent.sessions })),
    facts: [
      { figure: plural(summary.longestStreak, "day"), label: "longest run" },
      { figure: `${summary.peakWeekday.fullName}s`, label: "busiest day" },
      summary.tokens
        ? { figure: `${compactNumber(summary.tokens.total)}${plus}`, label: "tokens" }
        : { figure: String(summary.projectsStarted), label: "projects" },
    ],
  });

  // Colours are dealt after cards are dropped, so the alternation holds.
  const schemes = storySchemes(summary.period, beats.length);
  return beats.map((beat, index) => ({ ...beat, scheme: schemes[index] }));
}

export function storyDescription(beat) {
  switch (beat?.kind) {
    case "opener": return `${beat.title} ${beat.name}. ${beat.line}`;
    case "hours": return `${beat.figure} ${beat.label}. ${beat.detail}`;
    case "projects": return `Your top projects: ${beat.top.map((row) => `${row.name}, ${plural(row.sessions, "session")}`).join("; ")}. ${beat.footnote}`;
    case "rhythm": return `When you work: ${beat.headline}`;
    case "weekend": return `${beat.figure} of your sessions landed on a weekend. ${beat.detail}`;
    case "streak": return `${beat.figure} days in a row. ${beat.facts.map((fact) => `${fact.label}: ${fact.figure}`).join(". ")}.`;
    case "agents": return beat.agents.map((agent) => `${agent.name}: ${plural(agent.sessions, "session")}`).join(". ");
    case "tokens": return `${beat.figure} tokens. ${beat.cacheShare}% read from cache.`;
    case "longest": return `Longest single session: ${beat.figure} ${beat.unit}. ${beat.detail ?? ""}`;
    case "summary": return `${beat.heading}. ${beat.headline.map((stat) => `${stat.figure} ${stat.label}`).join(", ")}.`;
    default: return "";
  }
}
