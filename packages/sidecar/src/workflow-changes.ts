import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  fleetParentRefFromWire, fleetParentRefKey, workflowChangeProblem,
  type StoredWorkflowChange, type WorkflowChange, type WorkflowChangeRequestMessage, type WorkflowChangeResultMessage,
} from "@cairn/contract";
import { inTransaction, openWalStore } from "./director-inbox.ts";
import type { FeedConsumer } from "./feed/index.ts";
import { isCurrentLane } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { displayNameOf, type AgentRoleRef, type SenderIdentityStore } from "./sender-identity.ts";
import { isSending, PRESS_SCHEMA } from "./workflow-press-store.ts";

type Operation = WorkflowChangeRequestMessage["operation"];
type Result = WorkflowChangeResultMessage["result"];
type Summary = Extract<Result, { kind: "saved" }>["change"];
type Refusal = Extract<Result, { kind: "error" }>;
type Handler = Extract<RouterDispositionTable["workflow-change.request"], { kind: "handler" }>;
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
  CREATE UNIQUE INDEX IF NOT EXISTS changes_open ON changes (owner, repository, branch) WHERE state = 'open';
  ${PRESS_SCHEMA}
`;
const SENDING = "This change is being sent";
const refuse = (code: Refusal["code"], detail: string): Refusal => ({ kind: "error", code, detail });
const refKey = (ref: AgentRoleRef) => fleetParentRefKey(fleetParentRefFromWire(ref));
const parse = (record: unknown) => JSON.parse(String(record)) as StoredWorkflowChange;
const summary = ({ id, version, repository, branch, title, files, state, updatedAt }: StoredWorkflowChange): Summary =>
  ({ id, version, repository, branch, title, files: files.map(({ path, change }) => ({ path, change })), state, updatedAt });

/** What was handed in, in the form it has once stored. */
const contentOf = ({ repository, branch, head, title, ticket, reason, files }: WorkflowChange): unknown =>
  JSON.parse(JSON.stringify({ repository, branch, head, title, ticket, reason, files }));

type Owner = Readonly<{ keys: readonly string[]; name: string | undefined }>;

function send(db: DatabaseSync, operation: Extract<Operation, { action: "send" }>, owner: Owner, now: Date): Result {
  const { repository, branch, head, title, ticket, reason, files } = operation;
  const change: WorkflowChange = { repository, branch, head, title, ticket, reason, files };
  const problem = workflowChangeProblem(change);
  if (problem !== undefined) return refuse("invalid", problem);
  return inTransaction(db, () => {
    // The row under the first key goes first: moving another one there would trip the index.
    const row = db.prepare("SELECT record FROM changes WHERE repository = ? AND branch = ? AND state = 'open' "
      + "AND owner IN (SELECT value FROM json_each(?)) ORDER BY owner = ? DESC")
      .get(change.repository, change.branch, JSON.stringify(owner.keys), owner.keys[0]!);
    const before = row === undefined ? undefined : parse(row.record);
    if (before !== undefined && isSending(db, before.id)) return refuse("unavailable", SENDING);
    // A repeat after a lost answer must not outdate the version on the operator's open page.
    if (before !== undefined && isDeepStrictEqual(contentOf(before), contentOf(change))) return { kind: "saved", change: summary(before) };
    const saved: StoredWorkflowChange = { ...change, id: before?.id ?? randomUUID(), version: (before?.version ?? 0) + 1,
      state: "open", updatedAt: now.toISOString(), ownerName: owner.name };
    db.prepare("INSERT INTO changes (id, owner, record) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, record = excluded.record")
      .run(saved.id, owner.keys[0]!, JSON.stringify(saved));
    return { kind: "saved", change: summary(saved) };
  });
}

/** The bytes go with the change; only its names are kept. */
function markWithdrawn(db: DatabaseSync, before: StoredWorkflowChange, now: Date): StoredWorkflowChange {
  const gone: StoredWorkflowChange = { ...before, state: "withdrawn", updatedAt: now.toISOString(),
    files: before.files.map(({ path, change }) => ({ path, change })) };
  db.prepare("UPDATE changes SET record = ? WHERE id = ?").run(JSON.stringify(gone), before.id);
  return gone;
}

function withdraw(db: DatabaseSync, id: string, owner: Owner, now: Date): Result {
  return inTransaction(db, () => {
    const row = db.prepare("SELECT record FROM changes WHERE id = ? AND owner IN (SELECT value FROM json_each(?))")
      .get(id, JSON.stringify(owner.keys));
    if (row === undefined) return refuse("not-found", "You have no change with that ID");
    const before = parse(row.record);
    if (isSending(db, id)) return refuse("unavailable", SENDING);
    if (before.state !== "open") return { kind: "saved", change: summary(before) };
    return { kind: "saved", change: summary(markWithdrawn(db, before, now)) };
  });
}

export function workflowChangeDisposition(options: Options): Handler & {
  /** The open change with all its bytes, only while it is still at that version. */
  read(id: string, version: number): StoredWorkflowChange | undefined;
  listOpen(): readonly StoredWorkflowChange[];
  /** Open or sent: what the operator can still look at. */
  shown(id: string, version: number): StoredWorkflowChange | undefined;
  listSent(): readonly StoredWorkflowChange[];
  markSent(id: string, version: number): void;
  isSending(id: string): boolean;
  database(): DatabaseSync | undefined;
  /** The operator's withdrawal of the version they were shown, whoever handed it in. */
  discard(id: string, version: number): boolean;
  close(): void;
} {
  let db: DatabaseSync | undefined;
  let closed = !options.hosted;
  const now = options.now ?? (() => new Date());
  const store = () => db ??= openWalStore(options.path, "workflow changes", schema);
  const list = (state: StoredWorkflowChange["state"]) => closed ? [] : store().prepare("SELECT record FROM changes WHERE state = ? ORDER BY rowid")
    .all(state).map(row => parse(row.record));
  const listOpen = () => list("open");
  const at = (changes: readonly StoredWorkflowChange[], id: string, version: number) =>
    changes.find(change => change.id === id && change.version === version);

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
    read: (id, version) => at(listOpen(), id, version),
    listOpen,
    shown: (id, version) => at(listOpen(), id, version) ?? at(list("sent"), id, version),
    listSent: () => list("sent"),
    markSent(id, version) {
      const change = at(listOpen(), id, version);
      if (change === undefined) return;
      const gone: StoredWorkflowChange = { ...change, state: "sent", updatedAt: now().toISOString() };
      store().prepare("UPDATE changes SET record = ? WHERE id = ?").run(JSON.stringify(gone), id);
    },
    isSending: id => !closed && isSending(store(), id),
    database: () => closed ? undefined : store(),
    discard(id, version) {
      if (closed) return false;
      return inTransaction(store(), () => {
        const before = isSending(store(), id) ? undefined : at(listOpen(), id, version);
        if (before !== undefined) markWithdrawn(store(), before, now());
        return before !== undefined;
      });
    },
    close() { closed = true; db?.close(); db = undefined; },
  };
}
