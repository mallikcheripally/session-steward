import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowDownRight, ArrowRight, ArrowUpRight, CalendarDays, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Clock3, Database, FolderKanban, Layers3, LoaderCircle, Play, Settings2, Trash2, X } from "lucide-react";
import { INSIGHT_SCALES, addDays, compactCount, insightDate, markRecapPlayed, periodFor, shiftAnchor, updateInsightsHistory, useInsights } from "./insights-client.mjs";
import InsightsRecap, { RecapPreview } from "./insights-recap.jsx";
import { agentMarkFor } from "./brand-marks.mjs";
import { compiledName, periodScheme } from "./insights-story.mjs";
import "./insights.css";

// The tile takes the cover's colours, so its play button reads on any of them.
const coverColours = (period) => { const scheme = periodScheme(period); return { "--cover-ground": scheme.ground, "--cover-ink": scheme.ink }; };

const PROJECTS_SHOWN = 10;
const WEEKDAY_ROWS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

// Active time, not elapsed time: the scan sums the gaps between a session's own
// events and drops any gap long enough to be the person walking away.
function timeSpent(ms) {
  const hours = ms / 3_600_000;
  if (hours < 1) return `${Math.max(1, Math.round(ms / 60000))}m`;
  if (hours < 10) return `${hours.toFixed(1).replace(/\.0$/u, "")}h`;
  return `${Math.round(hours).toLocaleString()}h`;
}

// The agents' own marks, from the same path data the Sessions tab and the
// share cards draw, so the three always agree.
function AgentGlyph({ name, size = 14 }) {
  const mark = agentMarkFor(name);
  return <svg aria-hidden="true" className="provider-icon" width={size} height={size} viewBox={`0 0 ${mark.viewBox} ${mark.viewBox}`} focusable="false"><path d={mark.path} fill="currentColor"/></svg>;
}

function AgentMix({ summary }) {
  return <div className="insights-agent-mix">
    {summary.agents.map(agent => {
      return <div className="insights-agent" key={agent.id}>
        <div className="insights-agent-label"><span><AgentGlyph name={agent.name}/>{agent.name}</span><span>{agent.sessions.toLocaleString()} <small>· {agent.percent}%</small></span></div>
        <div className="insights-meter"><span className={agent.id === "codex" ? "insights-codex" : "insights-claude"} style={{ width: `${agent.percent}%` }}/></div>
      </div>;
    })}
  </div>;
}

// When the work actually happens. The panel's one genuinely characterising
// view: volume says how much, this says who you are.
function Rhythm({ summary }) {
  const highest = Math.max(1, ...summary.rhythm.flat());
  // Five steps rather than a continuous opacity: a ramp a reader can count is
  // what turns a wall of green into a week they can actually read.
  const step = (count) => {
    if (!count) return "#ffffff0a";
    const level = Math.min(4, Math.floor((count / highest) * 4.001));
    return ["#1d4f3c", "#2a7256", "#359a70", "#44c38c", "#6ff0b4"][level];
  };
  // The single busiest cell, the same one the recap names, so the two agree.
  let peak = { day: 0, hour: 0, count: -1 };
  summary.rhythm.forEach((row, day) => row.forEach((count, hour) => { if (count > peak.count) peak = { day, hour, count }; }));
  const peakLabel = `${WEEKDAY_NAMES[peak.day]}s around ${peak.hour % 12 || 12}${peak.hour < 12 ? "am" : "pm"}`;
  return <div className="insights-rhythm">
    <div className="insights-rhythm-heading"><h3>Rhythm</h3><span>{peakLabel}</span></div>
    <div className="insights-rhythm-body">
      <div className="insights-rhythm-grid" role="img" aria-label={`Sessions by weekday and hour. Busiest: ${peakLabel}.`}>
        {summary.rhythm.map((row, day) => <div className="insights-rhythm-row" key={WEEKDAY_ROWS[day]}>
          <span className="insights-rhythm-day">{WEEKDAY_ROWS[day]}</span>
          {row.map((count, hour) => <i key={hour} title={`${WEEKDAY_ROWS[day]} ${hour}:00 · ${count} ${count === 1 ? "session" : "sessions"}`} style={{ background: step(count) }}/>)}
        </div>)}
        <div className="insights-rhythm-row insights-rhythm-axis"><span/>{Array.from({ length: 24 }, (_, hour) => <i key={hour}>{hour % 6 === 0 ? (hour === 0 ? "12a" : hour === 12 ? "12p" : hour > 12 ? `${hour - 12}p` : `${hour}a`) : ""}</i>)}</div>
      </div>
      <p className="insights-rhythm-key">Quiet<i style={{ background: "#ffffff0a" }}/><i style={{ background: "#1d4f3c" }}/><i style={{ background: "#2a7256" }}/><i style={{ background: "#359a70" }}/><i style={{ background: "#44c38c" }}/><i style={{ background: "#6ff0b4" }}/>Busy</p>
    </div>
  </div>;
}

