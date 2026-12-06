// The recap, drawn. One format — 4:5 — and one drawing per card, laid out by
// hand around the single idea that card carries. The same function draws the
// full-screen story and the PNG a person saves: in the story the colour bands
// run on to the edges of the screen, in the PNG they stop at the edge of the
// image, and everything a reader needs sits inside the 4:5 frame either way.
//
// Every figure carries its unit and every drawing carries its labels. A card
// is posted to people who have never seen the app, so nothing on it may need
// the app to explain it.
import { drawAgentMark, drawStewardMark } from "./brand-marks.mjs";

export const CARD = Object.freeze({ width: 1000, height: 1250, exportWidth: 2160, exportHeight: 2700 });
const W = CARD.width;
const H = CARD.height;
const M = 84;
const FOOT = 1150;

// Each scheme is a ground, the ink printed on it, a field laid into it and the
// ink that field takes, and one reserved colour for the mark the card is about.
// A story deals them out in insights-story.mjs, alternating dark and light.
export const SCHEMES = Object.freeze([
  { id: "midnight", ground: "#0B0D1E", ink: "#EEF0FF", field: "#3B57FF", onField: "#F5F7FF", pop: "#D2FF4A" },
  { id: "paper", ground: "#F1EBDF", ink: "#15120E", field: "#15120E", onField: "#F1EBDF", pop: "#FF4A1C" },
  { id: "oxblood", ground: "#2A0B12", ink: "#FCECEF", field: "#FF8DA6", onField: "#2A0B12", pop: "#FF8DA6" },
  { id: "sand", ground: "#E7DBC5", ink: "#12193A", field: "#2341D6", onField: "#F3ECDD", pop: "#2341D6" },
  { id: "ember", ground: "#17120E", ink: "#F7EFE3", field: "#F0532E", onField: "#1A0C06", pop: "#F0532E" },
  { id: "mint", ground: "#E6EEE5", ink: "#0F2A20", field: "#0F2A20", onField: "#E6EEE5", pop: "#11A36A" },
  { id: "violet", ground: "#160D28", ink: "#F1EBFF", field: "#8C5BFF", onField: "#10081E", pop: "#FFC94A" },
  { id: "bone", ground: "#EEE6D6", ink: "#1B1712", field: "#C8422B", onField: "#FBF3E6", pop: "#C8422B" },
  { id: "forest", ground: "#0D231C", ink: "#E8F1EA", field: "#F2C14E", onField: "#1A1408", pop: "#F2C14E" },
]);

export const schemeAt = (index) => SCHEMES[index % SCHEMES.length];

// ---- type ----------------------------------------------------------------

const FAMILIES = Object.freeze([
  { name: "Helvetica Neue", track: 1 },
  { name: "Inter", track: 0.82 },
  { name: "Helvetica", track: 1 },
  { name: "Arimo", track: 0.9 },
  { name: "system-ui", track: 0.86 },
]);
let family = FAMILIES[FAMILIES.length - 1];
let resolved = false;

// The first family present in every weight wins, and tracking is re-derived for
// it, so a fallback never inherits metrics meant for another face.
export async function ensureCardFonts() {
  if (resolved || typeof document === "undefined") return family;
  await document.fonts.ready;
  for (const candidate of FAMILIES) {
    const weights = [400, 600, 700];
    try { await Promise.all(weights.map((weight) => document.fonts.load(`${weight} 64px "${candidate.name}"`))); } catch { /* keep looking */ }
    if (weights.every((weight) => document.fonts.check(`${weight} 64px "${candidate.name}"`))) { family = candidate; break; }
  }
  resolved = true;
  return family;
}

const font = (weight, size) => `${weight} ${size}px "${family.name}", Helvetica, Arial, sans-serif`;
const BYTE = (value) => Math.max(0, Math.min(255, Math.round(value * 255))).toString(16).padStart(2, "0");
export const fade = (hex, alpha) => `${hex.slice(0, 7)}${BYTE(alpha)}`;
const clamp = (value) => Math.max(0, Math.min(1, value));
const ease = (value) => 1 - (1 - clamp(value)) ** 3;

function setType(context, weight, size, track) {
  context.font = font(weight, size);
  if (context.letterSpacing !== undefined) context.letterSpacing = `${track * size * family.track}px`;
}

function measure(context, value, weight, size, track = 0) {
  context.save();
  setType(context, weight, size, track);
  const width = context.measureText(String(value)).width;
  context.restore();
  return width;
}

