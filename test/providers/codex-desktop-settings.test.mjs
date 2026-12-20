import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { getProvider } from "../../lib/providers/index.mjs";
import { executeTransaction, queryRows } from "../../lib/storage/sqlite.mjs";
import { createCodexHomeFixture, fixtureSessionIds, removeCodexHomeFixture } from "../fixtures/codex-home.mjs";

const codex = getProvider("codex");
const selected = fixtureSessionIds.parent;
const unrelated = fixtureSessionIds.standalone;
const ownerKey = `electron-owner-value:thread-writable-roots:${"a".repeat(64)}`;

async function setup(context) {
  const fixture = await createCodexHomeFixture();
  context.after(() => removeCodexHomeFixture(fixture.codexHome));
  const file = path.join(fixture.codexHome, ".codex-global-state.sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec("create table settings (scope text not null, key text not null, value text not null, primary key (scope, key)) without rowid");
    const insert = db.prepare("insert into settings values (?, ?, ?)");
    for (const [scope, key, value] of [
      ["global", "thread-project-assignments", { [selected]: "project", [unrelated]: "other" }],
      ["global", ownerKey, { [selected]: ["/workspace/selected"], [unrelated]: ["/workspace/other"] }],
      ["global", "projectless-thread-ids", [selected, unrelated]],
      ["global", "future-setting", { [selected]: "unknown" }],
      ["atom", "thread-project-assignments", { [selected]: "different-scope" }],
    ]) insert.run(scope, key, JSON.stringify(value));
  } finally {
    db.close();
  }
  const history = path.join(fixture.codexHome, "thread_history_1.sqlite");
  // Migration 0011 in Codex 0.179.0, also present in the desktop bundle.
  executeTransaction(history, [
    { sql: "alter table thread_history_projection_state add column items_revision text" },
    { sql: "alter table thread_history_projection_state add column items_revision_byte_offset integer" },
    { sql: "update thread_history_projection_state set items_revision = thread_id, items_revision_byte_offset = 42" },
  ]);
  return { fixture, file, history };
}

function readSetting(file, key, scope = "global") {
  return JSON.parse(queryRows(file, "select value from settings where scope = ? and key = ?", [scope, key])[0].value);
}

function writeSetting(file, key, value) {
  executeTransaction(file, [{ sql: "update settings set value = ? where scope = 'global' and key = ?", parameters: [JSON.stringify(value), key] }]);
}

for (const scope of ["core", "deep"]) {
  test(`Current Codex ${scope} cleanup handles history revisions and shared desktop settings`, async (context) => {
    const { fixture, file, history } = await setup(context);
    const compatibility = await codex.diagnoseStorageCompatibility(fixture);
    assert.equal(compatibility.status, "ready");
    assert.ok(compatibility.available.includes("Supported: .codex-global-state.sqlite"));
    const store = await codex.loadDeletionStore({ ...fixture, recordIds: [selected] });
    const plan = await codex.planSessionDeletion({ store, recordIds: [selected] });
    const before = await codex.fingerprintSessionDeletion({ store, plan, scope });
    writeSetting(file, "thread-project-assignments", { [selected]: "project", [unrelated]: "updated" });
    assert.equal(await codex.fingerprintSessionDeletion({ store, plan, scope }), before);
    writeSetting(file, "thread-project-assignments", { [selected]: "new-project", [unrelated]: "updated" });
    assert.equal((await codex.fingerprintSessionDeletion({ store, plan, scope })) === before, scope === "core");
    const preflight = await codex.preflightSessionDeletion({ store, plan, scope });
    const originalHistory = queryRows(history, "select * from thread_history_projection_state order by thread_id");
    const result = await codex.executeSessionDeletion({ store, plan, scope });
    assert.equal((await codex.verifySessionDeletion({ store, plan, scope })).complete, true);
    assert.deepEqual(queryRows(history, "select thread_id from thread_history_projection_state").map((row) => row.thread_id), [unrelated]);
    assert.deepEqual(readSetting(file, "thread-project-assignments"), scope === "deep"
      ? { [unrelated]: "updated" } : { [selected]: "new-project", [unrelated]: "updated" });
    assert.deepEqual(readSetting(file, "projectless-thread-ids"), scope === "deep" ? [unrelated] : [selected, unrelated]);
    assert.deepEqual(readSetting(file, ownerKey), scope === "deep"
      ? { [unrelated]: ["/workspace/other"] } : { [selected]: ["/workspace/selected"], [unrelated]: ["/workspace/other"] });
    assert.deepEqual(readSetting(file, "future-setting"), { [selected]: "unknown" });
    assert.deepEqual(readSetting(file, "thread-project-assignments", "atom"), { [selected]: "different-scope" });
    if (scope === "deep") {
      assert.ok(preflight.desktopStateMatchCount >= 3);
      writeSetting(file, ownerKey, { [selected]: ["/workspace/recreated"], [unrelated]: ["/workspace/other"] });
      const verification = await codex.verifySessionDeletion({ store, plan, scope });
      assert.equal(verification.complete, false);
      assert.deepEqual(verification.remainingDesktopStateReferences, [{ count: 1, path: file }]);
      writeSetting(file, "thread-project-assignments", { [unrelated]: "after-cleanup" });
    }
    await codex.restoreSessionDeletionBackup({ ...fixture, backupDirectory: result.backupDirectory });
    assert.deepEqual(queryRows(history, "select * from thread_history_projection_state order by thread_id"), originalHistory);
    assert.deepEqual(readSetting(file, "thread-project-assignments"), {
      [selected]: "new-project", [unrelated]: scope === "deep" ? "after-cleanup" : "updated",
    });
    assert.deepEqual(readSetting(file, ownerKey), {
      [selected]: [scope === "deep" ? "/workspace/recreated" : "/workspace/selected"],
      [unrelated]: ["/workspace/other"],
    });
    assert.deepEqual([...readSetting(file, "projectless-thread-ids")].sort(), [selected, unrelated].sort());
  });
}

test("An unexpected desktop settings layout pauses thorough cleanup", async (context) => {
  const { fixture, file } = await setup(context);
  executeTransaction(file, [{ sql: "alter table settings rename to unexpected_settings" }]);
  const diagnostic = await codex.diagnoseStorageCompatibility(fixture);
  assert.equal(diagnostic.status, "unsupported");
  assert.ok(diagnostic.changed.some((message) => message.includes(".codex-global-state.sqlite")));
  const store = await codex.loadDeletionStore({ ...fixture, recordIds: [selected] });
  const plan = await codex.planSessionDeletion({ store, recordIds: [selected] });
  await assert.rejects(codex.executeSessionDeletion({ store, plan, scope: "deep" }));
  assert.equal(queryRows(file, "select count(*) as count from unexpected_settings")[0].count, 5);
});
