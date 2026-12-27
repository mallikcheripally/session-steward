import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getProvider } from "../../lib/providers/index.mjs";
import { runSessionCleanup } from "../../lib/session-cleanup.mjs";
import { queryRows, executeTransaction } from "../../lib/storage/sqlite.mjs";
import { createCodexHomeFixture, fixtureSessionIds, removeCodexHomeFixture } from "../fixtures/codex-home.mjs";

const codex = getProvider("codex");
const { parent, child, standalone } = fixtureSessionIds;
const shared = "a".repeat(64), selected = "b".repeat(64), other = "c".repeat(64), newer = "d".repeat(64);

async function setup(context) {
  const fixture = await createCodexHomeFixture();
  context.after(() => removeCodexHomeFixture(fixture.codexHome));
  const directory = path.join(fixture.codexHome, "rollout-images");
  await mkdir(directory);
  const file = path.join(directory, "images_1.sqlite");
  const db = new DatabaseSync(file);
  try {
    // Codex 0.180.0's official rollout image migration.
    db.exec(`
      pragma auto_vacuum = FULL;
      create table images (digest text primary key not null, bytes blob not null);
      create table image_owners (
        thread_id text not null, session_id text not null, digest text not null references images(digest),
        primary key (thread_id, session_id, digest)
      ) without rowid;
      create index image_owners_by_digest on image_owners(digest);
      create trigger delete_unowned_image after delete on image_owners
      when not exists (select 1 from image_owners where digest = old.digest)
      begin
        delete from images where digest = old.digest;
      end;
    `);
    const image = db.prepare("insert into images values (?, ?)");
    image.run(shared, Buffer.from("shared"));
    image.run(selected, Buffer.from("selected"));
    image.run(other, Buffer.from("unrelated"));
    const owner = db.prepare("insert into image_owners values (?, ?, ?)");
    owner.run(parent, parent, shared);
    owner.run(parent, "replacement-session", selected);
    owner.run(child, child, selected);
    owner.run(standalone, standalone, shared);
    owner.run(standalone, standalone, other);
  } finally {
    db.close();
  }
  return { fixture, file };
}

function images(file) {
  return queryRows(file, "select digest, cast(bytes as text) as bytes from images order by digest");
}

function owners(file) {
  return queryRows(file, "select thread_id, session_id, digest from image_owners order by thread_id, session_id, digest");
}

for (const scope of ["core", "deep"]) {
  test(`Codex ${scope} cleanup backs up only selected image owners and preserves shared payloads`, async (context) => {
    const { fixture, file } = await setup(context);
    assert.ok((await codex.diagnoseStorageCompatibility(fixture)).available.includes("Supported: rollout-images/images_1.sqlite"));
    const store = await codex.loadDeletionStore({ ...fixture, recordIds: [parent] });
    const plan = await codex.planSessionDeletion({ recordIds: [parent], store });
    assert.equal(plan.rolloutImages.count, 3);
    assert.equal(plan.rolloutImages.imageCount, 2);
    assert.equal(plan.rolloutImages.bytes, "sharedselected".length);
    const before = await codex.fingerprintSessionDeletion({ plan, store, scope });
    executeTransaction(file, [{ sql: "update images set bytes = ? where digest = ?", parameters: [Buffer.from("unrelated changed"), other] }]);
    assert.equal(await codex.fingerprintSessionDeletion({ plan, store, scope }), before);
    const originalOwners = owners(file);
    const originalImages = images(file);
    const result = await codex.executeSessionDeletion({ plan, store, scope });
    assert.equal((await codex.verifySessionDeletion({ plan, store, scope })).complete, true);
    assert.deepEqual(owners(file), originalOwners.filter((row) => row.thread_id === standalone));
    assert.deepEqual(images(file), originalImages.filter((row) => row.digest !== selected));
    const backupFile = path.join(result.backupDirectory, "rollout-images.sqlite");
    assert.deepEqual(owners(backupFile), originalOwners.filter((row) => row.thread_id !== standalone));
    assert.deepEqual(images(backupFile), originalImages.filter((row) => row.digest !== other));
    executeTransaction(file, [
      { sql: "insert into images values (?, ?)", parameters: [newer, Buffer.from("new image")] },
      { sql: "insert into image_owners values (?, ?, ?)", parameters: [standalone, standalone, newer] },
    ]);
    await codex.restoreSessionDeletionBackup({ ...fixture, backupDirectory: result.backupDirectory });
    assert.deepEqual(images(file).slice(0, 3), originalImages);
    assert.equal(images(file)[3].bytes, "new image");
    assert.deepEqual(owners(file).filter((row) => row.digest !== newer), originalOwners);
    assert.equal(owners(file).filter((row) => row.digest === newer).length, 1);
  });
}

