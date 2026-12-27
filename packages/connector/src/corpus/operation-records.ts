import { createHash } from "node:crypto";
import type { CorpusWriteActionPayload, CorpusWriteActionResult, UplinkRefusalCode } from "@cairn/contract/fleet";

export type RoutedWriteSettlement = Readonly<{outcome: "ok"; result: CorpusWriteActionResult}>
  | Readonly<{outcome: "refused"; code: UplinkRefusalCode}>;

export type RoutedWriteRecord = Readonly<{
  operationId: string;
  fingerprint: string;
  source: string;
  result: Promise<RoutedWriteSettlement>;
}>;

export type BeginRoutedWrite = Readonly<{kind: "winner" | "replay"; record: RoutedWriteRecord}>
  | Readonly<{kind: "conflict" | "capacity"}>;

/** A record is keyed by operation ID and caller scope (corpusCallerScope), never by the bare ID. */
export interface RoutedWriteResults {
  begin(operationId: string, fingerprint: string, scope: string): Promise<BeginRoutedWrite>;
  settle(operationId: string, scope: string, outcome: RoutedWriteSettlement): Promise<RoutedWriteSettlement>;
  lookup(operationId: string, scope: string): Promise<RoutedWriteRecord | undefined>;
}

const NODE_SCOPE_PREFIX = "node:";
export const PLANE_OWNER_SCOPE = "plane-owner";

/**
 * A member machine retries as its own authenticated node, so each node is its own scope. A browser
 * may retry from a new connection with a new owner stamp, so every browser shares one scope.
 */
export function corpusCallerScope(payload: CorpusWriteActionPayload): string {
  return payload.memberNodeId === undefined ? PLANE_OWNER_SCOPE : `${NODE_SCOPE_PREFIX}${payload.memberNodeId}`;
}

export function isNodeScope(scope: string): boolean {
  return scope.startsWith(NODE_SCOPE_PREFIX);
}

function recordKey(operationId: string, scope: string): string {
  return JSON.stringify([scope, operationId]);
}

type MutableRecord = {
  record: RoutedWriteRecord;
  settled: RoutedWriteSettlement | undefined;
  resolve: (outcome: RoutedWriteSettlement) => void;
};

const DEFAULT_OPERATION_CAPACITY = 10_000;

/** Records are retained until the connector process ends, including after control-link replacement. */
export class InMemoryRoutedWriteResults implements RoutedWriteResults {
  readonly #records = new Map<string, MutableRecord>();
  readonly #capacity: number;

  public constructor(capacity = DEFAULT_OPERATION_CAPACITY) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError("operation capacity must be a positive integer");
    this.#capacity = capacity;
  }

  public begin(operationId: string, fingerprint: string, scope: string): Promise<BeginRoutedWrite> {
    const existing = this.#records.get(recordKey(operationId, scope));
    if (existing !== undefined) {
      return Promise.resolve(existing.record.fingerprint === fingerprint ? {kind: "replay", record: existing.record} : {kind: "conflict"});
    }
    if (this.#records.size >= this.#capacity) return Promise.resolve({kind: "capacity"});
    const result = Promise.withResolvers<RoutedWriteSettlement>();
    const record = Object.freeze({operationId, fingerprint, source: scope, result: result.promise});
    this.#records.set(recordKey(operationId, scope), {record, settled: undefined, resolve: result.resolve});
    return Promise.resolve({kind: "winner", record});
  }

  public settle(operationId: string, scope: string, outcome: RoutedWriteSettlement): Promise<RoutedWriteSettlement> {
    const entry = this.#records.get(recordKey(operationId, scope));
    if (entry === undefined) return Promise.reject(new Error("cannot settle an operation that was not reserved"));
    if (entry.settled === undefined) {
      const settled = structuredClone(outcome);
      freezeResult(settled);
      entry.settled = settled;
      entry.resolve(settled);
    }
    return Promise.resolve(entry.settled);
  }

  public lookup(operationId: string, scope: string): Promise<RoutedWriteRecord | undefined> {
    return Promise.resolve(this.#records.get(recordKey(operationId, scope))?.record);
  }
}

function freezeResult(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const child of Object.values(value)) freezeResult(child);
  Object.freeze(value);
}

export function corpusWriteFingerprint(payload: CorpusWriteActionPayload): string {
  const record = payload as unknown as Readonly<Record<string, unknown>>;
  // Added after records were stored: an absent one is left out, so a stored fingerprint still matches.
  const added = payload.kind === "update" ? ["expectedSha256", "allowWipe"].filter((field) => record[field] !== undefined) : [];
  const fields = [...fingerprintFields(payload.kind), ...added];
  const requested = fields.map((field) => [field, record[field] === undefined ? ["omitted"] : ["supplied", record[field]]]);
  return createHash("sha256").update(JSON.stringify([payload.kind, requested])).digest("hex");
}

export function publisherPayload(payload: CorpusWriteActionPayload): CorpusWriteActionPayload {
  const request = {...payload};
  if (request.kind !== "knowledge-record") delete request.operationId;
  delete request.memberNodeId;
  return request;
}

function fingerprintFields(kind: CorpusWriteActionPayload["kind"]): readonly string[] {
  switch (kind) {
    case "write": return ["relativePath", "content", "topics", "create", "status"];
    case "update": return ["relativePath", "mode", "content", "section", "topics", "create", "status", "clearStatus"];
    case "handoff-create": return ["relativePath", "content", "scope", "summary", "status"];
    case "topic-proposal": return ["slug", "title", "description", "seedDocs"];
    case "knowledge-record": return ["statement"];
  }
}

export function ambiguousCorpusWrite(operationId: string, cause?: string): CorpusWriteActionResult {
  const prefix = cause === undefined ? "" : `${cause}${cause.endsWith(".") ? " " : ". "}`;
  return {
    outcome: "delivery-unconfirmed", operationId,
    detail: `${prefix}The corpus write's delivery is unconfirmed. Check the document before using a new operation ID; a new ID can repeat the change. Retry this ID to retrieve its recorded result, including after a connector restart.`,
  };
}