// Shrinks to the width it is given rather than overflowing it.
function text(context, value, x, y, size, { weight = 600, color, track = 0, align = "left", maxWidth } = {}) {
  context.save();
  let actual = size;
  setType(context, weight, actual, track);
  while (maxWidth && context.measureText(String(value)).width > maxWidth && actual > 8) {
    actual *= 0.96;
    setType(context, weight, actual, track);
  }
  context.fillStyle = color;
  context.textAlign = align;
  context.fillText(String(value), x, y);
  context.restore();
  return actual;
}

// The size at which a figure exactly fills a width, never above a cap.
function fit(context, value, width, cap, weight = 700, track = -0.05) {
  const measured = measure(context, value, weight, 100, track);
  return Math.min(cap, measured ? 100 * width / measured : cap);
}

function wrap(context, value, size, weight, maxWidth, track = 0) {
  context.save();
  setType(context, weight, size, track);
  const lines = [];
  let line = "";
  for (const word of String(value).split(/\s+/u)) {
    const candidate = line ? `${line} ${word}` : word;
    if (line && context.measureText(candidate).width > maxWidth) { lines.push(line); line = word; } else line = candidate;
  }
  if (line) lines.push(line);
  context.restore();
  return lines;
}

function paragraph(context, value, x, y, size, { weight = 400, color, maxWidth, leading = 1.28, lines: limit = 3, track = 0 } = {}) {
  const lines = wrap(context, value, size, weight, maxWidth, track).slice(0, limit);
  lines.forEach((line, index) => text(context, line, x, y + index * size * leading, size, { weight, color, track, maxWidth }));
  return y + (lines.length - 1) * size * leading;
}

// A figure counts up to its value as the card arrives. Whatever the reveal,
// the last frame prints exactly the string it was given.
export function figureAt(figure, t) {
  const value = String(figure);
  if (t >= 1) return value;
  const match = /^([\d,]*\.?\d+)(.*)$/u.exec(value);
  if (!match) return value;
  const target = Number(match[1].replaceAll(",", ""));
  const decimals = (match[1].split(".")[1] ?? "").length;
  const current = target * ease(t);
  const formatted = match[1].includes(",")
    ? Math.round(current).toLocaleString("en-US")
    : current.toFixed(decimals);
  return `${formatted}${match[2]}`;
}

const CAP = 0.72;

// ---- shared furniture ----------------------------------------------------

function lead(context, label, color) {
  text(context, label.toUpperCase(), M, 118, 22, { weight: 700, color, track: 0.14, maxWidth: W - M * 2 });
}

// The wordmark sits in the same place on every card, as a signature rather
// than a caption: small, in the card's own ink, set off nothing. The type is
// centred on the mark by its measured cap height, not by eye.
const MARK = 38;
function signature(context, ink, ground) {
  drawStewardMark(context, M, FOOT, MARK, { plate: ink, cut: ground });
  const size = 27;
  context.save();
  setType(context, 700, size, -0.01);
  const cap = context.measureText("H").actualBoundingBoxAscent || size * CAP;
  context.restore();
  text(context, "Session Steward", M + MARK + 14, FOOT + MARK / 2 + cap / 2, size, { weight: 700, color: ink, track: -0.01 });
}

function band(context, frame, top, bottom, color) {
  context.fillStyle = color;
  const y0 = top === "bleed" ? frame.y0 : top;
  const y1 = bottom === "bleed" ? frame.y1 : bottom;
  context.fillRect(frame.x0, y0, frame.x1 - frame.x0, y1 - y0);
}

// A figure drawn once per colour region and clipped to it, so a band edge that
// crosses the glyphs changes their colour mid-stroke.
function figureAcross(context, value, x, baseline, size, seam, frame, above, below) {
  for (const [y0, y1, color] of [[frame.y0, seam, above], [seam, frame.y1, below]]) {
    context.save();
    context.beginPath();
    context.rect(frame.x0, y0, frame.x1 - frame.x0, y1 - y0);
    context.clip();
    text(context, value, x, baseline, size, { weight: 700, color, track: -0.05 });
    context.restore();
  }
}

function plural(count, word, plural = `${word}s`) {
  return `${Number(count).toLocaleString("en-US")} ${count === 1 ? word : plural}`;
}

// ---- the cards -----------------------------------------------------------

// The year crosses the seam: ink above it, the ground's own colour below, so
// the band reads as cut out of the figure. The name sits under it.
function titleAcross(context, beat, s, frame, seam, cap = 430) {
  const size = fit(context, beat.title, W - M * 2, cap);
  const baseline = seam + size * 0.26;
  figureAcross(context, beat.title, M - size * 0.02, baseline, size, seam, frame, s.ink, s.ground);
  const nameSize = fit(context, beat.name, W - M * 2, Math.min(170, size * 0.48), 700, -0.04);
  const nameBase = baseline + 34 + nameSize * CAP;
  text(context, beat.name, M - nameSize * 0.02, nameBase, nameSize, { weight: 700, color: s.onField, track: -0.04 });
  return nameBase;
}

