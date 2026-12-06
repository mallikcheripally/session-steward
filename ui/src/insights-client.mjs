import { useEffect, useRef, useState } from "react";

export {
  INSIGHT_SCALES, addDays, compactCount, insightDate, localDate, periodFor, projectName, shiftAnchor,
} from "../../lib/insights.mjs";

const SCAN_POLL_MS = 1200;

export function useInsights({ scale, anchor, provider, project, version = 0 }) {
  const [state, setState] = useState({ data: null, error: "", loading: true });
  const timer = useRef(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    async function load(quiet) {
      if (!quiet) setState((current) => ({ ...current, loading: true }));
      try {
        const query = new URLSearchParams({ scale, provider, project, ...(anchor ? { anchor } : {}) });
        const response = await fetch(`/api/insights?${query}`, { signal: controller.signal });
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || "Insights could not be loaded.");
        const data = await response.json();
        if (cancelled) return;
        setState({ data, error: "", loading: false });
        // The transcript scan fills in commands and tokens after the first
        // paint, so keep asking until it has finished.
        if (data.scan?.running) timer.current = setTimeout(() => load(true), SCAN_POLL_MS);
      } catch (issue) {
        if (cancelled || issue.name === "AbortError") return;
        setState({ data: null, error: issue.message, loading: false });
      }
    }
    load(false);
    return () => { cancelled = true; controller.abort(); clearTimeout(timer.current); };
  }, [scale, anchor, provider, project, version]);

  return state;
}

// Whether a year's recap is ready and not yet played, for the Insights tab to
// draw attention to. Played is remembered per year on this computer, and the
// Insights view says when it happens so the tab lets go at once.
const RECAP_PLAYED_EVENT = "session-steward:recap-played";
const playedKey = (periodId) => `session-steward:recap-played:${periodId}`;

function wasPlayed(periodId) {
  try { return localStorage.getItem(playedKey(periodId)) === "1"; } catch { return false; }
}

export function markRecapPlayed(period) {
  if (period?.scale !== "year") return;
  try { localStorage.setItem(playedKey(period.id), "1"); } catch { /* private mode: the tab lets go for this visit only */ }
  window.dispatchEvent(new CustomEvent(RECAP_PLAYED_EVENT, { detail: period.id }));
}

export function useUnplayedYearRecap() {
  const [period, setPeriod] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/insights/recap", { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((recap) => { if (recap?.ready && !wasPlayed(recap.period.id)) setPeriod(recap.period); })
      .catch(() => {});
    const played = (event) => setPeriod((current) => (current?.id === event.detail ? null : current));
    window.addEventListener(RECAP_PLAYED_EVENT, played);
    return () => { controller.abort(); window.removeEventListener(RECAP_PLAYED_EVENT, played); };
  }, []);
  return period;
}

// Changes to what Insights keeps. Both need the server's mutation token,
// which the Insights view asks for only when a change is made.
let mutationToken = "";
async function tokenFor() {
  if (mutationToken) return mutationToken;
  const response = await fetch("/api/config");
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.mutationToken) throw new Error(payload.error || "Insights history could not be changed.");
  mutationToken = payload.mutationToken;
  return mutationToken;
}

export async function updateInsightsHistory(action) {
  const token = await tokenFor();
  const path = action === "delete" ? "/api/insights/history/delete" : "/api/insights/history";
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Session-Steward-Token": token },
    body: JSON.stringify(action === "delete" ? {} : { enabled: action === "on" }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || "Insights history could not be changed.");
  return payload.history;
}
