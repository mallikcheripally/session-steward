import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowDownToLine, Check, ChevronLeft, ChevronRight, Pause, Play, RotateCcw, X } from "lucide-react";
import { BEAT_MS, compiledName, coverBeat, storyBeats, storyDescription } from "./insights-story.mjs";
import { CARD, cardBlob, drawCard, ensureCardFonts } from "./insights-cards.mjs";
import { zipBytes } from "./zip.mjs";

const REVEAL_MS = 1100;
// Room above the card for the progress line and the corner buttons, below it
// for the download button, and at the sides so the card never meets the edge.
const TOP = 64;
const BOTTOM = 88;
const SIDE = 16;
// Width the pause and close buttons take in the top-right corner.
const CORNER = 112;

// Where the 4:5 card sits in a window of the given size: as large as fits
// between the controls, centred. The card is exactly what a download saves.
function frameFor(width, height) {
  const room = Math.max(160, height - TOP - BOTTOM);
  let cardHeight = room;
  let cardWidth = cardHeight * CARD.width / CARD.height;
  if (cardWidth > width - SIDE * 2) { cardWidth = width - SIDE * 2; cardHeight = cardWidth * CARD.height / CARD.width; }
  return {
    left: Math.round((width - cardWidth) / 2), top: Math.round(TOP + (room - cardHeight) / 2),
    width: Math.round(cardWidth), height: Math.round(cardHeight),
  };
}

// The grid the story ends on: every card at 4:5, as large as the window allows
// with the buttons under it. Past a minimum size the cards stop shrinking and
// the grid scrolls instead.
const GRID_SIDE = 24;
const GRID_ACTIONS = 104;
const GRID_SMALLEST = 150;
function gridFor(width, height, count) {
  const gap = width < 640 ? 10 : 16;
  const across = width - GRID_SIDE * 2;
  const tall = height - TOP - GRID_ACTIONS;
  let best = { columns: 1, cell: 0 };
  for (let columns = 1; columns <= count; columns += 1) {
    const rows = Math.ceil(count / columns);
    const cell = Math.min((across - gap * (columns - 1)) / columns, (tall - gap * (rows - 1)) / rows * CARD.width / CARD.height);
    if (cell > best.cell) best = { columns, cell };
  }
  let scrolls = false;
  if (best.cell < GRID_SMALLEST) {
    const columns = Math.max(1, Math.min(count, Math.floor((across + gap) / (GRID_SMALLEST + gap))));
    best = { columns, cell: (across - gap * (columns - 1)) / columns };
    scrolls = true;
  }
  return { columns: best.columns, gap, cell: Math.floor(best.cell), scrolls };
}

function paint(element, beat, width, height) {
  const scale = window.devicePixelRatio || 1;
  element.width = Math.round(width * scale);
  element.height = Math.round(height * scale);
  drawCard(element.getContext("2d", { alpha: false }), beat, beat.scheme, {
    frame: { x: 0, y: 0, width, height, canvasWidth: width, canvasHeight: height, scale }, t: 1,
  });
}

function GridCard({ beat, width }) {
  const canvas = useRef(null);
  const height = Math.round(width * CARD.height / CARD.width);
  useEffect(() => {
    let cancelled = false;
    ensureCardFonts().then(() => { if (!cancelled && canvas.current) paint(canvas.current, beat, width, height); });
    return () => { cancelled = true; };
  }, [beat, width, height]);
  return <canvas aria-hidden="true" ref={canvas} style={{ width, height }}/>;
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The panel's way in: the story's first card, drawn small. What a person
// clicks is the thing they are about to see.
export function RecapPreview({ summary }) {
  const canvas = useRef(null);
  const cover = useMemo(() => coverBeat(summary), [summary]);
  useEffect(() => {
    if (!cover) return undefined;
    let cancelled = false;
    const draw = () => ensureCardFonts().then(() => {
      const element = canvas.current;
      if (cancelled || !element || !element.clientWidth) return;
      paint(element, cover, element.clientWidth, element.clientHeight);
    });
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas.current);
    return () => { cancelled = true; observer.disconnect(); };
  }, [cover]);
  return <canvas aria-hidden="true" className="story-preview-canvas" ref={canvas}/>;
}

