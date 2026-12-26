import {
  fleetRailGroupsSnapshotSchema, railMemberIds, railMemberName, railNameKey, RAIL_GROUP_NAME_MAX_LENGTH,
  validRailMemberOrder, withRailMemberIds, type FleetRailGroupsSnapshotMessage,
} from "@cairn/contract";
import type { DatabaseSync } from "node:sqlite";

import { isLiveOperator } from "./access/index.ts";
import type { FeedConsumer } from "./feed/index.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";

type Groups = FleetRailGroupsSnapshotMessage["groups"];

type Feed = Pick<FeedConsumer, "getRoster" | "absenceProvenFor" | "onRosterComplete" | "laneCountInventory">;
type Memory = Readonly<{
  id: string; node: string; name?: string | undefined;
  // A restart without a gap renames the old agent, which keeps running, and starts the new one under the old name.
  former?: string | undefined; replaced: readonly string[]; fromName?: true;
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
function followSuccessors(incoming: Groups, stored: Stored): Groups {
  const current = new Set(stored.groups.flatMap(railMemberIds));
  const sent = new Set(incoming.flatMap(railMemberIds));
  const successors = new Map([...current].flatMap(id => (stored.memory.get(id)?.replaced ?? []).map(old => [old, id] as const)));
  const follow = (id: string) => {
    const successor = current.has(id) ? undefined : successors.get(id);
    if (successor === undefined || sent.has(successor)) return id;
    sent.add(successor);
    return successor;
  };
  return incoming.map(group => withRailMemberIds(group, railMemberIds(group).map(follow)));
}

/** A name on a machine belongs to the member that held it last, so every other member there gives it up. */
function releaseName(memory: Map<string, Memory>, holder: string, node: string, name: string): void {
  for (const other of memory.values()) {
    if (other.id === holder || other.node !== node || (other.name !== name && other.former !== name)) continue;
    memory.set(other.id, { ...other, name: other.name === name ? undefined : other.name,
      former: other.former === name ? undefined : other.former });
  }
}

type NameOwner = { occurrence: string; session: string };
type NameMemory = {
  owners: Map<string, NameOwner>;
  lastIds: Map<string, string>;
};

function groupSeats(groups: Groups): ReadonlyMap<string, string> {
  return new Map(groups.flatMap(group => railMemberIds(group).map(id => [id, group.id] as const)));
}

/** A move or removal carries both keys of the occurrence in one write.
 * Only the host can turn its saved name into an ID.
 */
function replaceGroups(incoming: Groups, stored: Stored, feed: Feed, names: NameMemory): Groups {
  const roster = feed.getRoster({ completedOnly: true });
  const groups = followSuccessors(incoming, stored);
  const before = groupSeats(stored.groups);
  const after = groupSeats(groups);
  const remove = new Set<string>();
  for (const { nodeId, message } of roster) {
    if (!message.agentName || message.parentRef !== undefined || message.parentLinksUnavailable === true) continue;
    const name = railNameKey(nodeId, message.agentName);
    const id = message.cairnAgentId ?? names.lastIds.get(message.occurrenceId);
    const movedName = after.has(name) && before.get(name) !== after.get(name);
    if (movedName && !message.cairnAgentId) {
      const matching = roster.filter(entry => entry.nodeId === nodeId && entry.message.agentName === message.agentName);
      if (matching.length !== 1) continue;
      if (id !== undefined) remove.add(id);
    } else if (id !== undefined && before.get(id) !== after.get(id)) {
      remove.add(name);
      names.owners.delete(name);
    }
  }
  return groups.map(group => withRailMemberIds(group, railMemberIds(group).filter(key => !remove.has(key))));
}

function followNameChange(
  key: string, nodeId: string, renamed: string | undefined, owner: NameOwner,
  owners: NameMemory["owners"], seats: ReadonlyMap<string, string>, claimed: Set<string>, followed: Map<string, string | null>,
): void {
  const next = renamed ? railNameKey(nodeId, renamed) : null;
  const available = next !== null && !seats.has(next) && !claimed.has(next);
  if (available) {
    claimed.add(next);
    owners.set(next, owner);
  }
  followed.set(key, available ? next : null);
  owners.delete(key);
}

function bindNamedMember(
  key: string, message: ReturnType<Feed["getRoster"]>[number]["message"], nodeId: string, session: string | null | undefined,
  owner: NameOwner | undefined, names: NameMemory, memory: Map<string, Memory>, seats: ReadonlyMap<string, string>,
): string | null | undefined {
  if (message.parentRef !== undefined || message.parentLinksUnavailable === true) return undefined;
  const id = message.cairnAgentId;
  if (!id) {
    if (session != null) names.owners.set(key, { occurrence: message.occurrenceId, session });
    return undefined;
  }
  if (owner === undefined || message.cairnAgentIdStatus !== "bound") return undefined;
  if (seats.has(id)) return null;
  memory.set(id, { id, node: nodeId, replaced: [], fromName: true });
  return id;
}

function rememberRosterIds(roster: ReturnType<Feed["getRoster"]>, names: NameMemory): void {
  const active = new Map(roster.map(({ message }) => [message.occurrenceId, message]));
  for (const [occurrence] of names.lastIds) {
    if (!active.has(occurrence)) names.lastIds.delete(occurrence);
  }
  for (const { message } of roster) {
    if (message.cairnAgentIdStatus === "bound" && message.cairnAgentId) names.lastIds.set(message.occurrenceId, message.cairnAgentId);
  }
}

function followNamedMembers(groups: Groups, memory: Map<string, Memory>, feed: Feed, names: NameMemory): Groups {
  const roster = feed.getRoster();
  rememberRosterIds(roster, names);
  const seats = groupSeats(groups);
  names.owners = new Map([...names.owners].filter(([key]) => seats.has(key)));
  const followed = new Map<string, string | null>();
  const claimed = new Set<string>();
  const sessions = new Map(feed.laneCountInventory().map(node => [node.nodeId, node.sessionId]));
  for (const key of seats.keys()) {
    const name = railMemberName(key);
    if (name === undefined) continue;
    if (!feed.absenceProvenFor(name.nodeId)) {
      names.owners.delete(key);
      continue;
    }
    const matches = roster.filter(({ nodeId, message }) => nodeId === name.nodeId && message.agentName === name.name);
    const session = sessions.get(name.nodeId);
    const remembered = names.owners.get(key);
    const owner = session != null && remembered?.session === session ? remembered : undefined;
    if (owner === undefined) names.owners.delete(key);
    const match = owner === undefined ? matches[0] : roster.find(({ nodeId, message }) =>
      nodeId === name.nodeId && message.occurrenceId === owner.occurrence);
    if (owner !== undefined && match?.message.agentName !== name.name) {
      followNameChange(key, name.nodeId, match?.message.agentName, owner, names.owners, seats, claimed, followed);
      continue;
    }
    if (matches.length !== 1 || match === undefined) continue;
    const next = bindNamedMember(key, match.message, name.nodeId, session, owner, names, memory, seats);
    if (next !== undefined) followed.set(key, next);
  }
  return groups.map(group => withRailMemberIds(group, railMemberIds(group).flatMap(key => {
    const next = followed.get(key);
    return next === null ? [] : [next ?? key];
  })));
}

/** Records each listed member's machine and name, then gives a free member's place to the agent now under its name. */
function followRoster(stored: Stored, feed: Feed, names: NameMemory): Stored {
  const { memory } = stored;
  const groups = followNamedMembers(stored.groups, memory, feed, names);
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
    return [{ ...known, id, node: agent.node, name: agent.name, former, replaced: known?.replaced ?? [] }];
  });
  for (const next of seen) memory.set(next.id, next);
  for (const { id, node, name } of seen) releaseName(memory, id, node, name);
  const newcomers = [...listed.values()].filter(agent => agent.topLevel && !members.has(agent.id));
  const stillListed = new Set(roster.flatMap(({ message }) => names.lastIds.get(message.occurrenceId) ?? []));
  const successors = new Map<string, string>();
  const waiting = new Set(newcomers);
  // Every current name is matched before any former one, so row order never decides who gets a place.
  for (const claim of ["name", "former"] as const) {
    for (const newcomer of waiting) {
      const { id, node, name } = newcomer;
      if (name === undefined || newcomers.some(other => other.id !== id && other.node === node && other.name === name)) continue;
      const match = [...members].flatMap(member => memory.get(member) ?? []).find(known => {
        if (known.fromName || known.node !== node || known[claim] !== name) return false;
        const holder = listed.get(known.id);
        if (holder === undefined) return !stillListed.has(known.id) && feed.absenceProvenFor(node);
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
function updateStored(db: DatabaseSync, feed: Feed, names: NameMemory, change: (stored: Stored, draft: NameMemory) => Stored): { groups: Groups; changed: boolean } {
  db.exec("BEGIN IMMEDIATE");
  try {
    const stored = readStored(db);
    const before = serialize(stored);
    const groupsBefore = JSON.stringify(stored.groups);
    const draft = { owners: new Map(names.owners), lastIds: new Map(names.lastIds) };
    const next = followRoster(change(stored, draft), feed, draft);
    const record = serialize(next);
    if (record !== before) {
      db.prepare("INSERT INTO rail_groups VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET record = excluded.record").run(record);
    }
    db.exec("COMMIT");
    names.owners = draft.owners;
    names.lastIds = draft.lastIds;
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
  const names: NameMemory = { owners: new Map(), lastIds: new Map() };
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
      const { groups, changed } = updateStored(db, feed, names, stored => stored);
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
      const groups = operation.action === "read" ? readStored(db).groups : updateStored(db, feed, names, (stored, draft) =>
        operation.action === "replace"
          ? { groups: replaceGroups(operation.groups, stored, feed, draft), memory: stored.memory }
          : importGroups(db, stored, operation.groups)).groups;
      subscribers.add(context);
      context.send({ type: "fleet.rail-groups.snapshot", groups, requestId });
      if (operation.action !== "read") publish(groups, context);
    },
  };
  return { disposition, disconnect: (context: RouterHandlerContext) => subscribers.delete(context) };
}
