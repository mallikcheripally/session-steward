import { lstatSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DESKTOP_SETTINGS_FILENAME = ".codex-global-state.sqlite";
export const DESKTOP_THREAD_MAP_KEYS = [
  "thread-project-assignments",
  "thread-projectless-output-directories",
  "thread-writable-roots",
  "thread-workspace-root-hints",
];
export const DESKTOP_THREAD_ARRAY_KEYS = ["projectless-thread-ids"];

function settingKind(key) {
  if (DESKTOP_THREAD_ARRAY_KEYS.includes(key)) return "array";
  if (DESKTOP_THREAD_MAP_KEYS.includes(key)) return "map";
  const ownerKey = /^electron-owner-value:([^:]+):[0-9a-f]{64}$/u.exec(key);
  return DESKTOP_THREAD_MAP_KEYS.includes(ownerKey?.[1]) ? "map" : null;
}

function validValue(key, value) {
  return settingKind(key) === "array"
    ? Array.isArray(value) && value.every((id) => typeof id === "string")
    : settingKind(key) === "map" && value && typeof value === "object" && !Array.isArray(value);
}

function openSettings(codexHome, readOnly) {
  const filename = path.join(codexHome, DESKTOP_SETTINGS_FILENAME);
  try {
    if (!lstatSync(filename).isFile()) throw new Error("Codex desktop settings must be a regular file.");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const db = new DatabaseSync(filename, { readOnly, timeout: 5_000 });
  try {
    const columns = db.prepare("pragma table_info(settings)").all();
    const primaryKey = columns.filter((column) => column.pk).sort((a, b) => a.pk - b.pk);
    if (primaryKey.map((column) => column.name).join() !== "scope,key"
      || !["scope", "key", "value"].every((name) => columns.some((column) => column.name === name && column.type.toUpperCase() === "TEXT"))) {
      throw new Error("The Codex desktop settings layout is not recognized.");
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function readSettings(db) {
  return db.prepare("select key, value from settings where scope = 'global' order by key").all()
    .filter(({ key }) => settingKind(key))
    .map(({ key, value }) => {
      const parsed = JSON.parse(value);
      if (!validValue(key, parsed)) throw new Error("A Codex desktop session setting has an unexpected format.");
      return { key, value: parsed };
    });
}

function selectSettings(rows, ids) {
  const selected = new Set(ids);
  return rows.map(({ key, value }) => ({
    key,
    value: Array.isArray(value)
      ? value.filter((id) => selected.has(id))
      : Object.fromEntries(Object.entries(value).filter(([id]) => selected.has(id))),
  })).filter(({ value }) => Object.keys(value).length > 0);
}

export function readDesktopSettings(codexHome, ids) {
  const db = openSettings(codexHome, true);
  if (!db) return null;
  try {
    return selectSettings(readSettings(db), ids);
  } finally {
    db.close();
  }
}

export function countDesktopSettings(snapshot) {
  return (snapshot ?? []).reduce((total, { value }) => total + Object.keys(value).length, 0);
}

function updateSettings(codexHome, callback) {
  const db = openSettings(codexHome, false);
  if (!db) throw new Error("The Codex desktop settings database disappeared.");
  try {
    db.exec("begin immediate");
    const put = db.prepare("insert into settings (scope, key, value) values ('global', ?, ?) on conflict(scope, key) do update set value = excluded.value");
    callback(readSettings(db), (key, value) => put.run(key, JSON.stringify(value)));
    db.exec("commit");
  } catch (error) {
    if (db.isTransaction) db.exec("rollback");
    throw error;
  } finally {
    db.close();
  }
}

export function deleteDesktopSettings(codexHome, ids, snapshot) {
  if (snapshot === null) {
    if (readDesktopSettings(codexHome, ids) !== null) throw new Error("Codex desktop settings appeared after backup. Refresh and try again.");
    return;
  }
  updateSettings(codexHome, (rows, put) => {
    if (JSON.stringify(selectSettings(rows, ids)) !== JSON.stringify(snapshot)) {
      throw new Error("The selected Codex desktop settings changed after backup. Refresh and try again.");
    }
    const selected = new Set(ids);
    const keys = new Set(snapshot.map(({ key }) => key));
    for (const { key, value } of rows) {
      if (!keys.has(key)) continue;
      put(key, Array.isArray(value)
        ? value.filter((id) => !selected.has(id))
        : Object.fromEntries(Object.entries(value).filter(([id]) => !selected.has(id))));
    }
  });
}

export function validateDesktopSettingsBackup(codexHome, ids, snapshot) {
  if (snapshot === null || snapshot === undefined) return;
  const selected = new Set(ids);
  if (!Array.isArray(snapshot)
    || new Set(snapshot.map((entry) => entry?.key)).size !== snapshot.length
    || snapshot.some((entry) => !entry || !validValue(entry.key, entry.value)
      || !(Array.isArray(entry.value) ? entry.value : Object.keys(entry.value)).every((id) => selected.has(id)))) {
    throw new Error("Invalid Codex desktop settings backup.");
  }
  if (snapshot.length && readDesktopSettings(codexHome, ids) === null) {
    throw new Error("The Codex desktop settings database is missing. Its backup is still available.");
  }
}

export function restoreDesktopSettings(codexHome, ids, snapshot) {
  validateDesktopSettingsBackup(codexHome, ids, snapshot);
  if (!snapshot?.length) return;
  updateSettings(codexHome, (rows, put) => {
    const current = new Map(rows.map(({ key, value }) => [key, value]));
    for (const { key, value } of snapshot) {
      const existing = current.get(key);
      // Merge only selected references, preserving newer and unrelated settings.
      put(key, Array.isArray(value)
        ? [...(existing ?? []), ...value.filter((id) => !existing?.includes(id))]
        : { ...value, ...existing });
    }
  });
}
