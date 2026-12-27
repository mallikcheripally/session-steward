import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { batches, placeholders } from "../../storage/sqlite.mjs";

export const ROLLOUT_IMAGE_STORE = "rollout-images/images_1.sqlite";
const BACKUP_FILENAME = "rollout-images.sqlite";
const DELETE_TRIGGER = `create trigger delete_unowned_image after delete on image_owners
  when not exists (select 1 from image_owners where digest = old.digest)
  begin
    delete from images where digest = old.digest;
  end`;
const IMAGE_SCHEMA = `
  create table images (digest text primary key not null, bytes blob not null);
  create table image_owners (
    thread_id text not null, session_id text not null, digest text not null references images(digest),
    primary key (thread_id, session_id, digest)
  ) without rowid;
  create index image_owners_by_digest on image_owners(digest);
  ${DELETE_TRIGGER};
`;

function regularPath(filePath, directory = false) {
  try {
    const stats = lstatSync(filePath);
    if (directory ? !stats.isDirectory() : !stats.isFile()) {
      throw new Error("The Codex rollout image store must use regular files and directories.");
    }
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function imageStorePath(codexHome) {
  const directory = path.join(codexHome, "rollout-images");
  if (!regularPath(directory, true)) return null;
  if (readdirSync(directory).some((name) => /^images_.*\.sqlite$/u.test(name) && name !== "images_1.sqlite")) {
    throw new Error("The Codex rollout image database version is not recognized.");
  }
  const filePath = path.join(directory, "images_1.sqlite");
  return regularPath(filePath) ? filePath : null;
}

function normalizedSql(sql) {
  return String(sql ?? "").toLowerCase().replace(/\s+/gu, " ").replace(" if not exists ", " ").trim().replace(/;$/u, "");
}

// Codex 0.180.0 state/rollout_images_migrations/0001_images.sql.
// Require the ownership key and last-owner deletion trigger before writing.
function assertSchema(db, schema = "main") {
  for (const [table, expected] of [
    ["images", [["digest", "TEXT", 1], ["bytes", "BLOB", 0]]],
    ["image_owners", [["thread_id", "TEXT", 1], ["session_id", "TEXT", 2], ["digest", "TEXT", 3]]],
  ]) {
    const columns = db.prepare(`pragma ${schema}.table_info(${table})`).all();
    if (JSON.stringify(columns.map(({ name, type, pk }) => [name, type.toUpperCase(), pk])) !== JSON.stringify(expected)
      || columns.some((column) => !column.notnull)) throw new Error("The Codex rollout image schema is not recognized.");
  }
  const links = db.prepare(`pragma ${schema}.foreign_key_list(image_owners)`).all();
  const triggers = db.prepare(`select sql from ${schema}.sqlite_schema where type = 'trigger' and tbl_name in ('images', 'image_owners')`).all();
  if (links.length !== 1 || links[0].table !== "images" || links[0].from !== "digest" || links[0].to !== "digest"
    || triggers.length !== 1 || normalizedSql(triggers[0].sql) !== normalizedSql(DELETE_TRIGGER)) {
    throw new Error("The Codex rollout image ownership relationship is not recognized.");
  }
}

function openImageStore(codexHome, readOnly = true) {
  const filePath = imageStorePath(codexHome);
  if (!filePath) return null;
  const db = new DatabaseSync(filePath, { readOnly, timeout: 5_000 });
  try {
    assertSchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function snapshot(db, ids, schema = "main") {
  const hash = createHash("sha256");
  const digests = new Set();
  let count = 0;
  let bytes = 0;
  for (const batch of batches([...new Set(ids)].sort())) {
    const rows = db.prepare(`select o.thread_id, o.session_id, o.digest, length(i.bytes) as bytes
      from ${schema}.image_owners o left join ${schema}.images i using (digest)
      where o.thread_id in (${placeholders(batch)}) order by o.thread_id, o.session_id, o.digest`).iterate(...batch);
    for (const row of rows) {
      if (row.bytes === null) throw new Error("A selected Codex image payload is missing.");
      hash.update(JSON.stringify(row));
      count += 1;
      if (!digests.has(row.digest)) {
        digests.add(row.digest);
        bytes += row.bytes;
      }
    }
  }
  return { count, bytes, imageCount: digests.size, fingerprint: hash.digest("hex") };
}

export function readRolloutImages(codexHome, ids) {
  const db = openImageStore(codexHome);
  if (!db) return null;
  try {
    db.exec("begin");
    return snapshot(db, ids);
  } finally {
    db.close();
  }
}

function assertUnchanged(current, expected) {
  if (JSON.stringify(current) !== JSON.stringify(expected)) {
    throw new Error("The selected Codex rollout images changed during cleanup. Refresh and try again.");
  }
}

export function assertRolloutImagesUnchanged(codexHome, ids, expected) {
  assertUnchanged(readRolloutImages(codexHome, ids), expected);
}

function attachReadOnly(db, filePath, schema) {
  if (!filePath || !regularPath(filePath)) throw new Error("A Codex rollout image database disappeared.");
  const uri = pathToFileURL(filePath);
  uri.searchParams.set("mode", "ro");
  db.prepare(`attach database ? as ${schema}`).run(uri.href);
}

// Keep only selected owners and their distinct payloads. SQLite copies the
// blobs directly so a large shared image store never enters JS memory.
export function backupRolloutImages(codexHome, ids, expected, backupDirectory) {
  assertRolloutImagesUnchanged(codexHome, ids, expected);
  if (!expected?.count) return;
  const filePath = path.join(backupDirectory, BACKUP_FILENAME);
  const db = new DatabaseSync(filePath);
  try {
    attachReadOnly(db, imageStorePath(codexHome), "source");
    db.exec("begin");
    assertSchema(db, "source");
    assertUnchanged(snapshot(db, ids, "source"), expected);
    db.exec(IMAGE_SCHEMA);
    for (const batch of batches([...new Set(ids)])) {
      const selection = `where thread_id in (${placeholders(batch)})`;
      db.prepare(`insert or ignore into images select digest, bytes from source.images
        where digest in (select digest from source.image_owners ${selection})`).run(...batch);
      db.prepare(`insert into image_owners select thread_id, session_id, digest from source.image_owners ${selection}`).run(...batch);
    }
    assertUnchanged(snapshot(db, ids), expected);
    db.exec("commit");
  } finally {
    db.close();
  }
}

function assertBackupContents(db, ids, expected, schema) {
  assertSchema(db, schema);
  assertUnchanged(snapshot(db, ids, schema), expected);
  if (db.prepare(`select count(*) as count from ${schema}.image_owners`).get().count !== expected.count
    || db.prepare(`select count(*) as count from ${schema}.images`).get().count !== expected.imageCount) {
    throw new Error("The Codex rollout image backup contains unexpected records.");
  }
  if (db.prepare(`select 1 from images i join ${schema}.images r using (digest) where i.bytes != r.bytes limit 1`).get()) {
    throw new Error("A shared Codex rollout image changed after backup. Its recovery file was retained.");
  }
}

export function deleteRolloutImages(codexHome, ids, expected, backupDirectory) {
  if (!expected?.count) {
    assertRolloutImagesUnchanged(codexHome, ids, expected);
    return;
  }
  const db = openImageStore(codexHome, false);
  if (!db) {
    assertUnchanged(null, expected);
    return;
  }
  try {
    attachReadOnly(db, path.join(backupDirectory, BACKUP_FILENAME), "recovery");
    db.exec("begin immediate");
    assertSchema(db);
    assertUnchanged(snapshot(db, ids), expected);
    assertBackupContents(db, ids, expected, "recovery");
    for (const batch of batches([...new Set(ids)])) {
      db.prepare(`delete from image_owners where thread_id in (${placeholders(batch)})`).run(...batch);
    }
    if (snapshot(db, ids).count) throw new Error("Selected Codex rollout image owners remain.");
    db.exec("commit");
  } finally {
    db.close();
  }
}

export function validateRolloutImageBackup(codexHome, ids, expected, backupDirectory) {
  if (!expected?.count) return;
  const filePath = path.join(backupDirectory, BACKUP_FILENAME);
  if (!regularPath(filePath)) throw new Error("The Codex rollout image recovery file is missing.");
  const db = openImageStore(codexHome);
  if (!db) throw new Error("The Codex rollout image store is missing. Its recovery file was retained.");
  try {
    attachReadOnly(db, filePath, "recovery");
    db.exec("begin");
    assertBackupContents(db, ids, expected, "recovery");
  } finally {
    db.close();
  }
}

export function restoreRolloutImages(codexHome, ids, expected, backupDirectory) {
  if (!expected?.count) return;
  validateRolloutImageBackup(codexHome, ids, expected, backupDirectory);
  const db = openImageStore(codexHome, false);
  if (!db) throw new Error("The Codex rollout image store disappeared.");
  try {
    attachReadOnly(db, path.join(backupDirectory, BACKUP_FILENAME), "recovery");
    db.exec("begin immediate");
    assertSchema(db);
    assertBackupContents(db, ids, expected, "recovery");
    db.exec("insert or ignore into images select * from recovery.images");
    db.exec("insert or ignore into image_owners select * from recovery.image_owners");
    db.exec("commit");
  } finally {
    db.close();
  }
}