function ActivityChart({ summary, metric }) {
  const container = useRef(null);
  const [width, setWidth] = useState(700);
  const [active, setActive] = useState(null);
  const description = useId();
  useEffect(() => {
    const observer = new ResizeObserver(entries => setWidth(Math.max(240, Math.round(entries[0].contentRect.width))));
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => setActive(null), [summary]);
  const rows = summary.chart;
  const valueOf = row => metric === "sessions" ? row.total : row[metric];
  const highest = Math.max(1, ...rows.map(valueOf));
  const unit = Math.max(metric === "tokens" ? 0 : 1, 10 ** Math.floor(Math.log10(highest / 4)));
  const ceiling = Math.ceil(highest / (unit * 4)) * unit * 4;
  const plot = { left: 28, top: 12, bottom: 154, width: width - 38 };
  const step = plot.width / rows.length;
  const barWidth = Math.max(2, Math.min(32, step * 0.64));
  const barHeight = value => value / ceiling * (plot.bottom - plot.top);
  const focused = active === null ? null : rows[Math.min(active, rows.length - 1)];
  const timeLabel = summary.scale === "day" ? "Hourly" : summary.scale === "year" ? "Monthly" : "Daily";
  return <div className="insights-activity" ref={container}>
    <div className="insights-chart-heading"><h3>Activity</h3><span aria-live="polite">{focused ? `${focused.label} · ${compactCount(valueOf(focused))} ${metric}` : `${timeLabel} ${metric}`}</span></div>
    <p className="sr-only" id={description}>Use left and right arrow keys to explore {summary.scale === "day" ? "hours" : summary.scale === "year" ? "months" : "days"}.</p>
    <div aria-label="Explore session activity" aria-describedby={description} className="insights-chart" onKeyDown={event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      setActive(current => event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, (current ?? 0) + (event.key === "ArrowRight" ? 1 : -1))));
    }} onBlur={() => setActive(null)} onMouseLeave={() => { if (document.activeElement !== container.current?.querySelector(".insights-chart")) setActive(null); }} role="group" tabIndex={0}>
      <svg aria-label={`${compactCount(metric === "sessions" ? summary.sessions : rows.reduce((sum, row) => sum + valueOf(row), 0))} ${metric} across ${summary.activeDays} active ${summary.activeDays === 1 ? "day" : "days"}`} height="186" role="img" viewBox={`0 0 ${width} 186`}>
        {[0, 1, 2, 3, 4].map(index => {
          const value = index * ceiling / 4;
          const y = plot.bottom - barHeight(value);
          return <g className="insights-chart-grid" key={index}><line x1={plot.left} x2={width - 6} y1={y} y2={y}/><text x={plot.left - 9} y={y + 4} textAnchor="end">{compactCount(value)}</text></g>;
        })}
        {rows.map((row, index) => {
          const x = plot.left + step * index + (step - barWidth) / 2;
          const showLabel = summary.scale === "week" || (summary.scale === "year" ? width > 420 || index % 2 === 0 : summary.scale === "day" ? index % (width < 420 ? 6 : 3) === 0 : index === 0 || (index + 1) % (width < 420 ? 10 : 5) === 0);
          return <g key={`${row.date}-${index}`} onPointerDown={() => setActive(index)} onPointerMove={() => setActive(index)}>
            <title>{`${row.label}: ${compactCount(valueOf(row))} ${metric}${metric === "sessions" ? ` · Codex ${row.codex}, Claude Code ${row.claude}` : ""}`}</title>
            <rect className="insights-chart-hit" x={plot.left + step * index} y={plot.top} width={step} height={plot.bottom - plot.top}/>
            {metric !== "sessions" && valueOf(row) > 0 && <rect className="insights-claude" x={x} y={plot.bottom - barHeight(valueOf(row))} width={barWidth} height={barHeight(valueOf(row))} rx="2"/>}
            {metric === "sessions" && row.codex > 0 && <rect className={`insights-codex ${active === null || active === index ? "" : "insights-chart-dim"}`} x={x} y={plot.bottom - barHeight(row.codex)} width={barWidth} height={barHeight(row.codex)} rx="2"/>}
            {metric === "sessions" && row.claude > 0 && <rect className={`insights-claude ${active === null || active === index ? "" : "insights-chart-dim"}`} x={x} y={plot.bottom - barHeight(row.total)} width={barWidth} height={Math.max(0, barHeight(row.claude) - (row.codex ? 1 : 0))} rx="2"/>}
            {showLabel && <text className="insights-chart-tick" x={plot.left + step * (index + 0.5)} y="178" textAnchor="middle">{row.label}</text>}
          </g>;
        })}
      </svg>
    </div>
    <div className="insights-chart-legend" style={metric !== "sessions" ? { visibility: "hidden" } : undefined}><span><i className="insights-codex"/>Codex</span><span><i className="insights-claude"/>Claude Code</span></div>
  </div>;
}