function opener(context, beat, s, frame, t) {
  const seam = 610;
  band(context, frame, seam, "bleed", s.field);
  lead(context, beat.lead ?? "Your year with an agent", fade(s.ink, 0.6));

  // The three counts that frame the period, stacked as type rather than
  // tiles: the figure in full ink, its word quieter beside it.
  (beat.stats ?? []).forEach((stat, index) => {
    const arrive = ease((t - 0.1 - index * 0.08) / 0.5);
    const y = 212 + index * 74;
    context.save();
    context.globalAlpha = arrive;
    const size = text(context, figureAt(stat.figure, t), M, y, 64, { weight: 700, color: s.ink, track: -0.04 });
    const width = measure(context, stat.figure, 700, size, -0.04);
    text(context, stat.label, M + width + 14, y, 40, { weight: 600, color: fade(s.ink, 0.52), track: -0.02 });
    context.restore();
  });

  const below = titleAcross(context, beat, s, frame, seam, 380);
  const row = Math.max(below + 120, 990);
  let x = M;
  for (const agent of beat.agents) {
    drawAgentMark(context, agent.id, x, row - 40, 46, s.onField);
    const label = text(context, agent.name, x + 62, row, 40, { weight: 700, color: s.onField, track: -0.02 });
    x += 62 + measure(context, agent.name, 700, label, -0.02) + 48;
  }
  signature(context, s.onField, s.field);
}

// The panel's tile: the same opening, cut down to what reads at a few hundred
// pixels wide, with nothing smaller than a reader can make out there.
function cover(context, beat, s, frame) {
  const seam = 600;
  band(context, frame, seam, "bleed", s.field);
  text(context, beat.lead.toUpperCase(), M, 150, 46, { weight: 700, color: fade(s.ink, 0.62), track: 0.06, maxWidth: W - M * 2 });
  const line = beat.stats.map((stat) => `${stat.figure} ${stat.label}`).join(" · ");
  text(context, line, M, 258, 66, { weight: 700, color: s.ink, track: -0.03, maxWidth: W - M * 2 });
  const below = titleAcross(context, beat, s, frame, seam, 440);
  let x = M;
  const row = below + 108;
  for (const agent of beat.agents ?? []) {
    drawAgentMark(context, agent.id, x, row - 46, 52, s.onField);
    const label = text(context, agent.name, x + 68, row, 46, { weight: 700, color: s.onField, track: -0.02 });
    x += 68 + measure(context, agent.name, 700, label, -0.02) + 50;
  }
}

function hours(context, beat, s, frame, t) {
  const top = 735;
  band(context, frame, top, "bleed", s.field);
  lead(context, "Time with an agent", fade(s.ink, 0.58));
  const size = fit(context, beat.figure, (W - M * 2) * 0.82, 330);
  const baseline = 168 + size * CAP;
  text(context, figureAt(beat.figure, t), M - size * 0.02, baseline, size, { weight: 700, color: s.ink, track: -0.05 });
  text(context, beat.label, M, baseline + 78, 54, { weight: 700, color: s.ink, track: -0.025, maxWidth: W - M * 2 });
  paragraph(context, beat.detail, M, baseline + 140, 32, { color: fade(s.ink, 0.62), maxWidth: W - M * 2, lines: 2 });

  // Hours per month, peak named. The year's empty months are left out so the
  // shape is the working year, not a flat line waiting for it to start.
  const rows = beat.months;
  const area = { x: M, y: top + 96, w: W - M * 2, h: 218 };
  const gap = area.w * 0.022;
  const cell = (area.w - gap * (rows.length - 1)) / rows.length;
  const highest = Math.max(1, ...rows.map((row) => row.hours));
  const peak = rows.reduce((best, row, index) => row.hours > rows[best].hours ? index : best, 0);
  rows.forEach((row, index) => {
    const grow = ease((t - index * 0.04) / 0.6);
    const height = Math.max(4, area.h * (row.hours / highest)) * grow;
    const x = area.x + index * (cell + gap);
    context.fillStyle = index === peak ? s.pop === s.field ? s.onField : s.pop : fade(s.onField, 0.3);
    context.beginPath();
    context.roundRect(x, area.y + area.h - height, cell, height, Math.min(8, cell * 0.16));
    context.fill();
    text(context, row.label, x + cell / 2, area.y + area.h + 42, 22,
      { weight: 700, color: index === peak ? s.onField : fade(s.onField, 0.5), align: "center", maxWidth: cell + gap });
  });
  const peakRow = rows[peak];
  if (peakRow) {
    const x = area.x + peak * (cell + gap) + cell / 2;
    const value = `${Math.round(peakRow.hours).toLocaleString("en-US")}h`;
    text(context, value, Math.min(area.x + area.w - 30, Math.max(area.x + 30, x)), area.y - 18, 28,
      { weight: 700, color: s.onField, align: "center" });
  }
  signature(context, s.onField, s.field);
}

