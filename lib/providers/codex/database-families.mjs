import { readdirSync } from "node:fs";
import path from "node:path";

import { queryRows } from "../../storage/sqlite.mjs";

const CACHE_TTL_MS = 2_000;
export const CODEX_STATE_SESSION_TABLES = Object.freeze([
  ...["thread_artifacts", "thread_attachments", "guardian_review_feedback", "thread_read_receipts"]
    .map((name) => ({ name, idColumn: "thread_id" })),
  { name: "session_model_ids", idColumn: "session_id" },
]);
const MEMORY_TABLES = [
  { name: "stage1_outputs", requiredColumns: ["thread_id"] },
  {
    name: "jobs",
    optional: true,
    requiredColumns: [
      "kind", "job_key", "status", "worker_id", "ownership_token", "started_at",
      "finished_at", "lease_until", "retry_at", "retry_remaining", "last_error",
      "input_watermark", "last_success_watermark",
    ],
  },
];

export const CODEX_DATABASE_PROFILE = Object.freeze({
  id: "codex-local-store-2026-11",
  builtFor: {
    chatgptDesktop: ["26.727.40816", "26.803.61601", "26.818.21641", "26.818.22352", "26.825.41651", "26.903.61454", "26.903.71938", "26.917.51856", "26.1111.21308", "26.1117.41037", "26.1120.50957", "26.1201.41126", "26.1209.21633", "26.1209.41427", "26.1215.41732", "26.1218.51550"],
    codexCli: ["0.144.1", "0.146.0", "0.147.0", "0.148.0", "0.153.4", "0.154.0", "0.156.1", "0.169.0", "0.171.0", "0.172.0", "0.173.0", "0.174.0", "0.177.1", "0.177.4", "0.179.0", "0.180.0"],
  },
});

const SCHEMA_REQUIREMENTS = Object.freeze({
  state: {
    fallback: "state_5.sqlite",
    pattern: /^state_(\d+)\.sqlite$/u,
    required: true,
    tables: [
      { name: "threads", requiredColumns: ["id", "rollout_path"] },
      ...CODEX_STATE_SESSION_TABLES
        .map(({ name, idColumn }) => ({ name, optional: true, requiredColumns: [idColumn] })),
    ],
  },
  logs: {
    fallback: "logs_2.sqlite",
    pattern: /^logs_(\d+)\.sqlite$/u,
    required: false,
    tables: [{ name: "logs", requiredColumns: ["thread_id"] }],
  },
  memories: {
    fallback: "memories_1.sqlite",
    pattern: /^memories_(\d+)\.sqlite$/u,
    required: false,
    tables: MEMORY_TABLES,
  },
  memoriesV2: {
    fallback: "memories_v2_1.sqlite",
    pattern: /^memories_v2_(\d+)\.sqlite$/u,
    required: false,
    tables: MEMORY_TABLES,
  },
  goals: {
    fallback: "goals_1.sqlite",
    pattern: /^goals_(\d+)\.sqlite$/u,
    required: false,
    tables: [
      { name: "thread_goals", requiredColumns: ["thread_id"] },
      { name: "thread_goal_continuation_deferrals", requiredColumns: ["thread_id"] },
    ],
  },
  queue: {
    fallback: "queue_1.sqlite",
    pattern: /^queue_(\d+)\.sqlite$/u,
    required: false,
    tables: [{ name: "queued_items", requiredColumns: ["thread_id"] }],
  },
  threadHistory: {
    fallback: "thread_history_1.sqlite",
    pattern: /^thread_history_(\d+)\.sqlite$/u,
    required: false,
    tables: [
      { name: "thread_items", requiredColumns: ["thread_id"] },
      { name: "thread_realtime_items", optional: true, requiredColumns: ["thread_id"] },
      { name: "thread_turns", requiredColumns: ["thread_id"] },
      { name: "thread_history_projection_state", requiredColumns: ["thread_id"] },
    ],
  },
  turnMetadata: {
    fallback: "turn_metadata_1.sqlite",
    pattern: /^turn_metadata_(1)\.sqlite$/u,
    required: false,
    tables: [
      { name: "turns", requiredColumns: ["id", "rollout", "turn_id", "position", "final_agent_ordinal"] },
      { name: "facts", requiredColumns: ["turn", "ordinal", "fact_index", "item_id", "payload"] },
    ],
    validate(databasePath) {
      const keys = queryRows(databasePath, "select name from pragma_table_info('turns') where pk > 0");
      const links = queryRows(databasePath, "select * from pragma_foreign_key_list('facts')");
      const link = links[0];
      return keys.length === 1 && keys[0].name === "id" && links.length === 1
        && link.table === "turns" && link.from === "turn" && link.to === "id" && link.on_delete === "CASCADE"
        ? null : "Turn metadata ownership relationship changed.";
    },
  },
});