function TokenBreakdown({ summary, scanning }) {
  const parts = [
    { key: "cachedInput", name: "Cached input", style: "cached" },
    { key: "freshInput", name: "Fresh input", style: "fresh" },
    { key: "cacheWrites", name: "Cache writes", style: "writes" },
    { key: "output", name: "Output", style: "output" },
  ];
  const tokens = summary.tokens;
  if (!tokens) return <div className="insights-token-breakdown"><div className="insights-token-heading"><h3>Tokens</h3><span>{scanning ? "Reading transcripts…" : "—"}</span></div></div>;
  return <div className="insights-token-breakdown">
    <div className="insights-token-heading"><h3>Tokens</h3><span>{compactCount(tokens.total)}</span></div>
    <div aria-label={`${compactCount(tokens.total)} tokens`} className="insights-token-track" role="img">{parts.map(part => <span className={`insights-token-${part.style}`} key={part.key} style={{ width: `${tokens[part.key] / Math.max(1, tokens.total) * 100}%` }}/>)}</div>
    <dl>{parts.map(part => <div key={part.key}><dt><i className={`insights-token-${part.style}`}/>{part.name}</dt><dd>{compactCount(tokens[part.key])}</dd></div>)}</dl>
  </div>;
}

// The picker opens under the period label, but where the toolbar wraps the
// label can sit at the right end, so the picker shifts to keep inside the
// window: its right edge lines up with the navigator's, never past either side.
const PICKER_EDGE = 12;
function usePickerInView(picker) {
  useLayoutEffect(() => {
    const element = picker.current;
    if (!element) return undefined;
    const place = () => {
      element.style.translate = "";
      const box = element.getBoundingClientRect();
      const limit = document.documentElement.clientWidth - PICKER_EDGE;
      let shift = 0;
      if (box.right > limit) {
        const navigator = element.parentElement.getBoundingClientRect();
        shift = Math.min(navigator.right, limit) - box.right;
      }
      if (box.left + shift < PICKER_EDGE) shift = PICKER_EDGE - box.left;
      if (shift) element.style.translate = `${Math.round(shift)}px 0`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [picker]);
}

function PeriodPicker({ scale, anchor, bounds, today, onChange, onClose }) {
  const picker = useRef(null);
  usePickerInView(picker);
  const [month, setMonth] = useState(anchor.slice(0, 7));
  const year = month.slice(0, 4);
  const choose = date => { onChange(date > today ? today : date); onClose(); };
  const months = Array.from({ length: 12 }, (_, index) => `${year}-${String(index + 1).padStart(2, "0")}-01`);
  const firstDay = `${month}-01`;
  const count = new Date(Number(year), Number(month.slice(5)), 0).getDate();
  const offset = (new Date(`${firstDay}T00:00:00`).getDay() + 6) % 7;
  const years = [];
  for (let value = Number(bounds.from.slice(0, 4)); value <= Number(today.slice(0, 4)); value += 1) years.push(value);
  return <div className="insights-period-picker" ref={picker} role="dialog" aria-label="Choose a period">
    <div className="insights-picker-heading"><strong>{scale === "year" ? "Jump to year" : scale === "month" ? "Jump to month" : "Choose a date"}</strong><button className="icon-button" aria-label="Close period picker" onClick={onClose} type="button"><X size={14}/></button></div>
    {scale === "year" ? <div className="insights-year-grid">{years.map(value => <button type="button" aria-pressed={anchor.startsWith(String(value))} onClick={() => choose(`${value}-01-01`)} key={value}>{value}</button>)}</div> : <>
      <div className="insights-picker-year"><select aria-label="Calendar year" value={year} onChange={event => setMonth(`${event.target.value}-${month.slice(5)}`)}>{years.map(value => <option key={value}>{value}</option>)}</select>{scale !== "month" && <select aria-label="Calendar month" value={month} onChange={event => setMonth(event.target.value)}>{months.map(date => <option key={date} value={date.slice(0, 7)}>{insightDate(date, { month: "long", day: undefined })}</option>)}</select>}</div>
      {scale === "month" ? <div className="insights-month-picker">{months.map(date => <button aria-pressed={anchor.slice(0, 7) === date.slice(0, 7)} key={date} onClick={() => choose(date)} type="button">{insightDate(date, { day: undefined })}</button>)}</div> : <div className="insights-date-grid">{["M", "T", "W", "T", "F", "S", "S"].map((day, index) => <span key={`label-${index}`}>{day}</span>)}{Array.from({ length: offset }, (_, index) => <i key={`offset-${index}`}/>)}{Array.from({ length: count }, (_, index) => { const date = addDays(firstDay, index); return <button type="button" key={date} disabled={date > today} aria-pressed={date === anchor} onClick={() => choose(date)}>{index + 1}</button>; })}</div>}
    </>}
  </div>;
}

function DateNavigator({ scale, anchor, bounds, today, onChange }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const period = periodFor(scale, anchor, today);
  useEffect(() => {
    if (!open) return;
    const close = event => { if (!root.current?.contains(event.target)) setOpen(false); };
    const escape = event => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); root.current?.querySelector(".insights-period-label")?.focus(); } };
    document.addEventListener("pointerdown", close); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", escape); };
  }, [open]);
  function move(direction) { setOpen(false); const date = shiftAnchor(scale, anchor, direction); onChange(date > today ? today : date); }
  return <div className="insights-date-navigator" ref={root}>
    <button className="icon-button" aria-label={`Previous ${scale}`} disabled={periodFor(scale, shiftAnchor(scale, anchor, -1), today).to < bounds.from} onClick={() => move(-1)} type="button"><ChevronLeft size={16}/></button>
    <button className="insights-period-label" title={`Choose ${scale}`} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(value => !value)} type="button">{period.label}</button>
    <button className="icon-button" aria-label={`Next ${scale}`} disabled={periodFor(scale, shiftAnchor(scale, anchor, 1), today).from > today} onClick={() => move(1)} type="button"><ChevronRight size={16}/></button>
    {periodFor(scale, today, today).from !== period.from && <button className="insights-today" onClick={() => onChange(today)} type="button">Today</button>}
    {open && <PeriodPicker scale={scale} anchor={anchor} bounds={bounds} today={today} onChange={onChange} onClose={() => { setOpen(false); root.current?.querySelector(".insights-period-label")?.focus(); }}/>}
  </div>;
}

