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

async function setup(context, { cascade = true } = {}) {
  const fixture = await createCodexHomeFixture();
  context.after(() => removeCodexHomeFixture(fixture.codexHome));
  const file = path.join(fixture.codexHome, "turn_metadata_1.sqlite");
  const database = new DatabaseSync(file);
  try {
    // Codex 0.177.1 app-server/src/turn_metadata/schema.rs.
    database.exec(`
      create table turns (
        id integer primary key, rollout text not null, turn_id text not null,
        position integer not null, final_agent_ordinal integer, unique (rollout, turn_id)
      );
      create table facts (
        turn integer not null references turns(id) ${cascade ? "on delete cascade" : ""},
        ordinal integer not null, fact_index integer not null, item_id text, payload blob,
        primary key (turn, ordinal, fact_index)
      );
    `);
    const insert = database.prepare("insert into turns values (?, ?, ?, 0, null)");
    insert.run(1, selected, "selected-turn");
    insert.run(2, unrelated, "other-turn");
    database.exec("insert into facts values (1, 0, 0, null, x'01'), (1, 1, 0, null, x'02'), (2, 0, 0, null, x'03');");
  } finally {
    database.close();
  }
  return { fixture, file };
}

for (const scope of ["core", "deep"]) {
  test(`Codex includes selected turn metadata in ${scope} preview, cleanup, verification and restore`, async (context) => {
    const { fixture, file } = await setup(context);
    const compatibility = await codex.diagnoseStorageCompatibility(fixture);
    assert.equal(compatibility.resolvedDatabases.turnMetadata.primary.filename, "turn_metadata_1.sqlite");
    const store = await codex.loadDeletionStore({ ...fixture, recordIds: [selected] });
    const plan = await codex.planSessionDeletion({ store, recordIds: [selected] });
    assert.equal(plan.turnMetadataRowCount, 3);

    const before = await codex.fingerprintSessionDeletion({ store, plan, scope });
    executeTransaction(file, [{ sql: "update facts set payload = x'0a' where turn = 2" }]);
    assert.equal(await codex.fingerprintSessionDeletion({ store, plan, scope }), before);
    executeTransaction(file, [{ sql: "update facts set payload = x'0b' where turn = 1 and ordinal = 0" }]);
    assert.notEqual(await codex.fingerprintSessionDeletion({ store, plan, scope }), before);
    const readFacts = () => queryRows(file, "select turn, hex(payload) as payload from facts order by turn, ordinal");
    const originalFacts = readFacts();
    const result = await codex.executeSessionDeletion({ store, plan, scope });
    assert.deepEqual(readFacts().map((row) => row.turn), [2]);
    assert.equal((await codex.verifySessionDeletion({ store, plan, scope })).complete, true);
    executeTransaction(file, [{ sql: "insert into turns values (1, ?, 'recreated', 0, null)", parameters: [selected] }]);
    const verification = await codex.verifySessionDeletion({ store, plan, scope });
    assert.equal(verification.complete, false);
    assert.equal(verification.remainingTurnMetadataRecords[0].rollout, selected);

    await codex.restoreSessionDeletionBackup({ ...fixture, backupDirectory: result.backupDirectory });
    assert.deepEqual(readFacts(), originalFacts);
    assert.equal(queryRows(file, "select count(*) as count from turns")[0].count, 2);
  });
}

test("Codex leaves turn metadata with an unrecognized ownership relationship untouched", async (context) => {
  const { fixture, file } = await setup(context, { cascade: false });
  const compatibility = await codex.diagnoseStorageCompatibility(fixture);
  assert.match(compatibility.changed.join("\n"), /Turn metadata ownership relationship changed/u);
  const store = await codex.loadDeletionStore({ ...fixture, recordIds: [selected] });
  const plan = await codex.planSessionDeletion({ store, recordIds: [selected] });
  assert.equal(plan.turnMetadataRowCount, 0);
  await codex.executeSessionDeletion({ store, plan, scope: "core" });
  assert.equal(queryRows(file, "select count(*) as count from facts")[0].count, 3);
});