function tokens(context, beat, s, frame, t) {
  lead(context, "Tokens", fade(s.ink, 0.58));
  const size = fit(context, beat.figure, (W - M * 2) * 0.78, 330);
  const baseline = 168 + size * CAP;
  text(context, figureAt(beat.figure, t), M - size * 0.02, baseline, size, { weight: 700, color: s.ink, track: -0.05 });
  text(context, "tokens through your agents", M, baseline + 76, 50, { weight: 700, color: s.ink, track: -0.025, maxWidth: W - M * 2 });

  // The share served from cache is the one thing here a developer would not
  // already know about their own usage.
  const cacheY = baseline + 230;
  const shareSize = 150;
  text(context, `${beat.cacheShare}%`, M - 4, cacheY + shareSize * CAP, shareSize, { weight: 700, color: s.pop, track: -0.05 });
  const shareWidth = measure(context, `${beat.cacheShare}%`, 700, shareSize, -0.05);
  paragraph(context, "of it was read back from the model's cache — context it had already seen.",
    M + shareWidth + 28, cacheY + 30, 31, { weight: 600, color: s.ink, maxWidth: W - M * 2 - shareWidth - 28, lines: 4 });

  const bar = { x: M, y: cacheY + shareSize * CAP + 70, w: W - M * 2, h: 30 };
  const parts = beat.parts;
  const total = Math.max(1, parts.reduce((sum, part) => sum + part.value, 0));
  let x = bar.x;
  context.save();
  context.beginPath();
  context.roundRect(bar.x, bar.y, bar.w * ease(t), bar.h, bar.h / 2);
  context.clip();
  parts.forEach((part, index) => {
    const width = Math.max(index ? 6 : 0, bar.w * part.value / total);
    context.fillStyle = index === 0 ? s.pop : fade(s.ink, [0, 0.85, 0.5, 0.28][index]);
    context.fillRect(x, bar.y, width, bar.h);
    x += width;
  });
  context.restore();
  parts.forEach((part, index) => {
    const column = index % 2;
    const row = Math.floor(index / 2);
    const lx = M + column * (W - M * 2) / 2;
    const ly = bar.y + 92 + row * 86;
    context.fillStyle = index === 0 ? s.pop : fade(s.ink, [0, 0.85, 0.5, 0.28][index]);
    context.beginPath();
    context.roundRect(lx, ly - 22, 18, 18, 4);
    context.fill();
    text(context, part.figure, lx + 32, ly - 2, 36, { weight: 700, color: s.ink, track: -0.02 });
    text(context, part.label, lx + 32, ly + 32, 24, { weight: 600, color: fade(s.ink, 0.58) });
  });
  signature(context, s.ink, s.ground);
}

// The top project gets the card; the rest are its supporting cast.
function projects(context, beat, s, frame, t) {
  const seam = 560;
  band(context, frame, "bleed", seam, s.field);
  const [first, ...rest] = beat.top;
  lead(context, "Your top project", fade(s.onField, 0.64));
  const size = fit(context, first.name, W - M * 2, 168, 700, -0.04);
  text(context, first.name, M - size * 0.03, 236 + size * CAP, size, { weight: 700, color: s.onField, track: -0.04 });
  const facts = 236 + size * CAP + 74;
  text(context, `${plural(first.sessions, "session")} over ${plural(first.activeDays, "day")}`, M, facts, 40,
    { weight: 700, color: s.onField, track: -0.02, maxWidth: W - M * 2 });
  if (beat.oneIn) {
    text(context, `1 in every ${beat.oneIn} sessions you ran was here.`, M, facts + 54, 32,
      { weight: 500, color: fade(s.onField, 0.72), maxWidth: W - M * 2 });
  }

  const highest = Math.max(1, first.sessions);
  const nameX = M + 64;
  const width = W - M - nameX;
  rest.forEach((row, index) => {
    const y = seam + 96 + index * 104;
    const arrive = ease((t - 0.15 - index * 0.07) / 0.5);
    context.save();
    context.globalAlpha = arrive;
    text(context, String(index + 2), M, y, 40, { weight: 700, color: s.pop, track: -0.04 });
    text(context, row.name, nameX, y, 42, { weight: 700, color: s.ink, track: -0.02, maxWidth: width * 0.62 });
    text(context, plural(row.sessions, "session"), W - M, y, 28, { weight: 600, color: fade(s.ink, 0.6), align: "right" });
    context.fillStyle = fade(s.ink, 0.12);
    context.fillRect(nameX, y + 24, width, 5);
    context.fillStyle = fade(s.ink, 0.62);
    context.fillRect(nameX, y + 24, width * (row.sessions / highest) * arrive, 5);
    context.restore();
  });
  const below = rest.length ? seam + 96 + rest.length * 104 + 6 : seam + 110;
  paragraph(context, beat.footnote, M, below, 29, { weight: 600, color: fade(s.ink, 0.66), maxWidth: W - M * 2, lines: 2 });
  signature(context, s.ink, s.ground);
}

