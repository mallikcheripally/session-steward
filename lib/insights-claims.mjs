// Builds the candidate claims a recap can make, scores each one by how far it
// sits from an unremarkable baseline, and returns the strongest few. Nothing
// here is chosen in advance: a person whose weekends are ordinary never sees a
// weekend card, and the layout follows the claim rather than the other way up.
//
// Every claim has to read cold, to someone who has never seen the app. A figure
// that needs the panel open to make sense does not belong on a card, so there
// are no bare ratios here and no percentages without the thing they are a
// percentage of.

const clamp = (value) => Math.max(0, Math.min(1, value));
const percent = (value) => Math.round(value * 100);
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const hourLabel = (hour) => `${hour % 12 || 12}${hour < 12 ? "am" : "pm"}`;

// "1 in every 7" lands where "14%" does not: a share of a countable thing is
// easier to picture as a count.
function oneIn(share) {
  if (share <= 0) return null;
  const every = Math.round(1 / share);
  return every >= 2 && every <= 12 ? `1 in every ${every}` : null;
}

export function durationLabel(ms) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return { figure: String(Math.max(1, minutes)), unit: minutes === 1 ? "minute" : "minutes" };
  const hours = ms / 3_600_000;
  if (hours < 10) return { figure: hours.toFixed(1).replace(/\.0$/u, ""), unit: "hours" };
  return { figure: Math.round(hours).toLocaleString(), unit: "hours" };
}

// Each family contributes at most one claim, so a recap never says the same
// thing twice in different units.
const FAMILIES = ["projects", "calendar", "persistence", "clock", "agents", "time", "behaviour"];

