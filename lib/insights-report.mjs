// Insights for agents and the terminal: the same summary the panel draws, cut
// down to figures that read on their own. The MCP tool returns the report; the
// CLI prints it, or the report as JSON. Nothing here leaves the machine.
const HOUR_MS = 3_600_000;
const oneDecimal = (value) => Math.round(value * 10) / 10;

export function insightsReport(result, { topProjects = 10 } = {}) {
  const summary = result.summary;
  const { period } = summary;
  const coverage = summary.coverage;
  const unread = coverage.sessions - coverage.scanned;
  const notes = [];
  if (unread > 0) notes.push(`${unread} of ${coverage.sessions} sessions started in this period have no transcript on disk to read, so time, commands and tokens cover only the rest.`);
  const subagents = coverage.subagents ?? { found: 0, read: 0 };
  const lostSubagents = subagents.found - subagents.read;
  if (lostSubagents > 0) notes.push(`${lostSubagents} of ${subagents.found} subagents started in this period have no transcript on disk to read, so tokens, commands and edits from them are not counted.`);
  if (coverage.partial > 0) notes.push(`${coverage.partial} transcripts could only be read in part, so time, commands and tokens may be higher than reported.`);
  if (coverage.unreadable > 0) notes.push(`${coverage.unreadable} subagent ${coverage.unreadable === 1 ? "transcript or folder" : "transcripts or folders"} could not be opened, so tokens, commands and edits from them are not counted.`);
  if (result.history?.unavailable) notes.push("The Insights cache could not be opened: sessions deleted from disk are missing and transcripts were not read.");
  if (result.scan?.failed) notes.push("Reading transcripts failed; time, commands and tokens cover only what was read before.");
  if (result.scan?.running) notes.push("Transcripts were still being read; run again for complete figures.");
  return {
    period: { scale: period.scale, label: period.label, from: period.from, to: period.to, observedTo: period.observedTo },
    filters: { provider: summary.provider, project: summary.project },
    sessions: summary.sessions,
    activeDays: summary.activeDays,
    projects: {
      active: summary.projects.length,
      started: summary.projectsStarted,
      returnedTo: summary.projectsReturned,
    },
    time: summary.time ? {
      hours: oneDecimal(summary.time.activeMs / HOUR_MS),
      medianSessionMinutes: Math.round(summary.time.medianMs / 60_000),
      longestSession: summary.time.longestMs ? {
        hours: oneDecimal(summary.time.longestMs / HOUR_MS),
        date: summary.time.longestDate,
        project: summary.time.longestProject,
      } : null,
    } : null,
    tokens: summary.tokens,
    events: summary.events ? { asks: summary.events.asks, commands: summary.events.commands, edits: summary.events.edits } : null,
    agents: summary.agents.map((agent) => ({ id: agent.id, name: agent.name, sessions: agent.sessions, percent: agent.percent })),
    topProjects: summary.projects.slice(0, topProjects).map((entry) => ({
      name: entry.name, path: entry.id, sessions: entry.sessions, activeDays: entry.activeDays,
      hours: oneDecimal(entry.activeMs / HOUR_MS), commands: entry.commands, tokens: entry.tokens,
    })),
    busiest: summary.sessions ? {
      day: summary.peakDay ? { date: summary.peakDay.date, sessions: summary.peakDay.total } : null,
      weekday: summary.peakWeekday.fullName,
      hour: summary.peakHour.hour,
    } : null,
    streaks: { longestDays: summary.longestStreak, longestBreakDays: summary.longestGap },
    timeline: summary.chart.map((row) => ({
      label: row.label, date: row.date, sessions: row.total,
      hours: oneDecimal(row.activeMs / HOUR_MS), commands: row.commands, tokens: row.tokens,
    })),
    completeness: {
      sessions: coverage.sessions,
      transcriptsRead: coverage.scanned,
      readInPart: coverage.partial,
      subagents: subagents.found,
      subagentTranscriptsRead: subagents.read,
      subagentTranscriptsUnreadable: coverage.unreadable ?? 0,
      notes,
    },
    history: result.history ?? null,
  };
}

const count = (value) => Number(value).toLocaleString("en-US");
const compact = (value) => {
  for (const [limit, suffix] of [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]]) {
    if (value >= limit) return `${oneDecimal(value / limit)}${suffix}`;
  }
  return count(Math.round(value));
};

export function formatInsightsReport(report) {
  const lines = [];
  const scope = [
    report.filters.provider === "all" ? null : report.agents.find((agent) => agent.id === report.filters.provider)?.name,
    report.filters.project === "all" ? null : report.filters.project,
  ].filter(Boolean);
  lines.push(`Insights: ${report.period.label}${scope.length ? ` (${scope.join(", ")})` : ""}`);
  lines.push(`${report.period.from} to ${report.period.observedTo}`);
  lines.push("");
  lines.push(`Sessions      ${count(report.sessions)} on ${count(report.activeDays)} ${report.activeDays === 1 ? "day" : "days"}`);
  if (report.time) lines.push(`Time          ${report.time.hours}h of agent work, median session ${report.time.medianSessionMinutes} min`);
  if (report.tokens) lines.push(`Tokens        ${compact(report.tokens.total)} (${compact(report.tokens.cachedInput)} read from cache)`);
  if (report.events) lines.push(`Activity      ${count(report.events.asks)} asks, ${count(report.events.commands)} commands, ${count(report.events.edits)} edits`);
  lines.push(`Projects      ${count(report.projects.active)} active, ${count(report.projects.returnedTo)} of ${count(report.projects.started)} returned to`);
  const agents = report.agents.filter((agent) => agent.sessions);
  if (agents.length) lines.push(`Agents        ${agents.map((agent) => `${agent.name} ${count(agent.sessions)} (${agent.percent}%)`).join(", ")}`);
  if (report.busiest) {
    lines.push(`Busiest       ${report.busiest.day ? `${report.busiest.day.date} (${count(report.busiest.day.sessions)} sessions), ` : ""}${report.busiest.weekday}s, around ${String(report.busiest.hour).padStart(2, "0")}:00`);
  }
  lines.push(`Longest run   ${count(report.streaks.longestDays)} ${report.streaks.longestDays === 1 ? "day" : "days"} in a row`);
  if (report.time?.longestSession) {
    lines.push(`Longest one   ${report.time.longestSession.hours}h on ${report.time.longestSession.date} in ${report.time.longestSession.project}`);
  }
  if (report.topProjects.length) {
    lines.push("");
    lines.push("Top projects");
    const width = Math.min(32, Math.max(...report.topProjects.map((entry) => entry.name.length)));
    for (const entry of report.topProjects) {
      const name = entry.name.length > width ? `${entry.name.slice(0, width - 1)}…` : entry.name.padEnd(width);
      lines.push(`  ${name}  ${String(entry.sessions).padStart(4)} ${entry.sessions === 1 ? "session " : "sessions"}  ${String(entry.activeDays).padStart(3)} ${entry.activeDays === 1 ? "day " : "days"}  ${`${entry.hours}h`.padStart(7)}  ${compact(entry.tokens).padStart(6)} tokens`);
    }
  }
  if (report.completeness.notes.length) {
    lines.push("");
    for (const note of report.completeness.notes) lines.push(`Note: ${note}`);
  }
  return `${lines.join("\n")}\n`;
}