// Settings that change what Insights counts, kept out of the way in a menu
// beside the period: whether sessions deleted from disk stay counted, and a
// way to delete all Insights has kept. Deleting asks once more before it acts.
function MenuPanel({ children }) {
  const panel = useRef(null);
  usePickerInView(panel);
  return <div className="insights-menu-panel" ref={panel} role="dialog" aria-label="Insights settings">{children}</div>;
}

function InsightsMenu({ history, onChanged }) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const root = useRef(null);
  const trigger = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = event => { if (!root.current?.contains(event.target)) setOpen(false); };
    const escape = event => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); trigger.current?.focus(); } };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", escape); };
  }, [open]);
  useEffect(() => { if (!open) { setConfirming(false); setProblem(""); } }, [open]);
  async function act(action) {
    setBusy(true);
    setProblem("");
    try {
      await updateInsightsHistory(action);
      setConfirming(false);
      onChanged();
    } catch (issue) {
      setProblem(issue.message);
    } finally {
      setBusy(false);
    }
  }
  const kept = history.kept ? ` ${history.kept.toLocaleString()} ${history.kept === 1 ? "session is" : "sessions are"} counted from history.` : "";
  return <div className="insights-menu" ref={root}>
    <button ref={trigger} className="icon-button" aria-label="Insights settings" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(value => !value)} type="button"><Settings2 size={15}/></button>
    {open && <MenuPanel>
      <label className="insights-menu-row">
        <span className="insights-menu-copy"><strong>Keep history</strong><small>{history.enabled ? `Sessions you delete stay counted, so past months don't shrink after a cleanup.${kept}` : "Only sessions still on disk are counted, so a cleanup lowers past figures."}</small></span>
        <span className={`toggle insights-menu-toggle ${history.enabled ? "toggle-active" : ""}`}><input type="checkbox" role="switch" checked={history.enabled} disabled={busy} onChange={event => act(event.target.checked ? "on" : "off")}/><span className="toggle-track"><span/></span></span>
      </label>
      <div className="insights-menu-divider"/>
      {confirming
        ? <div className="insights-menu-confirm"><p>Delete everything Insights has kept? Sessions already gone from disk can't be counted again.</p><div><button className="button" disabled={busy} onClick={() => setConfirming(false)} type="button">Cancel</button><button className="button danger" disabled={busy} onClick={() => act("delete")} type="button">Delete</button></div></div>
        : <button className="insights-menu-item is-danger" disabled={busy} onClick={() => setConfirming(true)} type="button"><Trash2 size={14}/>Delete Insights history…</button>}
      <p className="insights-menu-note">Kept on this computer only.</p>
      {problem && <p className="insights-history-problem" role="alert"><AlertTriangle size={13}/>{problem}</p>}
    </MenuPanel>}
  </div>;
}