function candidates(summary) {
  const list = [];
  const { sessions } = summary;
  const add = (claim) => { if (claim && claim.score > 0.12) list.push(claim); };

  if (summary.projectsStarted >= 4 && summary.projectsOnce >= 2) {
    const share = summary.projectsOnce / summary.projectsStarted;
    add({
      id: "projects-once", family: "projects", shape: "pair", score: clamp(share * 1.15),
      figure: String(summary.projectsStarted), figureLabel: "projects opened",
      secondary: String(summary.projectsReturned), secondaryLabel: "opened on more than one day",
      headline: `You opened ${plural(summary.projectsStarted, "project")}.`,
      detail: `${summary.projectsReturned} of them got a second day. ${summary.projectsOnce} never did.`,
    });
  }
  if (summary.projects.length >= 2) {
    const top = summary.projects[0];
    const share = top.sessions / Math.max(1, sessions);
    const ratio = oneIn(share);
    add({
      // The project's own name is the figure. A name is the one thing on a
      // recap that is unmistakably this person's and nobody else's.
      id: "projects-top", family: "projects", shape: "name", score: clamp((share - 0.2) * 2.4),
      figure: top.name, figureLabel: "took more of your year than anything else",
      headline: `${top.name} took more of your year than anything else.`,
      detail: ratio
        ? `${plural(top.sessions, "session")} across ${plural(top.activeDays, "day")} — ${ratio} you started.`
        : `${plural(top.sessions, "session")} across ${plural(top.activeDays, "day")}.`,
      project: top.name,
    });
  }
  if (sessions >= 20) {
    const share = summary.weekendShare;
    add({
      id: "calendar-weekend", family: "calendar", shape: "percent", score: clamp((share - 0.286) * 2.6),
      figure: `${percent(share)}%`, figureLabel: "of your sessions were on a Saturday or Sunday",
      headline: share >= 0.45 ? "You work weekends." : "Your weekends are not off.",
      detail: `${plural(summary.weekendSessions, "session")} over ${plural(summary.weekendDays, "weekend day")}.`,
    });
    const peak = summary.peakWeekday;
    const share2 = peak.sessions / Math.max(1, sessions);
    add({
      id: "calendar-weekday", family: "calendar", shape: "count", score: clamp((share2 - 0.143) * 3.4),
      figure: peak.fullName, figureLabel: "is your busiest day of the week",
      headline: `${peak.fullName} is your busiest day of the week.`,
      detail: `${plural(peak.sessions, "session")} started on a ${peak.fullName} — more than any other day.`,
    });
  }
  if (summary.longestStreak >= 5) {
    add({
      id: "persistence-streak", family: "persistence", shape: "count", score: clamp(Math.log10(summary.longestStreak) / Math.log10(90)),
      figure: String(summary.longestStreak), figureLabel: "days in a row without missing one",
      headline: `${summary.longestStreak} days in a row without missing one.`,
      detail: summary.longestGap >= 2
        ? `Your longest break all year was ${plural(summary.longestGap, "day")}.`
        : `You showed up on ${plural(summary.activeDays, "day")}.`,
    });
  }
  if (sessions >= 20) {
    add({
      id: "clock-night", family: "clock", shape: "clock", score: clamp((summary.nightShare - 0.12) * 3),
      figure: `${percent(summary.nightShare)}%`, figureLabel: "of your sessions started after 9pm",
      headline: "You do your work at night.",
      detail: `${plural(Math.round(summary.nightShare * sessions), "session")} began between 9pm and 5am.`,
    });
    const peak = summary.peakHour;
    const odd = peak.hour >= 22 || peak.hour < 7;
    add({
      id: "clock-peak", family: "clock", shape: "clock", score: clamp(odd ? 0.7 : (peak.sessions / Math.max(1, sessions) - 0.07) * 4),
      figure: hourLabel(peak.hour), figureLabel: "is the hour you start most often",
      headline: `${summary.peakWeekday.fullName} at ${hourLabel(peak.hour)} is your peak.`,
      detail: `${plural(peak.sessions, "session")} began in that hour, more than any other.`,
    });
  }
  const working = summary.agents.filter((agent) => agent.sessions);
  if (working.length === 2) {
    const lead = working[0].sessions >= working[1].sessions ? working[0] : working[1];
    const other = lead === working[0] ? working[1] : working[0];
    add({
      // Reaching for two agents in earnest is the surprising case. Living
      // almost entirely in one only says which tool was installed.
      id: "agents-split", family: "agents", shape: "split",
      score: clamp(0.22 + (1 - Math.abs(lead.percent - 50) / 50) * 0.38),
      figure: lead.sessions.toLocaleString(), figureLabel: `sessions with ${lead.name}`,
      secondary: other.sessions.toLocaleString(), secondaryLabel: `with ${other.name}`,
      headline: `${plural(lead.sessions, "session")} with ${lead.name}, ${other.sessions} with ${other.name}.`,
      detail: null,
      agents: [lead, other],
    });
  }
  if (summary.time && summary.time.hours >= 1) {
    const { figure, unit } = durationLabel(summary.time.activeMs);
    const typical = durationLabel(summary.time.medianMs);
    add({
      // Hours are the one unit anybody can picture. Scored by how much of a
      // working year this adds up to, so a quiet period never overclaims.
      id: "time-total", family: "time", shape: "duration",
      score: clamp(0.3 + Math.log10(Math.max(1, summary.time.hours)) / Math.log10(500) * 0.6),
      figure, figureLabel: `${unit} with an agent working`,
      headline: `${figure} ${unit} with an agent working.`,
      detail: `Across ${plural(summary.time.sessions, "session")} — a typical one ran ${typical.figure} ${typical.unit}.`,
    });
    if (summary.time.longestMs >= 90 * 60 * 1000) {
      const longest = durationLabel(summary.time.longestMs);
      add({
        id: "time-longest", family: "time", shape: "duration",
        score: clamp(0.25 + Math.log10(summary.time.longestMs / 3_600_000) / Math.log10(24) * 0.45),
        figure: longest.figure, figureLabel: `${longest.unit} in a single session`,
        headline: `Your longest single session ran ${longest.figure} ${longest.unit}.`,
        detail: summary.time.longestDate
          ? `On ${new Intl.DateTimeFormat("en", { month: "long", day: "numeric" }).format(new Date(`${summary.time.longestDate}T00:00:00`))}.`
          : null,
      });
    }
  }
  if (summary.events && summary.events.asks >= 20) {
    const ratio = summary.events.commands / Math.max(1, summary.events.asks);
    add({
      id: "behaviour-commands", family: "behaviour", shape: "count", score: clamp((ratio - 3) / 14),
      figure: ratio >= 10 ? String(Math.round(ratio)) : ratio.toFixed(1), figureLabel: "commands run for every question you were asked",
      headline: `${Math.round(ratio)} commands run for every question you were asked.`,
      detail: `${summary.events.commands.toLocaleString()} commands against ${summary.events.asks.toLocaleString()} questions.`,
    });
  }
  return list;
}

export function buildClaims(summary, { limit = 3 } = {}) {
  const ranked = candidates(summary).sort((a, b) => b.score - a.score);
  const chosen = [];
  const used = new Set();
  for (const claim of ranked) {
    if (used.has(claim.family)) continue;
    used.add(claim.family);
    chosen.push(claim);
    if (chosen.length >= limit) break;
  }
  // Only if the data is too thin to say anything surprising.
  if (!chosen.length && summary.sessions) {
    chosen.push({
      id: "fallback-sessions", family: "persistence", shape: "count", score: 0,
      figure: summary.sessions.toLocaleString(), figureLabel: summary.sessions === 1 ? "session" : "sessions",
      headline: `${plural(summary.sessions, "session")} across ${plural(summary.activeDays, "day")}.`,
      detail: null,
    });
  }
  return chosen;
}

export { FAMILIES };