const DAYS = ["M", "T", "W", "T", "F", "S", "S"];
const hourName = (hour) => hour === 0 ? "12am" : hour === 12 ? "12pm" : hour < 12 ? `${hour}am` : `${hour - 12}pm`;

function rhythm(context, beat, s, frame, t) {
  lead(context, "When you work", fade(s.ink, 0.6));
  const last = paragraph(context, beat.headline, M, 228, 84, { weight: 700, color: s.ink, maxWidth: W - M * 2, leading: 1.02, lines: 2, track: -0.035 });

  // Days across, hours down: a week as it is lived, read top to bottom.
  const grid = { x: M + 92, y: last + 118, cw: 64, ch: 23, gx: 8, gy: 4 };
  const highest = Math.max(1, ...beat.rhythm.flat());
  DAYS.forEach((day, column) => {
    text(context, day, grid.x + column * (grid.cw + grid.gx) + grid.cw / 2, grid.y - 18, 24,
      { weight: 700, color: column >= 5 ? s.pop : fade(s.ink, 0.55), align: "center" });
  });
  for (let hour = 0; hour < 24; hour += 1) {
    const y = grid.y + hour * (grid.ch + grid.gy);
    if (hour % 6 === 0) text(context, hourName(hour), M, y + grid.ch - 5, 20, { weight: 600, color: fade(s.ink, 0.55) });
    for (let day = 0; day < 7; day += 1) {
      const count = beat.rhythm[day][hour];
      const level = count ? Math.min(4, Math.floor(count / highest * 4.999)) : -1;
      const arrive = ease((t - (hour + day) * 0.012) / 0.5);
      context.fillStyle = level < 0 ? fade(s.ink, 0.07) : fade(s.pop, [0.2, 0.38, 0.58, 0.8, 1][level] * arrive);
      context.beginPath();
      context.roundRect(grid.x + day * (grid.cw + grid.gx), y, grid.cw, grid.ch, 5);
      context.fill();
    }
  }
  const peak = beat.peak;
  const peakX = grid.x + peak.day * (grid.cw + grid.gx);
  const peakY = grid.y + peak.hour * (grid.ch + grid.gy);
  context.strokeStyle = s.ink;
  context.lineWidth = 3;
  context.beginPath();
  context.roundRect(peakX - 3, peakY - 3, grid.cw + 6, grid.ch + 6, 7);
  context.stroke();

  // Two notes beside the grid, each level with the rows it describes.
  const noteX = grid.x + 7 * (grid.cw + grid.gx) + 22;
  const noteWidth = W - M - noteX;
  const note = (y, title, detail) => {
    text(context, title, noteX, y, 30, { weight: 700, color: s.ink, maxWidth: noteWidth });
    paragraph(context, detail, noteX, y + 32, 22, { weight: 600, color: fade(s.ink, 0.58), maxWidth: noteWidth, lines: 2 });
  };
  note(peakY + grid.ch - 2, hourName(peak.hour), `${beat.peakDayName}s, busiest`);
  if (beat.quiet) {
    const midY = grid.y + ((beat.quiet.from + beat.quiet.length / 2) % 24) * (grid.ch + grid.gy);
    const clear = Math.abs(midY - peakY) > 110 ? midY : peakY + 130;
    note(clear, `${hourName(beat.quiet.from)}–${hourName((beat.quiet.from + beat.quiet.length) % 24)}`, "almost nothing");
  }
  signature(context, s.ink, s.ground);
}

