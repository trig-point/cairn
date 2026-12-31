import type { historySchema, revision5Schema } from "./schema.ts";

export type AidbReviewPublication =
  | Readonly<{ status: "published"; path: string; sha256: string; publishedAt: string }>
  | Readonly<{ status: "failed"; error: string; attemptedAt: string }>;

export type ReviewRecordResult =
  | { readonly ok: true; readonly status: "recorded" | "already_recorded"; readonly roundKey: string;
      readonly eventCount: number; readonly supersedesRoundKey?: string }
  | { readonly ok: false; readonly code: "INVALID_ROUND" | "ROUND_CONFLICT" | "AMBIGUOUS_REPO"; readonly problems: readonly string[] };

type Schema = typeof historySchema;
export type HistoryTable = keyof Schema;
type Columns<Table extends HistoryTable> = Schema[Table]["columns"];
type ColumnValue<Column> =
  Column extends `nullable ${infer Value}` ? ColumnValue<Value> | null
    : Column extends "text" ? string
    : Column extends "integer" ? bigint
    : Column extends "real" ? number
    : Column extends "blob" ? Uint8Array
    : never;

type RiskColumns = Omit<typeof revision5Schema.review_round.columns, keyof Columns<"review_round">>;
type SeatAdditiveColumns = Omit<typeof revision5Schema.review_seat.columns, keyof Columns<"review_seat">>;

export type HistoryRow<Table extends HistoryTable> = {
  readonly [Key in keyof Columns<Table>]: ColumnValue<Columns<Table>[Key]>;
} & (Table extends "review_round" ? {
  readonly [Key in keyof RiskColumns]?: ColumnValue<RiskColumns[Key]>;
} : Table extends "review_seat" ? {
  readonly [Key in keyof SeatAdditiveColumns]?: ColumnValue<SeatAdditiveColumns[Key]>;
} : unknown);

type KeyValues<Table extends HistoryTable, Keys extends readonly string[] = Schema[Table]["key"]> =
  Keys extends readonly [infer First extends keyof HistoryRow<Table>, ...infer Rest extends string[]]
    ? readonly [HistoryRow<Table>[First], ...KeyValues<Table, Rest>]
    : readonly [];

type Prefix<Values extends readonly unknown[]> =
  Values extends readonly [...infer First, unknown] ? Readonly<Values> | Prefix<First> : readonly [];

export type HistoryKey<Table extends HistoryTable> = KeyValues<Table>;
export type RoundKey = HistoryKey<"review_round">[0];
export type HistoryKeyPrefix<Table extends HistoryTable> = Prefix<HistoryKey<Table>>;

export interface HistoryRound {
  readonly runId?: string;
  readonly reviewServiceVersion?: string;
  readonly aidbReview?: AidbReviewPublication;
  readonly round: HistoryRow<"review_round">;
  readonly events: readonly HistoryRow<"review_event">[];
  readonly seats: readonly HistoryRow<"review_seat">[];
  readonly findings: readonly HistoryRow<"review_finding">[];
  readonly sources: readonly HistoryRow<"review_finding_source">[];
  readonly judgments: readonly HistoryRow<"review_finding_judgment">[];
  readonly judgeRuns: readonly HistoryRow<"review_judge_run">[];
  readonly routing: readonly HistoryRow<"review_finding_routing">[];
  readonly pairs: readonly HistoryRow<"review_finding_pair">[];
  readonly identity: HistoryRow<"review_finding_identity_run"> | null;
}

export interface HistoryRead {
  readRound(roundKey: RoundKey): HistoryRound | null;
  readRows<Table extends HistoryTable>(table: Table, keyPrefix?: HistoryKeyPrefix<NoInfer<Table>>): readonly HistoryRow<Table>[];
  iterateRows<Table extends HistoryTable>(table: Table, keyPrefix?: HistoryKeyPrefix<NoInfer<Table>>): IterableIterator<HistoryRow<Table>>;
}

export interface ReviewHistory extends Omit<HistoryRead, "iterateRows"> {
  readonly databasePath: string;
  readTransaction<Result>(read: (history: HistoryRead) => Result & (Result extends PromiseLike<unknown> ? never : unknown)): Result;
  close(): void;
}
