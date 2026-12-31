import type { DatabaseSync } from "node:sqlite";
import { ReviewHistoryError } from "./history-path.ts";
import { REVIEW_HISTORY_REVISION, historySchema, revision5Schema, reviewRoundTableWithoutServiceVersion, verifySchema } from "./schema.ts";
import type { HistoryTable } from "./types.ts";

const roundForeignKeys = {
  review_round: ["0:0:review_round:supersedes_round_key:round_key:NO ACTION:NO ACTION:NONE"],
  review_event: ["0:0:review_round:round_key:round_key:NO ACTION:CASCADE:NONE"],
  review_seat: ["0:0:review_round:round_key:round_key:NO ACTION:CASCADE:NONE"],
  review_finding: ["0:0:review_round:round_key:round_key:NO ACTION:CASCADE:NONE"],
  review_finding_source: [
    "0:0:review_seat:round_key:round_key:NO ACTION:CASCADE:NONE",
    "0:1:review_seat:seat_id:seat_id:NO ACTION:CASCADE:NONE",
    "1:0:review_finding:round_key:round_key:NO ACTION:CASCADE:NONE",
    "1:1:review_finding:finding_id:finding_id:NO ACTION:CASCADE:NONE",
  ],
};

type SchemaObjects = Record<string, { type: string; definition: string }>;

const roundObjects: SchemaObjects = {
  review_round_by_superseded_round: {
    type: "index",
    definition: "CREATE UNIQUE INDEX review_round_by_superseded_round ON review_round (supersedes_round_key) WHERE supersedes_round_key IS NOT NULL",
  },
  review_finding_append_only: {
    type: "trigger",
    definition: "CREATE TRIGGER review_finding_append_only BEFORE DELETE ON review_finding BEGIN SELECT RAISE(ABORT, 'review findings are append-only'); END",
  },
};

const legacyObjects: SchemaObjects = {
  review_legacy_batch_single_active: {
    type: "index",
    definition: "CREATE UNIQUE INDEX review_legacy_batch_single_active ON review_legacy_batch ((1)) WHERE superseded_by IS NULL",
  },
  review_legacy_batch_transition_append_only_update: {
    type: "trigger",
    definition: "CREATE TRIGGER review_legacy_batch_transition_append_only_update BEFORE UPDATE ON review_legacy_batch_transition BEGIN SELECT RAISE(ABORT, 'legacy batch transitions are append-only'); END",
  },
  review_legacy_batch_transition_append_only_delete: {
    type: "trigger",
    definition: "CREATE TRIGGER review_legacy_batch_transition_append_only_delete BEFORE DELETE ON review_legacy_batch_transition BEGIN SELECT RAISE(ABORT, 'legacy batch transitions are append-only'); END",
  },
};

function declaredColumns(name: string, revisionFive: boolean,
  actualColumns: readonly Record<string, unknown>[]): Readonly<Record<string, string>> {
  const has = (column: string) => actualColumns.some(({ name: actual }) => actual === column);
  if (name === "review_seat") {
    return has("asked_effort") ? revision5Schema.review_seat.columns : historySchema.review_seat.columns;
  }
  if (name === "review_round") {
    if (has("review_service_version")) {
      return revisionFive ? revision5Schema.review_round.columns
        : { ...historySchema.review_round.columns, review_service_version: "nullable text" };
    }
    return revisionFive ? reviewRoundTableWithoutServiceVersion().columns : historySchema.review_round.columns;
  }
  return (revisionFive ? revision5Schema : historySchema)[name as HistoryTable].columns;
}

export function verifyWriterSchema(database: DatabaseSync, operation: "round" | "disposition" | "legacy" = "round"): void {
  const foreignKeys = operation === "round" ? roundForeignKeys :
    operation === "disposition" ? { review_cluster_disposition: [] } : {
      review_legacy_batch: ["0:0:review_legacy_batch:superseded_by:batch_id:NO ACTION:NO ACTION:NONE"],
      review_legacy_batch_transition: [
        "0:0:review_legacy_batch:to_batch:batch_id:NO ACTION:NO ACTION:NONE",
        "1:0:review_legacy_batch:from_batch:batch_id:NO ACTION:NO ACTION:NONE",
      ],
    };
  const schemaObjects = operation === "round" ? roundObjects : operation === "legacy" ? legacyObjects : {};
  const tables = verifySchema(database) === REVIEW_HISTORY_REVISION ? revision5Schema : historySchema;
  const columns = database.prepare("SELECT name, [notnull] AS required, hidden FROM pragma_table_xinfo(?, 'main')");
  const keys = database.prepare(`SELECT id, seq, [table], [from], [to], on_update, on_delete, [match]
    FROM pragma_foreign_key_list(?, 'main') ORDER BY id, seq`);
  for (const [name, expected] of Object.entries(foreignKeys)) {
    const actualColumns = columns.all(name);
    const declared = declaredColumns(name, tables === revision5Schema, actualColumns);
    if (actualColumns.length !== Object.keys(declared).length ||
        actualColumns.some(({ name: column, required, hidden }) => hidden !== 0 ||
          typeof column !== "string" || !Object.hasOwn(declared, column) ||
          (declared[column]?.startsWith("nullable ") && required !== 0))) {
      throw new ReviewHistoryError("incompatible", `Review writer columns on ${name} are incompatible`);
    }
    const actual = keys.all(name).map((row) => Object.values(row).join(":"));
    if (actual.length !== expected.length || expected.some((key, index) => actual[index] !== key)) {
      throw new ReviewHistoryError("incompatible", `Review writer foreign keys on ${name} are incompatible`);
    }
  }

  const schema = database.prepare("SELECT sql FROM main.sqlite_schema WHERE type = ? AND name = ?");
  for (const [name, { type, definition }] of Object.entries(schemaObjects)) {
    const actual = schema.get(type, name);
    if (typeof actual?.sql !== "string" || actual.sql.replace(/\s+/gu, " ").trim() !== definition) {
      throw new ReviewHistoryError("incompatible", `Review writer schema object ${name} is incompatible`);
    }
  }
}