function weekend(context, beat, s, frame, t) {
  const top = 712;
  band(context, frame, top, "bleed", s.field);
  lead(context, "Saturdays and Sundays", fade(s.ink, 0.6));
  const size = fit(context, beat.figure, (W - M * 2) * 0.7, 330);
  const baseline = 168 + size * CAP;
  text(context, figureAt(beat.figure, t), M - size * 0.02, baseline, size, { weight: 700, color: s.ink, track: -0.05 });
  const after = paragraph(context, "of your sessions landed on a weekend", M, baseline + 74, 48,
    { weight: 700, color: s.ink, maxWidth: W - M * 2, lines: 2, leading: 1.14, track: -0.02 });
  paragraph(context, beat.detail, M, after + 56, 30, { color: fade(s.ink, 0.62), maxWidth: W - M * 2, lines: 2 });

  const area = { x: M, y: top + 104, w: W - M * 2, h: 218 };
  const gap = area.w * 0.04;
  const cell = (area.w - gap * 6) / 7;
  const highest = Math.max(1, ...beat.weekdays.map((day) => day.sessions));
  beat.weekdays.forEach((day, index) => {
    const grow = ease((t - index * 0.05) / 0.6);
    const height = Math.max(6, area.h * day.sessions / highest) * grow;
    const x = area.x + index * (cell + gap);
    const weekendDay = index >= 5;
    context.fillStyle = weekendDay ? s.onField : fade(s.onField, 0.26);
    context.beginPath();
    context.roundRect(x, area.y + area.h - height, cell, height, 10);
    context.fill();
    text(context, DAYS[index], x + cell / 2, area.y + area.h + 44, 26,
      { weight: 700, color: weekendDay ? s.onField : fade(s.onField, 0.55), align: "center" });
    if (weekendDay) {
      text(context, day.sessions.toLocaleString("en-US"), x + cell / 2, area.y + area.h - height - 16, 30,
        { weight: 700, color: s.onField, align: "center" });
    }
  });
  signature(context, s.onField, s.field);
}

function streak(context, beat, s, frame, t) {
  lead(context, "The longest run", fade(s.ink, 0.6));
  const size = fit(context, beat.figure, 420, 320);
  const baseline = 168 + size * CAP;
  text(context, figureAt(beat.figure, t), M - size * 0.02, baseline, size, { weight: 700, color: s.ink, track: -0.05 });
  const figureWidth = measure(context, beat.figure, 700, size, -0.05);
  paragraph(context, "days in a row, not one missed", M + figureWidth + 30, baseline - 58, 44,
    { weight: 700, color: s.ink, maxWidth: W - M * 2 - figureWidth - 30, lines: 3, leading: 1.08, track: -0.02 });

  // The calendar from the first working week on: weeks across, days down.
  const weeks = beat.weeks;
  const area = { x: M + 46, y: baseline + 130, w: W - M * 2 - 46 };
  const gap = Math.max(2, area.w / weeks.length * 0.16);
  const cell = Math.min(34, (area.w - gap * (weeks.length - 1)) / weeks.length);
  const span = weeks.length * (cell + gap) - gap;
  DAYS.forEach((day, row) => {
    if (row % 2 === 0) text(context, day, M, area.y + row * (cell + gap) + cell * 0.8, 20, { weight: 700, color: fade(s.ink, 0.45) });
  });
  let lastMonth = "";
  weeks.forEach((week, column) => {
    const x = area.x + column * (cell + gap);
    if (week.month !== lastMonth && column < weeks.length - 1) {
      text(context, week.month, x, area.y - 16, 20, { weight: 700, color: fade(s.ink, 0.55) });
      lastMonth = week.month;
    }
    week.days.forEach((day, row) => {
      if (!day) return;
      const arrive = ease((t - column * 0.012) / 0.5);
      context.fillStyle = day.inRun ? fade(s.pop, arrive) : day.total ? fade(s.ink, 0.34) : fade(s.ink, 0.07);
      context.beginPath();
      context.roundRect(x, area.y + row * (cell + gap), cell, cell, Math.min(5, cell * 0.22));
      context.fill();
      if (day.busiest) {
        context.strokeStyle = s.ink;
        context.lineWidth = 2.5;
        context.beginPath();
        context.roundRect(x - 3, area.y + row * (cell + gap) - 3, cell + 6, cell + 6, 6);
        context.stroke();
      }
    });
  });
  const bottom = area.y + 7 * (cell + gap);
  if (beat.run) {
    const x0 = area.x + beat.run.from * (cell + gap);
    const x1 = area.x + beat.run.to * (cell + gap) + cell;
    context.fillStyle = s.pop;
    context.fillRect(x0, bottom + 10, (x1 - x0) * ease(t), 5);
    text(context, `${beat.figure} days`, (x0 + x1) / 2, bottom + 50, 24, { weight: 700, color: s.pop, align: "center" });
  }
  void span;

  const facts = beat.facts;
  const factY = Math.max(bottom + 150, 900);
  facts.forEach((fact, index) => {
    const x = M + index * (W - M * 2) / 2;
    text(context, fact.label.toUpperCase(), x, factY, 20, { weight: 700, color: fade(s.ink, 0.5), track: 0.1 });
    text(context, fact.figure, x, factY + 58, 50, { weight: 700, color: s.ink, track: -0.03, maxWidth: (W - M * 2) / 2 - 24 });
    if (fact.detail) text(context, fact.detail, x, factY + 96, 24, { weight: 600, color: fade(s.ink, 0.58), maxWidth: (W - M * 2) / 2 - 24 });
  });
  signature(context, s.ink, s.ground);
}