test("Codex stops before mutation when a selected image owner appears during backup", async (context) => {
  const { fixture, file } = await setup(context);
  let changed = false;
  await assert.rejects(runSessionCleanup({
    provider: codex, options: fixture, recordIds: [parent], scope: "deep",
    onProgress: async ({ phase }) => {
      if (phase === "backup" && !changed) {
        changed = true;
        executeTransaction(file, [{ sql: "insert into image_owners values (?, ?, ?)", parameters: [parent, parent, other] }]);
      }
    },
  }), /rollout images changed/u);
  assert.equal(owners(file).length, 6);
  assert.ok(await codex.getSessionRecord({ ...fixture, id: parent }));
  assert.deepEqual(await codex.listSessionDeletionBackups(fixture), []);
});

test("Codex detects an image owner recreated after cleanup and retains recovery", async (context) => {
  const { fixture, file } = await setup(context);
  const result = await runSessionCleanup({
    provider: codex, options: fixture, recordIds: [parent], scope: "core",
    onProgress: async ({ phase, progress }) => {
      if (phase === "cleanup" && progress === 90) {
        executeTransaction(file, [{ sql: "insert into image_owners values (?, ?, ?)", parameters: [parent, parent, other] }]);
      }
    },
  });
  assert.equal(result.verification.complete, false);
  assert.equal(result.verification.remainingRolloutImageOwnerCount, 1);
  assert.equal(result.status, "recovery-failed");
  assert.equal(result.recovery.backupRetained, true);
  assert.ok(owners(file).some((row) => row.thread_id === parent && row.digest === other));
  assert.equal((await codex.listSessionDeletionBackups(fixture)).length, 1);
});

for (const scope of ["core", "deep"]) {
  test(`Codex ${scope} cleanup retains recovery when an image owner appears during verification`, async (context) => {
    const { fixture, file } = await setup(context);
    const originalOwners = owners(file);
    const originalImages = images(file);
    const provider = {
      ...codex,
      async verifySessionDeletion(args) {
        const verification = codex.verifySessionDeletion(args);
        // Simulate Codex committing image ownership while verification awaits file checks.
        executeTransaction(file, [{ sql: "insert into image_owners values (?, ?, ?)", parameters: [parent, parent, other] }]);
        return verification;
      },
    };

    const result = await runSessionCleanup({ provider, options: fixture, recordIds: [parent], scope });
    assert.equal(result.verification.complete, false);
    assert.equal(result.verification.remainingRolloutImageOwnerCount, 1);
    assert.equal(result.status, "recovery-failed");
    assert.equal(result.recovery.backupRetained, true);
    assert.deepEqual(owners(file).filter((row) => row.thread_id === standalone),
      originalOwners.filter((row) => row.thread_id === standalone));
    assert.ok(owners(file).some((row) => row.thread_id === parent && row.digest === other));
    const backups = await codex.listSessionDeletionBackups(fixture);
    assert.equal(backups.length, 1);
    const backupFile = path.join(backups[0].backupDirectory, "rollout-images.sqlite");
    assert.deepEqual(owners(backupFile),
      originalOwners.filter((row) => row.thread_id !== standalone));
    assert.deepEqual(images(backupFile), originalImages.filter((row) => row.digest !== other));
  });
}

test("Codex detects a same-length image payload replacement before deleting session data", async (context) => {
  const { fixture, file } = await setup(context);
  await assert.rejects(runSessionCleanup({
    provider: codex, options: fixture, recordIds: [parent], scope: "deep",
    onProgress: async ({ phase, progress }) => {
      if (phase === "cleanup" && progress === 55) {
        executeTransaction(file, [{
          sql: "update images set bytes = ? where digest = ?",
          parameters: [Buffer.from("replaced"), selected],
        }]);
      }
    },
  }), /rollout image changed after backup/u);
  assert.equal(images(file).find((row) => row.digest === selected).bytes, "replaced");
  assert.equal(owners(file).length, 5);
  assert.ok(await codex.getSessionRecord({ ...fixture, id: parent }));
  assert.deepEqual(await codex.listSessionDeletionBackups(fixture), []);
});

test("Codex pauses cleanup when an image store has an unsafe ownership trigger", async (context) => {
  const { fixture, file } = await setup(context);
  executeTransaction(file, [{ sql: "drop trigger delete_unowned_image" }]);
  const diagnostic = await codex.diagnoseStorageCompatibility(fixture);
  assert.equal(diagnostic.status, "unsupported");
  assert.match(diagnostic.changed.join(" "), /image ownership relationship/u);
  await assert.rejects(runSessionCleanup({ provider: codex, options: fixture, recordIds: [parent], scope: "core" }), /image ownership relationship/u);
  assert.equal(images(file).length, 3);
  assert.equal(owners(file).length, 5);
});