export default function InsightsPage() {
  const [scale, setScale] = useState("year");
  const [anchor, setAnchor] = useState(null);
  const [provider, setProvider] = useState("all");
  const [project, setProject] = useState("all");
  const [metric, setMetric] = useState("sessions");
  const [projectSort, setProjectSort] = useState("sessions");
  const [recapOpen, setRecapOpen] = useState(false);
  const [version, setVersion] = useState(0);
  const { data, error, loading } = useInsights({ scale, anchor, provider, project, version });
  const summary = data?.summary;
  const sortedProjects = useMemo(
    () => summary ? [...summary.projects].sort((a, b) => b[projectSort] - a[projectSort] || a.name.localeCompare(b.name)) : [],
    [summary, projectSort]);
  const [allProjects, setAllProjects] = useState(false);
  // The table is a ranking: the top ten by the chosen sort, and the rest in one
  // row that keeps every column adding up to the whole and opens in place.
  // Hiding two or three rows behind a click is not worth it, so a short list
  // is shown in full.
  const folded = sortedProjects.length > PROJECTS_SHOWN + 2 && !allProjects;
  const shownProjects = folded ? sortedProjects.slice(0, PROJECTS_SHOWN) : sortedProjects;
  const rest = useMemo(() => {
    const others = sortedProjects.slice(PROJECTS_SHOWN);
    if (sortedProjects.length <= PROJECTS_SHOWN + 2) return null;
    return {
      count: others.length,
      sessions: others.reduce((sum, item) => sum + item.sessions, 0),
      activeDays: new Set(others.flatMap((item) => item.dates ?? [])).size,
      commands: others.reduce((sum, item) => sum + item.commands, 0),
      tokens: others.reduce((sum, item) => sum + item.tokens, 0),
    };
  }, [sortedProjects]);

  if (error) return <section aria-label="Insights" className="insights-page"><div className="surface insights-explorer"><div className="insights-empty">{error}</div></div></section>;
  if (!summary) return <section aria-label="Insights" className="insights-page"><div className="surface insights-explorer"><div className="insights-empty"><LoaderCircle className="animate-spin" size={18}/> Reading your sessions…</div></div></section>;

  const { bounds, today, scan, compiled } = data;
  const change = data.previous.sessions ? Math.round((summary.sessions / data.previous.sessions - 1) * 100) : null;
  const TrendIcon = change > 0 ? ArrowUpRight : change < 0 ? ArrowDownRight : ArrowRight;

  return <section aria-label="Insights" className="insights-page" data-loading={loading ? "true" : undefined}>
    <div className="surface insights-explorer">
      <div className="session-list-header"><div className="collection-heading"><h2 className="section-title">Insights</h2>{scan.running && <span className="archive-tag"><LoaderCircle className="animate-spin" size={11}/> Reading transcripts{scan.total ? ` ${scan.done.toLocaleString()} of ${scan.total.toLocaleString()}` : ""}</span>}</div><div className="insights-header-end"><span className="insights-period-caption">{insightDate(summary.period.from)} – {insightDate(summary.period.observedTo, { year: "numeric" })}</span>{data.history && <InsightsMenu history={data.history} onChanged={() => setVersion(value => value + 1)}/>}</div></div>
      <div className="insights-toolbar">
        <div className="insights-scale-switch" role="group" aria-label="Time scale">{INSIGHT_SCALES.map(value => <button aria-pressed={scale === value} onClick={() => setScale(value)} type="button" key={value}>{value[0].toUpperCase() + value.slice(1)}</button>)}</div>
        <DateNavigator key={scale} scale={scale} anchor={anchor ?? today} bounds={bounds} today={today} onChange={setAnchor}/>
        <div className="insights-scope-filters"><select aria-label="Insights agent" onChange={event => setProvider(event.target.value)} value={provider}><option value="all">All agents</option>{summary.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select><select aria-label="Insights project" onChange={event => setProject(event.target.value)} value={project}><option value="all">All projects</option>{data.workspaces.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
      </div>
      <div className="overview-strip insights-overview" aria-label="Activity overview">{[
        { label: "Sessions", value: summary.sessions.toLocaleString(), Icon: Layers3 },
        { label: "Time spent", value: summary.time ? timeSpent(summary.time.activeMs) : "—", Icon: Clock3 },
        { label: "Active days", value: summary.activeDays, Icon: CalendarDays },
        { label: "Projects", value: summary.projects.length, Icon: FolderKanban },
        { label: "Tokens", value: summary.tokens ? compactCount(summary.tokens.total) : "—", Icon: Database },
      ].map(({ label, value, Icon }, index) => <div className={`overview-item ${index === 0 ? "overview-item-primary" : ""}`} key={label}><Icon size={16}/><div><p className="overview-label">{label}</p><p className="overview-value">{value}</p>{index === 0 && change !== null && <span className={`insights-trend ${change > 0 ? "is-up" : change < 0 ? "is-down" : ""}`} title={`Compared with ${insightDate(data.previous.period.from)} – ${insightDate(data.previous.period.observedTo, { year: "numeric" })}`}><TrendIcon size={12}/>{change > 0 ? "+" : ""}{change}% <span>vs previous {scale}</span></span>}</div></div>)}</div>
      {summary.coverage.partial > 0 && !scan.running && <p className="insights-partial" role="status"><AlertTriangle size={14}/>{summary.coverage.partial.toLocaleString()} {summary.coverage.partial === 1 ? "transcript" : "transcripts"} in this {scale} could only be read in part, so time, commands and tokens may be higher than shown.</p>}
      {summary.coverage.unreadable > 0 && !scan.running && <p className="insights-partial" role="status"><AlertTriangle size={14}/>{summary.coverage.unreadable.toLocaleString()} subagent {summary.coverage.unreadable === 1 ? "transcript" : "transcripts"} in this {scale} could not be opened, so commands and tokens may be higher than shown.</p>}
      {(data.history?.unavailable || scan.failed) && !scan.running && <p className="insights-partial" role="status"><AlertTriangle size={14}/>{data.history?.unavailable ? "The Insights cache could not be opened, so sessions deleted from disk are missing and transcripts were not read." : "Reading transcripts failed, so time, commands and tokens cover only what was read before."}</p>}
      <div className="insights-chart-layout"><div className="insights-chart-column"><div className="insights-chart-metrics" role="group" aria-label="Chart metric">{["sessions", "commands", "tokens"].map(value => <button key={value} aria-pressed={metric === value} type="button" onClick={() => setMetric(value)}>{value[0].toUpperCase() + value.slice(1)}</button>)}</div><ActivityChart summary={summary} metric={metric}/>
        <div className="insights-context-strip"><div><span>{scale === "day" ? "Busiest hour" : "Busiest day"}</span><strong>{summary.sessions ? scale === "day" ? `${summary.peakHour.hour}:00` : insightDate(summary.peakDay.date) : "—"}</strong><small>{summary.sessions ? `${scale === "day" ? summary.peakHour.sessions : summary.peakDay.total} ${(scale === "day" ? summary.peakHour.sessions : summary.peakDay.total) === 1 ? "session" : "sessions"}` : "No activity"}</small></div><div><span>Longest streak</span><strong>{summary.longestStreak} {summary.longestStreak === 1 ? "day" : "days"}</strong><small>Consecutive active days</small></div><div><span>Came back to</span><strong>{summary.projectsReturned} of {summary.projectsStarted}</strong><small>Projects opened on more than one day</small></div></div>
      </div><div className="insights-usage"><h3>Sessions by agent</h3><AgentMix summary={summary}/><TokenBreakdown summary={summary} scanning={scan.running}/></div></div>
      <Rhythm summary={summary}/>
    </div>
    <div className={`insights-lower-grid${compiled ? "" : " is-solo"}`}>
      <div className="surface insights-projects"><div className="session-list-header"><div className="collection-heading"><h3 className="section-title">Projects</h3><span className="shown-count">{summary.projects.length} active</span></div><label className="sort-control"><span>Sort</span><select aria-label="Sort projects" value={projectSort} onChange={event => setProjectSort(event.target.value)}><option value="sessions">Sessions</option><option value="commands">Commands</option><option value="tokens">Tokens</option><option value="activeDays">Active days</option></select></label></div>{summary.projects.length ? <table className="insights-project-table" data-sort={projectSort}><thead><tr><th>Project</th><th>Sessions</th><th>Active days</th><th>Commands</th><th>Tokens</th></tr></thead><tbody>{shownProjects.map(item => <tr key={item.id}><td><button aria-label={`Explore ${item.name}`} className="insights-project-link" onClick={() => setProject(item.id)} type="button"><FolderKanban size={14}/><span>{item.name}</span><ChevronRight size={13}/></button></td><td>{item.sessions}</td><td>{item.activeDays}</td><td>{item.commands ? item.commands.toLocaleString() : <span className="insights-unscanned">—</span>}</td><td>{item.tokens ? compactCount(item.tokens) : <span className="insights-unscanned">—</span>}</td></tr>)}{rest && (folded
        ? <tr className="insights-project-rest"><td><button aria-expanded="false" className="insights-project-link" onClick={() => setAllProjects(true)} type="button"><ChevronDown size={14}/><span>{rest.count} more projects</span></button></td><td>{rest.sessions}</td><td>{rest.activeDays}</td><td>{rest.commands ? rest.commands.toLocaleString() : <span className="insights-unscanned">—</span>}</td><td>{rest.tokens ? compactCount(rest.tokens) : <span className="insights-unscanned">—</span>}</td></tr>
        : <tr className="insights-project-rest"><td colSpan={5}><button aria-expanded="true" className="insights-project-link" onClick={() => setAllProjects(false)} type="button"><ChevronUp size={14}/><span>Show top {PROJECTS_SHOWN}</span></button></td></tr>)}</tbody></table> : <div className="insights-empty">No activity in this period.</div>}
      </div>
      {compiled && <button className="insights-recap-entry" onClick={() => { setRecapOpen(true); markRecapPlayed(compiled.period); }} type="button" aria-label={`Play ${compiledName(compiled.period)}`} style={coverColours(compiled.period)}><RecapPreview summary={compiled}/><span className="insights-recap-play"><Play size={14} fill="currentColor"/>Play</span></button>}
    </div>
    {recapOpen && compiled && <InsightsRecap onClose={() => setRecapOpen(false)} summary={compiled}/>}
  </section>;
}