function agents(context, beat, s, frame, t) {
  lead(context, "Who you worked with", fade(s.ink, 0.6));
  const [first, second] = beat.agents;
  drawAgentMark(context, first.id, M, 192, 84, s.pop);
  text(context, first.name, M + 110, 252, 58, { weight: 700, color: s.ink, track: -0.03 });
  const big = fit(context, first.figure, (W - M * 2) * 0.62, 280);
  const bigBase = 330 + big * CAP;
  text(context, figureAt(first.figure, t), M - big * 0.02, bigBase, big, { weight: 700, color: s.ink, track: -0.05 });
  text(context, first.sessions === 1 ? "session" : "sessions", M + measure(context, first.figure, 700, big, -0.05) + 26, bigBase, 46,
    { weight: 700, color: fade(s.ink, 0.62) });

  let y = bigBase + 130;
  if (second) {
    drawAgentMark(context, second.id, M, y, 60, fade(s.ink, 0.85));
    text(context, second.name, M + 82, y + 46, 44, { weight: 700, color: s.ink, track: -0.02 });
    const small = Math.min(150, fit(context, second.figure, 400, 150));
    const smallBase = y + 96 + small * CAP;
    text(context, figureAt(second.figure, t), M - small * 0.02, smallBase, small, { weight: 700, color: s.ink, track: -0.05 });
    text(context, second.sessions === 1 ? "session" : "sessions", M + measure(context, second.figure, 700, small, -0.05) + 20, smallBase, 36,
      { weight: 700, color: fade(s.ink, 0.62) });
    y = smallBase + 92;

    // The split, with each end named, so the share needs no legend.
    const bar = { x: M, y, w: W - M * 2, h: 22 };
    const share = first.sessions / Math.max(1, first.sessions + second.sessions);
    context.fillStyle = fade(s.ink, 0.5);
    context.beginPath();
    context.roundRect(bar.x, bar.y, bar.w, bar.h, bar.h / 2);
    context.fill();
    context.fillStyle = s.pop;
    context.beginPath();
    context.roundRect(bar.x, bar.y, Math.max(bar.h, bar.w * share * ease(t)), bar.h, bar.h / 2);
    context.fill();
    text(context, `${first.name} ${first.percent}%`, bar.x, bar.y + 62, 26, { weight: 700, color: s.pop });
    text(context, `${second.name} ${second.percent}%`, bar.x + bar.w, bar.y + 62, 26, { weight: 700, color: fade(s.ink, 0.7), align: "right" });
  } else {
    paragraph(context, `Every session, all ${beat.periodLabel}.`, M, y + 40, 40, { weight: 700, color: fade(s.ink, 0.7), maxWidth: W - M * 2 });
  }
  signature(context, s.ink, s.ground);
}

function longest(context, beat, s, frame, t) {
  const top = 760;
  band(context, frame, top, "bleed", s.field);
  lead(context, "Longest single session", fade(s.ink, 0.6));
  const size = fit(context, beat.figure, (W - M * 2) * 0.55, 330);
  const baseline = 168 + size * CAP;
  text(context, figureAt(beat.figure, t), M - size * 0.02, baseline, size, { weight: 700, color: s.ink, track: -0.05 });
  const figureWidth = measure(context, beat.figure, 700, size, -0.05);
  text(context, beat.unit, M + figureWidth + 26, baseline, 80, { weight: 700, color: s.ink, track: -0.03 });
  const after = paragraph(context, "of active work, in one session", M, baseline + 76, 46,
    { weight: 700, color: s.ink, maxWidth: W - M * 2, lines: 2, track: -0.02 });
  if (beat.detail) paragraph(context, beat.detail, M, after + 56, 30, { color: fade(s.ink, 0.62), maxWidth: W - M * 2, lines: 2 });

  // The longest against the typical one, at the same scale.
  const area = { x: M, w: W - M * 2 };
  const rows = [
    { label: `This one · ${beat.figure} ${beat.unit}`, share: 1, color: s.onField },
    { label: `A typical session · ${beat.typical}`, share: beat.typicalShare, color: fade(s.onField, 0.45) },
  ];
  rows.forEach((row, index) => {
    const y = top + 120 + index * 140;
    text(context, row.label, area.x, y, 28, { weight: 700, color: index ? fade(s.onField, 0.72) : s.onField, maxWidth: area.w });
    context.fillStyle = row.color;
    context.beginPath();
    context.roundRect(area.x, y + 22, Math.max(10, area.w * row.share * ease((t - index * 0.15) / 0.7)), 34, 8);
    context.fill();
  });
  signature(context, s.onField, s.field);
}

