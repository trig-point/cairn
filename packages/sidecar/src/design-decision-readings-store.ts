import { DESIGN_DECISION_READINGS_SUFFIX } from "@cairn/contract/host-state-list";
import { designDecisionCandidates, type FollowsReading } from "./design-decision-candidate-store.ts";
import { openWalStore } from "./director-inbox.ts";
export type Finding = Readonly<{ decisionId: string; kind: "follows" | "irrelevant" | "not-clear" | "not-sure" }> |
  Readonly<{ decisionId: string; kind: "against"; line: string; normalizedLine: string }>;
export type CachedReading = Readonly<{
  textHash: string; decisionsHash: string; updatedAt: string; models: readonly [string, string]; findings: readonly Finding[];
}>;
function valid(record: CachedReading | null, ids: readonly string[]): record is CachedReading {
  if (!record || ![record.updatedAt, record.textHash, record.decisionsHash].every(value => typeof value === "string") ||
      !Array.isArray(record.models) || record.models.length !== 2 || !record.models.every(model => typeof model === "string") ||
      !Array.isArray(record.findings) || record.findings.length !== ids.length) return false;
  const remaining = new Set(ids);
  return record.findings.every((finding: Finding) => finding && remaining.delete(finding.decisionId) &&
    (finding.kind === "against" ? typeof finding.line === "string" && finding.line.trim() !== "" && typeof finding.normalizedLine === "string" && finding.normalizedLine.trim() !== ""
      : ["follows", "irrelevant", "not-clear", "not-sure"].includes(finding.kind)));
}
export type PullReading = Readonly<{ kind: "not-read"; cause: string }> |
  Pick<CachedReading, "findings" | "models"> & Readonly<{ kind: "read"; excluded: readonly string[] }>;
export function designDecisionReadings(statePath: string, diagnostics: (error: unknown) => void, held = () => false) {
  const candidates = designDecisionCandidates(statePath, diagnostics, held);
  function use<Value>(operation: (db: ReturnType<typeof openWalStore>) => Value): Value | undefined {
    try {
      const db = openWalStore(statePath + DESIGN_DECISION_READINGS_SUFFIX, "design decision readings",
        "CREATE TABLE IF NOT EXISTS readings (ticket TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT;" +
        "CREATE TABLE IF NOT EXISTS pull_readings (input TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT;");
      try { return operation(db); } finally { db.close(); }
    } catch (error) { diagnostics(error); return undefined; }
  }
  return {
    getPull: (key: string, ids: readonly string[]): PullReading | undefined => held() ? undefined : use(db => {
      const row = db.prepare("SELECT record FROM pull_readings WHERE input = ?").get(key);
      const saved = row && JSON.parse(String(row.record)) as PullReading | null;
      if (saved?.kind === "not-read" && typeof saved.cause === "string" && saved.cause) return saved;
      return saved?.kind === "read" && Array.isArray(saved.excluded) && saved.excluded.every(name => typeof name === "string" && name) &&
        valid({ ...saved, textHash: key, decisionsHash: key, updatedAt: key }, ids) ? saved : undefined;
    }),
    putPull: (key: string, reading: PullReading, follows: readonly FollowsReading[] = []) => {
      if (held() || (follows.length > 0 && !candidates.put(key, follows))) return false;
      return use(db => db.prepare("INSERT OR REPLACE INTO pull_readings VALUES (?, ?)").run(key, JSON.stringify(reading))) !== undefined;
    },
    get: (key: string, ids: readonly string[]) => use(db => {
      const row = db.prepare("SELECT record FROM readings WHERE ticket = ?").get(key);
      const record = row && JSON.parse(String(row.record)) as CachedReading | null;
      return record && valid(record, ids) ? record : undefined;
    }),
    put: (key: string, record: CachedReading) => use(db =>
      db.prepare("INSERT OR REPLACE INTO readings VALUES (?, ?)").run(key, JSON.stringify(record))) !== undefined,
  };
}
