import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  fleetParentRefFromWire, fleetParentRefKey, workflowChangeProblem,
  type WorkflowChange, type WorkflowChangeRequestMessage, type WorkflowChangeResultMessage,
} from "@cairn/contract";
import { inTransaction, openWalStore } from "./director-inbox.ts";
import type { FeedConsumer } from "./feed/index.ts";
import { isCurrentLane } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { displayNameOf, type AgentRoleRef, type SenderIdentityStore } from "./sender-identity.ts";

type Operation = WorkflowChangeRequestMessage["operation"];
type Result = WorkflowChangeResultMessage["result"];
type Summary = Extract<Result, { kind: "saved" }>["change"];
type Refusal = Extract<Result, { kind: "error" }>;
type Handler = Extract<RouterDispositionTable["workflow-change.request"], { kind: "handler" }>;
export type StoredWorkflowChange = WorkflowChange & Readonly<{
  id: string; version: number; state: "open" | "withdrawn"; updatedAt: string; ownerName?: string | undefined;
}>;
type Options = {
  path: string;
  hosted: boolean;
  feed: Pick<FeedConsumer, "getRoster">;
  identities: SenderIdentityStore;
  onError(error: unknown): void;
  now?: () => Date;
};

const schema = `
  CREATE TABLE IF NOT EXISTS changes (
    id TEXT NOT NULL UNIQUE,
    owner TEXT NOT NULL,
    record TEXT NOT NULL,
    repository TEXT GENERATED ALWAYS AS (json_extract(record, '$.repository')) VIRTUAL,
    branch TEXT GENERATED ALWAYS AS (json_extract(record, '$.branch')) VIRTUAL,
    state TEXT GENERATED ALWAYS AS (json_extract(record, '$.state')) VIRTUAL
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS changes_open ON changes (repository, branch) WHERE state = 'open';
`;
const refuse = (code: Refusal["code"], detail: string): Refusal => ({ kind: "error", code, detail });
const refKey = (ref: AgentRoleRef) => fleetParentRefKey(fleetParentRefFromWire(ref));
const parse = (record: unknown) => JSON.parse(String(record)) as StoredWorkflowChange;
const summary = ({ id, version, repository, branch, title, files, state, updatedAt }: StoredWorkflowChange): Summary =>
  ({ id, version, repository, branch, title, files: files.map(({ path, change }) => ({ path, change })), state, updatedAt });

type Owner = Readonly<{ keys: readonly string[]; name: string | undefined }>;

function send(db: DatabaseSync, operation: Extract<Operation, { action: "send" }>, owner: Owner, now: Date): Result {
  const { repository, branch, head, title, ticket, reason, files } = operation;
  const change: WorkflowChange = { repository, branch, head, title, ticket, reason, files };
  const problem = workflowChangeProblem(change);
  if (problem !== undefined) return refuse("invalid", problem);
  return inTransaction(db, () => {
    const row = db.prepare("SELECT owner, record FROM changes WHERE repository = ? AND branch = ? AND state = 'open'")
      .get(change.repository, change.branch);
    const before = row === undefined ? undefined : parse(row.record);
    if (row !== undefined && !owner.keys.includes(String(row.owner))) {
      return refuse("unauthorized", `${before?.ownerName ?? "Another agent"} has an open change for this branch`);
    }
    const saved: StoredWorkflowChange = { ...change, id: before?.id ?? randomUUID(), version: (before?.version ?? 0) + 1,
      state: "open", updatedAt: now.toISOString(), ownerName: owner.name };
    db.prepare("INSERT INTO changes (id, owner, record) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, record = excluded.record")
      .run(saved.id, owner.keys[0]!, JSON.stringify(saved));
    return { kind: "saved", change: summary(saved) };
  });
}

function withdraw(db: DatabaseSync, id: string, owner: Owner, now: Date): Result {
  return inTransaction(db, () => {
    const row = db.prepare("SELECT record FROM changes WHERE id = ? AND owner IN (SELECT value FROM json_each(?))")
      .get(id, JSON.stringify(owner.keys));
    if (row === undefined) return refuse("not-found", "You have no change with that ID");
    const before = parse(row.record);
    if (before.state === "withdrawn") return { kind: "saved", change: summary(before) };
    const gone: StoredWorkflowChange = { ...before, state: "withdrawn", updatedAt: now.toISOString(),
      files: before.files.map(({ path, change }) => ({ path, change })) };
    db.prepare("UPDATE changes SET record = ? WHERE id = ?").run(JSON.stringify(gone), id);
    return { kind: "saved", change: summary(gone) };
  });
}

export function workflowChangeDisposition(options: Options): Handler & {
  /** The open change with all its bytes, only while it is still at that version. */
  read(id: string, version: number): StoredWorkflowChange | undefined;
  listOpen(): readonly StoredWorkflowChange[];
  close(): void;
} {
  let db: DatabaseSync | undefined;
  let closed = !options.hosted;
  const now = options.now ?? (() => new Date());
  const store = () => db ??= openWalStore(options.path, "workflow changes", schema);
  const listOpen = () => closed ? [] : store().prepare("SELECT record FROM changes WHERE state = 'open' ORDER BY rowid")
    .all().map(row => parse(row.record));

  function dispatch(operation: Operation, node: string, paneId: string): Result {
    const roster = options.feed.getRoster({ completedOnly: true });
    // The machine is proven by its credential; the pane is only stated by the caller.
    const caller = options.identities.resolvePaneIdentity(node, paneId, roster);
    if (caller === undefined) return refuse("not-found", "Agent pane unavailable");
    const alternate = options.identities.alternateRef(caller.ref, roster);
    const message = roster.find(entry => entry.nodeId === node && entry.message.paneId === paneId)?.message;
    const owner: Owner = { keys: [refKey(caller.ref), ...(alternate === undefined ? [] : [refKey(alternate)])],
      name: message === undefined ? undefined : displayNameOf(message) };
    if (operation.action === "send") return send(store(), operation, owner, now());
    if (operation.action === "withdraw") return withdraw(store(), operation.id, owner, now());
    const rows = store().prepare("SELECT record FROM changes WHERE owner IN (SELECT value FROM json_each(?)) ORDER BY rowid")
      .all(JSON.stringify(owner.keys));
    return { kind: "list", changes: rows.map(row => summary(parse(row.record))) };
  }

  return {
    kind: "handler",
    handle({ requestId, operation, paneId }, context: RouterHandlerContext) {
      let result: Result;
      try {
        result = closed ? refuse("unavailable", "Workflow changes unavailable")
          : context.laneNodeId === undefined || !isCurrentLane(context) ? refuse("unauthenticated", "Current lane credential required")
          : dispatch(operation, context.laneNodeId, paneId);
      } catch (error) {
        options.onError(error);
        result = refuse("unavailable", "Workflow changes unavailable");
      }
      context.send({ type: "workflow-change.result", requestId, result });
    },
    read(id, version) {
      return listOpen().find(change => change.id === id && change.version === version);
    },
    listOpen,
    close() { closed = true; db?.close(); db = undefined; },
  };
}
