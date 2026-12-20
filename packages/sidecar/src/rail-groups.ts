import { fleetRailGroupsSnapshotSchema, RAIL_GROUP_NAME_MAX_LENGTH, type FleetRailGroupsSnapshotMessage } from "@cairn/contract";
import type { DatabaseSync } from "node:sqlite";

import { isLiveOperator } from "./access/index.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";

type Groups = FleetRailGroupsSnapshotMessage["groups"];

function readGroups(db: DatabaseSync): Groups {
  const row = db.prepare("SELECT record FROM rail_groups WHERE id = 1").get();
  return row === undefined ? [] : fleetRailGroupsSnapshotSchema.shape.groups.parse(JSON.parse(String(row.record)));
}

function writeGroups(db: DatabaseSync, groups: Groups): void {
  db.prepare("INSERT INTO rail_groups VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET record = excluded.record")
    .run(JSON.stringify(groups));
}

function validGroups(groups: Groups): boolean {
  const ids = new Set(groups.map(group => group.id));
  const members = groups.flatMap(group => group.memberIds);
  return ids.size === groups.length && new Set(members).size === members.length
    && groups.every(group => group.name.trim() === group.name
      && group.name.length > 0 && group.name.length <= RAIL_GROUP_NAME_MAX_LENGTH);
}

function importGroups(db: DatabaseSync, incoming: Groups): Groups {
  db.exec("BEGIN IMMEDIATE");
  try {
    const groups = readGroups(db);
    const ids = new Set(groups.map(group => group.id));
    const members = new Set(groups.flatMap(group => group.memberIds));
    const recordImport = db.prepare("INSERT INTO rail_group_imports VALUES (?) ON CONFLICT(id) DO NOTHING");
    for (const group of incoming) {
      if (recordImport.run(group.id).changes === 0 || ids.has(group.id)) continue;
      groups.push({ ...group, memberIds: group.memberIds.filter(memberId => !members.has(memberId)) });
    }
    writeGroups(db, groups);
    db.exec("COMMIT");
    return groups;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function createRailGroupsDisposition(openDatabase: () => DatabaseSync | undefined) {
  const subscribers = new Set<RouterHandlerContext>();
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
      let groups: Groups;
      if (operation.action === "replace") {
        groups = operation.groups;
        writeGroups(db, groups);
      } else {
        groups = operation.action === "import" ? importGroups(db, operation.groups) : readGroups(db);
      }
      subscribers.add(context);
      const snapshot = { type: "fleet.rail-groups.snapshot", groups } as const;
      context.send({ ...snapshot, requestId });
      if (operation.action !== "read") {
        for (const subscriber of subscribers) {
          if (subscriber !== context && isLiveOperator(subscriber)) subscriber.send(snapshot);
        }
      }
    },
  };
  return { disposition, disconnect: (context: RouterHandlerContext) => subscribers.delete(context) };
}