const resolutionCache = new Map();

function inspectTable(databasePath, tableName) {
  const exists = queryRows(
    databasePath,
    "select name from sqlite_master where type = 'table' and name = ?",
    [tableName],
  ).length > 0;
  if (!exists) return { columns: new Set(), exists: false };
  return {
    columns: new Set(
      queryRows(databasePath, "select name from pragma_table_info(?)", [tableName])
        .map((column) => String(column.name)),
    ),
    exists: true,
  };
}

function inspectCandidate(codexHome, filename, version, family) {
  const databasePath = path.join(codexHome, filename);
  try {
    const tables = Object.fromEntries(
      family.tables.map((requirement) => {
        const inspection = inspectTable(databasePath, requirement.name);
        const missingColumns = requirement.requiredColumns.filter(
          (column) => !inspection.columns.has(column),
        );
        return [requirement.name, { ...inspection, missingColumns }];
      }),
    );
    const invalidTable = family.tables.find((requirement) => {
      const table = tables[requirement.name];
      return (!table.exists && !requirement.optional) ||
        (table.exists && table.missingColumns.length > 0);
    });
    const reason = invalidTable
      ? !tables[invalidTable.name].exists
        ? `Missing table: ${invalidTable.name}`
        : `Missing fields in ${invalidTable.name}: ${tables[invalidTable.name].missingColumns.join(", ")}`
      : family.validate?.(databasePath) ?? null;
    return {
      filename,
      path: databasePath,
      reason,
      tables,
      valid: !reason,
      version,
    };
  } catch (error) {
    return {
      filename,
      path: databasePath,
      reason: error instanceof Error ? error.message : "Database could not be inspected.",
      tables: {},
      valid: false,
      version,
    };
  }
}

function fallbackResolution(codexHome) {
  return Object.fromEntries(Object.entries(SCHEMA_REQUIREMENTS).map(([name, family]) => [name, {
    invalid: [],
    primary: {
      filename: family.fallback,
      path: path.join(codexHome, family.fallback),
      tables: {},
      valid: true,
      version: Number(family.pattern.exec(family.fallback)?.[1] ?? 0),
    },
    required: family.required,
    secondaries: [],
  }]));
}

function discover(codexHome) {
  let names;
  try {
    names = readdirSync(codexHome, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch {
    return { families: fallbackResolution(codexHome), readable: false };
  }

  const families = {};
  for (const [name, family] of Object.entries(SCHEMA_REQUIREMENTS)) {
    const candidates = names.flatMap((filename) => {
      const match = family.pattern.exec(filename);
      return match ? [{ filename, version: Number(match[1]) }] : [];
    }).sort((left, right) => right.version - left.version || left.filename.localeCompare(right.filename));
    const inspected = candidates.map((candidate) => inspectCandidate(
      codexHome,
      candidate.filename,
      candidate.version,
      family,
    ));
    const valid = inspected.filter((candidate) => candidate.valid);
    families[name] = {
      invalid: inspected.filter((candidate) => !candidate.valid),
      primary: valid[0] ?? null,
      required: family.required,
      secondaries: valid.slice(1),
    };
  }
  return { families, readable: true };
}

export function resolveCodexDatabases(codexHomeInput, { refresh = false } = {}) {
  const codexHome = path.resolve(codexHomeInput);
  const cached = resolutionCache.get(codexHome);
  if (!refresh && cached?.expiresAtMs > Date.now()) return cached.value;
  const value = discover(codexHome);
  resolutionCache.set(codexHome, { expiresAtMs: Date.now() + CACHE_TTL_MS, value });
  return value;
}

export function invalidateCodexDatabaseResolution(codexHomeInput) {
  resolutionCache.delete(path.resolve(codexHomeInput));
}

export function databaseFamilySummary(resolution) {
  return Object.fromEntries(Object.entries(resolution.families).map(([name, family]) => [name, {
    invalid: family.invalid.map(({ filename, reason, version }) => ({ filename, reason, version })),
    primary: family.primary
      ? { filename: family.primary.filename, version: family.primary.version }
      : null,
    secondaries: family.secondaries.map(({ filename, version }) => ({ filename, version })),
  }]));
}

export function allValidDatabases(family) {
  return family.primary ? [family.primary, ...family.secondaries] : [];
}
