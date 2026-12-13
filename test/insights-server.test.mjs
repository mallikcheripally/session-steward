import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";

import { startLocalServer } from "../lib/server.mjs";
import { createCodexHomeFixture } from "./fixtures/codex-home.mjs";

async function setup(context) {
  const fixture = await createCodexHomeFixture();
  // An empty Claude home: without it the server falls back to the real one on
  // this machine and the test reads whatever transcripts happen to be there.
  const claudeHome = path.join(fixture.codexHome, "claude-home");
  await fs.mkdir(claudeHome, { recursive: true });
  const server = await startLocalServer({
    claudeHome,
    codexHome: fixture.codexHome,
    configDirectory: path.join(fixture.codexHome, "config"),
    handoffLauncher: async () => { throw new Error("Not used in this test."); },
  });
  context.after(async () => {
    await server.close();
    await fs.rm(fixture.codexHome, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.port}`;
  const read = async (query = "") => {
    const response = await fetch(`${base}/api/insights${query}`, { headers: { Origin: base } });
    return { status: response.status, body: await response.json() };
  };
  return { fixture, base, read };
}

test("insights answers from the session index without waiting for the transcript scan", async (context) => {
  const state = await setup(context);
  const { status, body } = await state.read("?scale=year");
  assert.equal(status, 200, body.error);
  assert.ok(Number.isInteger(body.summary.sessions));
  assert.equal(body.summary.agents.reduce((sum, agent) => sum + agent.sessions, 0), body.summary.sessions);
  assert.ok(Array.isArray(body.claims));
  assert.ok(Array.isArray(body.workspaces));
  assert.match(body.today, /^\d{4}-\d{2}-\d{2}$/u);
  assert.ok(body.bounds.from <= body.bounds.to);
  // The first answer must never claim a finished scan it has not run.
  assert.ok(typeof body.scan.running === "boolean");
  assert.equal(body.scan.coverage.sessions, body.summary.sessions);
});

test("browser polling settles after a cache failure and an explicit refresh can recover", async (context) => {
  const { fixture, read } = await setup(context);
  const blockedCache = path.join(fixture.codexHome, "config", "insights.sqlite");
  await fs.mkdir(blockedCache, { recursive: true });
  const first = await read();
  assert.equal(first.body.history.unavailable, true);
  let next;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    next = await read();
    if (next.body.scan.failed) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(next.body.scan.failed, true);
  assert.equal(next.body.scan.running, false);
  assert.equal((await read()).body.scan.running, false);

  await fs.rmdir(blockedCache);
  const recovered = await read("?refresh=true");
  assert.equal(recovered.body.history.unavailable, false);
  assert.equal((await fs.stat(blockedCache)).isFile(), true);
});

test("a comparison period is cut to the same number of elapsed days", async (context) => {
  const state = await setup(context);
  const { body } = await state.read("?scale=month&anchor=2026-03-10");
  assert.equal(body.summary.period.from, "2026-03-01");
  assert.equal(body.previous.period.from, "2026-02-01");
  assert.ok(body.previous.period.observedTo <= "2026-02-28");
  assert.ok(Number.isInteger(body.previous.sessions));
});

test("every scale is served and filters are accepted", async (context) => {
  const state = await setup(context);
  for (const scale of ["day", "week", "month", "year"]) {
    const { status, body } = await state.read(`?scale=${scale}&anchor=2026-03-10`);
    assert.equal(status, 200, body.error);
    assert.equal(body.summary.period.scale, scale);
    assert.equal(body.summary.chart.reduce((sum, row) => sum + row.total, 0), body.summary.sessions);
  }
  const filtered = await state.read("?scale=year&provider=claude-code");
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.summary.provider, "claude-code");
});

test("an unsupported scale or a malformed date is refused", async (context) => {
  const state = await setup(context);
  const scale = await state.read("?scale=decade");
  assert.equal(scale.status, 400);
  assert.match(scale.body.error, /scale/iu);
  const anchor = await state.read("?scale=year&anchor=last-tuesday");
  assert.equal(anchor.status, 400);
  assert.match(anchor.body.error, /date/iu);
});

test("insights is a read-only route and needs no mutation token", async (context) => {
  const state = await setup(context);
  const response = await fetch(`${state.base}/api/insights?scale=year`, { headers: { Origin: state.base } });
  assert.equal(response.status, 200);
  const post = await fetch(`${state.base}/api/insights`, { method: "POST", headers: { Origin: state.base } });
  assert.notEqual(post.status, 200);
});

test("an idle scan stops reporting itself as running", async (context) => {
  const state = await setup(context);
  // The first answer may still be checking; within a few polls it must settle
  // and stay settled, or the panel polls forever.
  let body;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    ({ body } = await state.read("?scale=year"));
    if (!body.scan.running) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(body.scan.running, false);
  for (let poll = 0; poll < 3; poll += 1) {
    const again = await state.read("?scale=year");
    assert.equal(again.body.scan.running, false, "a poll after the scan finished restarted it");
  }
});

test("the app can ask whether a year's recap is ready", async (context) => {
  const state = await setup(context);
  const response = await fetch(`${state.base}/api/insights/recap`, { headers: { Origin: state.base } });
  const body = await response.json();
  assert.equal(response.status, 200, body.error);
  assert.equal(typeof body.ready, "boolean");
  if (body.ready) assert.match(body.period.id, /^year-\d{4}-01-01$/u);
});

test("the recap on offer is a month or a year, never a day or a week", async (context) => {
  const state = await setup(context);
  for (const scale of ["day", "week", "month", "year"]) {
    const { status, body } = await state.read(`?scale=${scale}`);
    assert.equal(status, 200, body.error);
    assert.ok("compiled" in body);
    if (body.compiled) {
      assert.ok(["month", "year"].includes(body.compiled.period.scale));
      assert.ok(body.compiled.sessions >= 10);
    }
  }
});

test("insights history can be turned off and deleted, and only with the mutation token", async (context) => {
  const state = await setup(context);
  const { body } = await state.read("?scale=year");
  assert.deepEqual(body.history, { enabled: true, kept: 0, unavailable: false });
  const config = await (await fetch(`${state.base}/api/config`, { headers: { Origin: state.base } })).json();
  const post = (pathname, payload, token = config.mutationToken) => fetch(`${state.base}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: state.base, "X-Session-Steward-Token": token },
    body: JSON.stringify(payload),
  });

  assert.notEqual((await post("/api/insights/history", { enabled: false }, "wrong")).status, 200);
  const off = await post("/api/insights/history", { enabled: false });
  assert.equal(off.status, 200);
  assert.equal((await off.json()).history.enabled, false);
  assert.equal((await state.read("?scale=year")).body.history.enabled, false);

  assert.notEqual((await post("/api/insights/history", { enabled: "yes" })).status, 200);
  const deleted = await post("/api/insights/history/delete", {});
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).history.enabled, false);
  const on = await post("/api/insights/history", { enabled: true });
  assert.equal((await on.json()).history.enabled, true);
});
