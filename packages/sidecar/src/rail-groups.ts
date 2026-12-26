import {
  fleetRailGroupsSnapshotSchema, railMemberIds, railMemberName, railNameKey, RAIL_GROUP_NAME_MAX_LENGTH,
  validRailMemberOrder, withRailMemberIds, type FleetRailGroupsSnapshotMessage,
} from "@cairn/contract";
import type { DatabaseSync } from "node:sqlite";

import { isLiveOperator } from "./access/index.ts";
import type { FeedConsumer } from "./feed/index.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";

type Groups = FleetRailGroupsSnapshotMessage["groups"];

type Feed = Pick<FeedConsumer, "getRoster" | "absenceProvenFor" | "onRosterComplete">;
type Memory = Readonly<{
  id: string; node: string; name?: string | undefined;
  // A restart without a gap renames the old agent, which keeps running, and starts the new one under the old name.
  former?: string | undefined; replaced: readonly string[];
}>;
/** What the host remembers is keyed by member ID and never leaves the host. */
type Stored = Readonly<{ groups: Groups; memory: Map<string, Memory> }>;

// A page is minutes behind at most, so only the newest replaced IDs can still arrive from one.
const REPLACED_IDS_KEPT = 5;

function readStored(db: DatabaseSync): Stored {
  const row = db.prepare("SELECT record FROM rail_groups WHERE id = 1").get();
  if (row === undefined) return { groups: [], memory: new Map() };
  const record = JSON.parse(String(row.record)) as readonly { remembered?: readonly Memory[] }[];
  return {
    groups: fleetRailGroupsSnapshotSchema.shape.groups.parse(record),
    memory: new Map(record.flatMap(group => group.remembered ?? []).map(memory => [memory.id, memory])),
  };
}

function serialize({ groups, memory }: Stored): string {
  return JSON.stringify(groups.map(group => ({ ...group, remembered: group.memberIds.flatMap(id => memory.get(id) ?? []) })));
}

/** A page that has not seen a swap writes the old ID back; one that removes the agent sends neither ID. */
function followSuccessors(incoming: Groups, stored: Stored, feed: Feed): Groups {
  const current = new Set(stored.groups.flatMap(railMemberIds));
  const sent = new Set(incoming.flatMap(railMemberIds));
  const successors = new Map([...current].flatMap(id => (stored.memory.get(id)?.replaced ?? []).map(old => [old, id] as const)));
  const follow = (id: string) => {
    const successor = current.has(id) ? undefined : successors.get(id);
    if (successor === undefined) return id;
    if (sent.has(successor)) {
      const name = railMemberName(id);
      return name === undefined || feed.getRoster().some(({ nodeId, message }) =>
        nodeId === name.nodeId && message.agentName === name.name && !message.cairnAgentId
        && message.parentRef === undefined && message.parentLinksUnavailable !== true) ? id : undefined;
    }
    sent.add(successor);
    return successor;
  };
  return incoming.map(group => withRailMemberIds(group, railMemberIds(group).flatMap(id => follow(id) ?? [])));
}

/** A name on a machine belongs to the member that held it last, so every other member there gives it up. */
function releaseName(memory: Map<string, Memory>, holder: string, node: string, name: string): void {
  for (const other of memory.values()) {
    if (other.id === holder || other.node !== node || (other.name !== name && other.former !== name)) continue;
    memory.set(other.id, { ...other, name: other.name === name ? undefined : other.name,
      former: other.former === name ? undefined : other.former });
  }
}

/** Records each listed member's machine and name, then gives a free member's place to the agent now under its name. */
function followRoster({ groups, memory }: Stored, feed: Feed): Stored {
  const roster = feed.getRoster();
  const listed = new Map(roster.flatMap(({ nodeId, message }) =>
    message.cairnAgentIdStatus === "bound" && message.cairnAgentId
      ? [[message.cairnAgentId, { id: message.cairnAgentId, node: nodeId, name: message.agentName,
        topLevel: message.parentRef === undefined && message.parentLinksUnavailable !== true }] as const]
      : []));
  const members = new Set(groups.flatMap(railMemberIds));
  // Every member reads the old memory before any name is released, so rail order changes nothing.
  const seen = [...members].flatMap(id => {
    const agent = listed.get(id);
    if (agent?.name === undefined) return [];
    const known = memory.get(id);
    // A former name stays on the machine where it was held.
    const former = known?.node !== agent.node ? undefined
      : known.name === agent.name ? known.former : known.name ?? known.former;
    return [{ id, node: agent.node, name: agent.name, former, replaced: known?.replaced ?? [] }];
  });
  for (const next of seen) memory.set(next.id, next);
  for (const { id, node, name } of seen) releaseName(memory, id, node, name);
  const newcomers = [...listed.values()].filter(agent => agent.topLevel && !members.has(agent.id));
  const successors = new Map<string, string>();
  const waiting = new Set(newcomers);
  // Every current name is matched before any former one, so row order never decides who gets a place.
  for (const claim of ["name", "former"] as const) {
    for (const newcomer of waiting) {
      const { id, node, name } = newcomer;
      if (name === undefined || newcomers.some(other => other.id !== id && other.node === node && other.name === name)) continue;
      const namedKey = railNameKey(node, name);
      const namedMember = claim === "name" && members.has(namedKey) ? { id: namedKey, replaced: [] } : undefined;
      if (namedMember !== undefined && (!feed.absenceProvenFor(node) || roster.filter(({ nodeId, message }) =>
        nodeId === node && message.agentName === name).length !== 1)) continue;
      const match = namedMember ?? [...members].flatMap(member => memory.get(member) ?? []).find(known => {
        if (known.node !== node || known[claim] !== name) return false;
        const holder = listed.get(known.id);
        if (holder === undefined) return feed.absenceProvenFor(node);
        return holder.name !== undefined && holder.name !== name;
      });
      if (match === undefined) continue;
      successors.set(match.id, id);
      members.delete(match.id);
      waiting.delete(newcomer);
      memory.set(id, { id, node, name, replaced: [match.id, ...match.replaced].slice(0, REPLACED_IDS_KEPT) });
    }
  }
  return { memory, groups: groups.map(group => withRailMemberIds(group, railMemberIds(group).map(id => successors.get(id) ?? id))) };
}