function summaryCard(context, beat, s, frame, t) {
  const top = 452;
  band(context, frame, "bleed", top, s.field);
  text(context, beat.heading.toUpperCase(), M, 118, 22, { weight: 700, color: fade(s.onField, 0.62), track: 0.14, maxWidth: W - M * 2 });
  const half = (W - M * 2) / 2;
  beat.headline.forEach((stat, index) => {
    const x = M + index * half;
    const size = Math.min(150, fit(context, stat.figure, half - 30, 150));
    text(context, figureAt(stat.figure, t), x - size * 0.02, 196 + size * CAP, size, { weight: 700, color: s.onField, track: -0.05 });
    text(context, stat.label, x, 196 + size * CAP + 52, 27, { weight: 600, color: fade(s.onField, 0.68), maxWidth: half - 30 });
  });

  const columnY = top + 84;
  text(context, "TOP PROJECTS", M, columnY, 20, { weight: 700, color: fade(s.ink, 0.5), track: 0.12 });
  beat.projects.forEach((project, index) => {
    const y = columnY + 58 + index * 50;
    text(context, String(index + 1), M, y, 28, { weight: 700, color: index === 0 ? s.pop : fade(s.ink, 0.4) });
    text(context, project.name, M + 36, y, 30, { weight: 700, color: s.ink, maxWidth: half - 60 });
  });
  const rightX = M + half + 12;
  text(context, "AGENTS", rightX, columnY, 20, { weight: 700, color: fade(s.ink, 0.5), track: 0.12 });
  beat.agents.forEach((agent, index) => {
    const y = columnY + 58 + index * 66;
    drawAgentMark(context, agent.id, rightX, y - 26, 32, s.ink);
    text(context, agent.name, rightX + 46, y, 30, { weight: 700, color: s.ink, maxWidth: half - 160 });
    text(context, agent.sessions.toLocaleString("en-US"), W - M, y, 30, { weight: 700, color: fade(s.ink, 0.55), align: "right" });
  });

  const factsY = 978;
  context.fillStyle = fade(s.ink, 0.14);
  context.fillRect(M, factsY - 70, W - M * 2, 2);
  const third = (W - M * 2) / beat.facts.length;
  beat.facts.forEach((fact, index) => {
    const x = M + index * third;
    text(context, fact.figure, x, factsY, 46, { weight: 700, color: s.ink, track: -0.03, maxWidth: third - 20 });
    text(context, fact.label, x, factsY + 38, 23, { weight: 600, color: fade(s.ink, 0.58), maxWidth: third - 20 });
  });
  signature(context, s.ink, s.ground);
}

const DRAW = { cover, opener, hours, tokens, projects, rhythm, weekend, streak, agents, longest, summary: summaryCard };

// Draws one card into a frame. `frame` is the 4:5 card's place on the canvas,
// in canvas pixels, plus how far the canvas runs past it on every side; colour
// bands are drawn out to that edge so a full-screen card has no border.
export function drawCard(context, beat, scheme, { frame, t = 1 } = {}) {
  const unit = frame.width / W;
  context.save();
  context.setTransform(frame.scale * unit, 0, 0, frame.scale * unit, frame.scale * frame.x, frame.scale * frame.y);
  const bleed = {
    x0: -frame.x / unit, x1: (frame.canvasWidth - frame.x) / unit,
    y0: -frame.y / unit, y1: (frame.canvasHeight - frame.y) / unit,
  };
  context.fillStyle = scheme.ground;
  context.fillRect(bleed.x0, bleed.y0, bleed.x1 - bleed.x0, bleed.y1 - bleed.y0);
  const reveal = clamp(t * 2.2);
  context.globalAlpha = reveal;
  context.translate(0, (1 - ease(t * 1.6)) * 14);
  (DRAW[beat.kind] ?? opener)(context, beat, scheme, bleed, t);
  context.restore();
}

export function exportFrame() {
  return { x: 0, y: 0, width: CARD.exportWidth, height: CARD.exportHeight, canvasWidth: CARD.exportWidth, canvasHeight: CARD.exportHeight, scale: 1 };
}

export async function cardBlob(beat, scheme) {
  await ensureCardFonts();
  const canvas = document.createElement("canvas");
  canvas.width = CARD.exportWidth;
  canvas.height = CARD.exportHeight;
  drawCard(canvas.getContext("2d", { alpha: false }), beat, scheme, { frame: exportFrame(), t: 1 });
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("The card could not be saved.")), "image/png");
  });
}