export default function InsightsRecap({ onClose, summary }) {
  const reduced = useRef(typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const dialog = useRef(null);
  const canvas = useRef(null);
  const meter = useRef(null);
  const closing = useRef(false);
  const beats = useMemo(() => storyBeats(summary), [summary]);
  const [index, setIndex] = useState(0);
  const [view, setView] = useState("story");
  const [paused, setPaused] = useState(reduced.current);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [saved, setSaved] = useState(null);
  const [saving, setSaving] = useState(false);
  const [bundling, setBundling] = useState(null);
  const [error, setError] = useState("");
  const allButton = useRef(null);
  const playButton = useRef(null);
  const wasGrid = useRef(false);
  const clock = useRef({ elapsed: reduced.current ? REVEAL_MS : 0, last: null });
  const live = useRef({ index, paused, beats });
  live.current = { index, paused, beats };
  const current = beats[Math.min(index, beats.length - 1)];
  const grid = view === "grid";
  const frame = size.width && !grid ? frameFor(size.width, size.height) : null;
  const layout = size.width && grid ? gridFor(size.width, size.height, beats.length) : null;

  // Opening and closing is a mount concern, kept apart from drawing so a
  // background refresh of the data never closes the story under the person.
  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const visibility = () => { clock.current.last = null; };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      document.body.style.overflow = overflow;
      closing.current = true;
      if (element.open) element.close();
    };
  }, []);

  useLayoutEffect(() => {
    const element = dialog.current;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!frame || !beats.length || !canvas.current) return undefined;
    let cancelled = false;
    let request = 0;
    ensureCardFonts().then(() => {
      if (cancelled) return;
      const element = canvas.current;
      if (!element) return;
      const scale = window.devicePixelRatio || 1;
      element.width = Math.round(frame.width * scale);
      element.height = Math.round(frame.height * scale);
      const context = element.getContext("2d", { alpha: false });
      const card = { x: 0, y: 0, width: frame.width, height: frame.height, canvasWidth: frame.width, canvasHeight: frame.height, scale };
      const tick = (now) => {
        const state = live.current;
        const time = clock.current;
        if (time.last !== null && !state.paused && !document.hidden) time.elapsed += Math.min(100, now - time.last);
        time.last = now;
        if (time.elapsed >= BEAT_MS && !state.paused) {
          if (state.index < state.beats.length - 1) { time.elapsed = 0; setIndex(state.index + 1); }
          else { time.elapsed = BEAT_MS; setPaused(true); setView("grid"); }
        }
        const beat = state.beats[Math.min(state.index, state.beats.length - 1)];
        drawCard(context, beat, beat.scheme, { frame: card, t: reduced.current ? 1 : time.elapsed / REVEAL_MS });
        if (meter.current) meter.current.style.transform = `scaleX(${Math.min(1, time.elapsed / BEAT_MS)})`;
        request = requestAnimationFrame(tick);
      };
      request = requestAnimationFrame(tick);
    });
    return () => { cancelled = true; cancelAnimationFrame(request); };
    // The frame is derived from the size; redraw only when the size changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size.width, size.height, beats.length, view]);

  // Arriving at the grid puts focus on what a person most likely wants next;
  // leaving it for a card puts focus back in the story, where the keys work.
  useEffect(() => {
    if (grid) allButton.current?.focus({ preventScroll: true });
    else if (wasGrid.current) playButton.current?.focus({ preventScroll: true });
    wasGrid.current = grid;
  }, [grid]);

  useEffect(() => { if (!saved) return undefined; const timer = setTimeout(() => setSaved(null), 2400); return () => clearTimeout(timer); }, [saved]);

  // Stepping past the last card ends the story on the grid.
  function go(next, { play = true } = {}) {
    setSaved(null);
    setError("");
    if (next > beats.length - 1) { setPaused(true); setView("grid"); return; }
    const target = Math.max(0, next);
    clock.current = { elapsed: reduced.current || !play ? REVEAL_MS : 0, last: null };
    setIndex(target);
    setView("story");
    setPaused(reduced.current || !play);
  }
  function toggle() {
    clock.current.last = null;
    setPaused((value) => !value);
  }
  const fileStem = `session-steward-compiled-${summary.period.from.slice(0, summary.period.scale === "month" ? 7 : 4)}`;
  async function save(beat) {
    setError("");
    setSaving(true);
    try {
      download(await cardBlob(beat, beat.scheme), `${fileStem}-${String(beats.indexOf(beat) + 1).padStart(2, "0")}-${beat.id}.png`);
      setSaved("card");
    } catch (issue) {
      setError(issue.message);
    } finally {
      setSaving(false);
    }
  }
  // Every card, numbered so they stay in order when dropped into a post. The
  // browser encodes PNGs in parallel, so a few cards are rendered at once.
  async function saveAll() {
    setError("");
    setBundling({ done: 0, total: beats.length });
    try {
      const files = new Array(beats.length);
      let next = 0;
      let done = 0;
      const render = async () => {
        while (next < beats.length) {
          const position = next;
          next += 1;
          const beat = beats[position];
          const blob = await cardBlob(beat, beat.scheme);
          files[position] = { name: `${String(position + 1).padStart(2, "0")}-${beat.id}.png`, bytes: new Uint8Array(await blob.arrayBuffer()) };
          done += 1;
          setBundling({ done, total: beats.length });
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, beats.length) }, render));
      download(new Blob([zipBytes(files)], { type: "application/zip" }), `${fileStem}.zip`);
      setSaved("all");
    } catch (issue) {
      setError(issue.message);
    } finally {
      setBundling(null);
    }
  }
  const allLabel = bundling ? `Preparing ${bundling.done + 1 > bundling.total ? bundling.total : bundling.done + 1} of ${bundling.total}` : "Download all";

  const tone = (grid ? beats[0] : current)?.scheme ?? { ink: "#fff", ground: "#000", field: "#333" };
  const gutter = frame ? frame.left : 0;
  // The progress line runs over the card's width, but stops short of the
  // corner buttons when the card is as wide as the window.
  const track = frame && {
    left: frame.left,
    width: Math.min(frame.left + frame.width, size.width - CORNER) - frame.left,
  };

  return <dialog
    className="story"
    aria-label={compiledName(summary.period)}
    ref={dialog}
    style={{ "--story-ground": tone.ground, "--story-field": tone.field }}
    onClose={() => { if (!closing.current) onClose(); }}
    onKeyDown={event => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (grid) {
        if (event.key === "ArrowLeft" && !event.target.closest(".story-grid li")) { event.preventDefault(); go(beats.length - 1, { play: false }); }
        return;
      }
      if (event.key === "ArrowRight") { event.preventDefault(); go(index + 1); }
      if (event.key === "ArrowLeft") { event.preventDefault(); go(index - 1); }
      if (event.code === "Space" && !event.target.closest("button")) { event.preventDefault(); toggle(); }
    }}>
    {frame && <canvas
      ref={canvas}
      className="story-canvas"
      aria-hidden="true"
      style={{ left: frame.left, top: frame.top, width: frame.width, height: frame.height }}
      onClick={event => go(index + (event.clientX - frame.left < frame.width * 0.35 ? -1 : 1))}/>}
    <p className="sr-only" aria-live="polite">{grid ? `All ${beats.length} cards. Choose one to see it again, or download them all.` : storyDescription(current)}</p>

    {layout && <div className={`story-grid${layout.scrolls ? " is-scrolling" : ""}`}>
      <ol style={{ gridTemplateColumns: `repeat(${layout.columns}, ${layout.cell}px)`, gap: layout.gap }}>
        {beats.map((beat, position) => <li key={beat.id} style={{ "--order": position }}>
          <button type="button" className="story-tile" aria-label={`Card ${position + 1}: ${storyDescription(beat)}`} onClick={() => go(position, { play: false })}>
            <GridCard beat={beat} width={layout.cell}/>
          </button>
          <button type="button" className="story-tile-save" aria-label={`Download card ${position + 1}`} disabled={saving || Boolean(bundling)} onClick={() => save(beat)}><ArrowDownToLine size={16}/></button>
        </li>)}
      </ol>
      <div className="story-grid-actions">
        <button type="button" className="story-save" ref={allButton} onClick={saveAll} disabled={Boolean(bundling)}>
          {saved === "all" ? <Check size={17}/> : <ArrowDownToLine size={17}/>}
          <span>{saved === "all" ? "Saved" : allLabel}</span>
        </button>
        <button type="button" className="story-again" onClick={() => go(0)}><RotateCcw size={16}/><span>Watch again</span></button>
      </div>
      {error && <p className="story-error" role="alert"><AlertTriangle size={14}/>{error}</p>}
    </div>}

    {track && <div className="story-progress" style={track} aria-label="Cards">
      {beats.map((beat, position) => <button key={beat.id} type="button" aria-label={`Card ${position + 1} of ${beats.length}`} aria-current={position === index ? "step" : undefined} onClick={() => go(position)}>
        {/* The live segment is written to every frame outside React, so it is
            remounted when it stops being live rather than left as it was. */}
        <span key={position === index ? "live" : "rest"} ref={position === index ? meter : undefined} style={{ transform: `scaleX(${position < index ? 1 : 0})` }}/>
      </button>)}
    </div>}

    <div className="story-corner">
      {!grid && <button type="button" className="story-icon" ref={playButton} aria-label={paused ? "Play" : "Pause"} onClick={toggle}>
        {paused ? <Play size={18}/> : <Pause size={18}/>}
      </button>}
      <button type="button" className="story-icon" aria-label="Close" onClick={onClose}><X size={20}/></button>
    </div>

    {frame && gutter >= 72 && <>
      <button type="button" className="story-step is-back" aria-label="Previous card" disabled={index === 0} onClick={() => go(index - 1)} style={{ left: Math.max(16, gutter / 2 - 26) }}><ChevronLeft size={26}/></button>
      <button type="button" className="story-step is-next" aria-label={index >= beats.length - 1 ? "All cards" : "Next card"} onClick={() => go(index + 1)} style={{ right: Math.max(16, gutter / 2 - 26) }}><ChevronRight size={26}/></button>
    </>}

    {frame && <div className="story-share" style={{ top: frame.top + frame.height + 20 }}>
      {error && <p role="alert"><AlertTriangle size={14}/>{error}</p>}
      <div className="story-share-row">
        <button type="button" className="story-save" onClick={() => save(current)} disabled={saving || Boolean(bundling)}>
          {saved === "card" ? <Check size={17}/> : <ArrowDownToLine size={17}/>}
          <span>{saved === "card" ? "Saved" : "Download card"}</span>
        </button>
        <button type="button" className="story-again" onClick={saveAll} disabled={Boolean(bundling)}>{saved === "all" && <Check size={16}/>}<span>{saved === "all" ? "Saved" : allLabel}</span></button>
      </div>
    </div>}
  </dialog>;
}