/**
 * Every write of the record goes through here. It reads, changes and writes without yielding, inside one
 * transaction, so a list and a page's write cannot overwrite each other.
 */
function updateStored(db: DatabaseSync, feed: Feed, change: (stored: Stored) => Stored): { groups: Groups; changed: boolean } {
  db.exec("BEGIN IMMEDIATE");
  try {
    const stored = readStored(db);
    const before = serialize(stored);
    const groupsBefore = JSON.stringify(stored.groups);
    const next = followRoster(change(stored), feed);
    const record = serialize(next);
    if (record !== before) {
      db.prepare("INSERT INTO rail_groups VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET record = excluded.record").run(record);
    }
    db.exec("COMMIT");
    return { groups: next.groups, changed: JSON.stringify(next.groups) !== groupsBefore };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function validGroups(groups: Groups): boolean {
  const ids = new Set(groups.map(group => group.id));
  const members = groups.flatMap(railMemberIds);
  return ids.size === groups.length && new Set(members).size === members.length
    && groups.every(group => validRailMemberOrder(group) && group.name.trim() === group.name
      && group.name.length > 0 && group.name.length <= RAIL_GROUP_NAME_MAX_LENGTH);
}

function importGroups(db: DatabaseSync, { groups: kept, memory }: Stored, incoming: Groups): Stored {
  const groups = [...kept];
  const ids = new Set(groups.map(group => group.id));
  const members = new Set(groups.flatMap(railMemberIds));
  const recordImport = db.prepare("INSERT INTO rail_group_imports VALUES (?) ON CONFLICT(id) DO NOTHING");
  for (const group of incoming) {
    if (recordImport.run(group.id).changes === 0 || ids.has(group.id)) continue;
    groups.push(withRailMemberIds(group, railMemberIds(group).filter(memberId => !members.has(memberId))));
  }
  return { groups, memory };
}

export function createRailGroupsDisposition(
  openDatabase: () => DatabaseSync | undefined, feed: Feed, hosted: boolean, onError: (message: string) => void,
) {
  const subscribers = new Set<RouterHandlerContext>();
  const publish = (groups: Groups, except?: RouterHandlerContext) => {
    for (const subscriber of subscribers) {
      if (subscriber !== except && isLiveOperator(subscriber)) subscriber.send({ type: "fleet.rail-groups.snapshot", groups });
    }
  };
  // A host with no uplink serves no groups, and following would create its ask store.
  if (hosted) feed.onRosterComplete(() => {
    try {
      const db = openDatabase();
      if (db === undefined) return;
      const { groups, changed } = updateStored(db, feed, stored => stored);
      if (changed) publish(groups);
    } catch (error) {
      onError(`Rail groups did not follow the agent list: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  const disposition: RouterDispositionTable["fleet.rail-groups.request"] = {
    kind: "handler",
    handle({ requestId, operation }, context) {
      const db = isLiveOperator(context) ? openDatabase() : undefined;
      if (db === undefined) {
        context.send({ type: "error", requestId, code: "unauthorized", message: "Groups unavailable" });
        return;
      }
      if (operation.action !== "read" && !validGroups(operation.groups)) {
        context.send({ type: "error", requestId, code: "validation-failed", message: "Invalid groups" });
        return;
      }
      const groups = operation.action === "read" ? readStored(db).groups : updateStored(db, feed, stored =>
        operation.action === "replace"
          ? { groups: followSuccessors(operation.groups, stored, feed), memory: stored.memory }
          : importGroups(db, stored, operation.groups)).groups;
      subscribers.add(context);
      context.send({ type: "fleet.rail-groups.snapshot", groups, requestId });
      if (operation.action !== "read") publish(groups, context);
    },
  };
  return { disposition, disconnect: (context: RouterHandlerContext) => subscribers.delete(context) };
}
