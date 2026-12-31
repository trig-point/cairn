import type { DatabaseSync } from "node:sqlite";
import { DESIGN_DECISION_READINGS_SUFFIX } from "@cairn/contract/host-state-list";
import { openWalStore } from "./director-inbox.ts";

export type Finding = Readonly<{ decisionId: string; kind: "follows" | "irrelevant" | "not-clear" | "not-sure" }> |
  Readonly<{ decisionId: string; kind: "against"; line: string; normalizedLine: string }>;
export type CachedReading = Readonly<{
  textHash: string; decisionsHash: string; updatedAt: string; models: readonly [string, string]; findings: readonly Finding[];
}>;

export function designDecisionReadings(statePath: string, diagnostics: (error: unknown) => void) {
  function use<Value>(operation: (db: DatabaseSync) => Value): Value | undefined {
    try {
      const db = openWalStore(statePath + DESIGN_DECISION_READINGS_SUFFIX, "design decision readings",
        "CREATE TABLE IF NOT EXISTS readings (ticket TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT");
      try { return operation(db); } finally { db.close(); }
    } catch (error) {
      diagnostics(error);
      return undefined;
    }
  }
  return {
    get: (key: string) => use(db => {
      const row = db.prepare("SELECT record FROM readings WHERE ticket = ?").get(key);
      return row === undefined ? undefined : JSON.parse(String(row.record)) as CachedReading;
    }),
    put: (key: string, record: CachedReading) => use(db =>
      db.prepare("INSERT OR REPLACE INTO readings VALUES (?, ?)").run(key, JSON.stringify(record))),
  };
}
