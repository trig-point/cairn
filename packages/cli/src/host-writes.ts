import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DIRECTOR_RESET_NOTICE_SENDER } from "@cairn/contract";
import { parseRevocationDocument } from "@cairn/contract/fleet-revocation";
import { existingDatabaseUri, hasHostInboxTables, mergeRestoredInboxNotices, openInbox, purgeExpiredInboxRows } from "@cairn/sidecar";

type Json = Record<string, unknown>;
const SIDES = ["main", "saved"] as const;

/** The state of a delivery, which each start settles. The answer itself, and a person's retry (`updatedAt`), count. */
const DELIVERY = ["delivery", "deliveryReason", "deliveryPane", "deliveryAgent", "deliveryCheckedAt", "deliveryInputLine", "retryableDelivery"];
/** `owner` follows the sender's credential; the rest is the receipt that the host saves for an approved review. */
const ASK_FIELDS = [...DELIVERY, "owner", "reviewOwner", "reviewReceipt", "reviewWriteStarted", "reviewClaimConflict"];

const without = (record: Json, fields: readonly string[]): Json => Object.fromEntries(Object.entries(record).filter(([name]) => !fields.includes(name)));
/** The host writes a record's fields back in the order of its schema. */
export const inOrder = (value: unknown): string => JSON.stringify(value, (_name, each: unknown) =>
  each === null || typeof each !== "object" || Array.isArray(each) ? each : Object.fromEntries(Object.entries(each).sort(([left], [right]) => left < right ? -1 : 1)));

/** An ask that the sidecar posted itself (insertHostAsk in operator-asks.ts); a posted one hashes a list. */
const postedByHost = ({ startup, command, body, postHash }: Json): boolean =>
  startup !== undefined || postHash === createHash("sha256").update(JSON.stringify(command ?? body) ?? "").digest("hex");

type Group = Json & { memberIds: readonly string[]; remembered?: readonly { id: string; replaced: readonly string[] }[] };

function leaveOutOfAsks(database: DatabaseSync): void {
  for (const side of SIDES) {
    for (const { id, record } of database.prepare(`SELECT id, record FROM ${side}.asks`).all()) {
      const ask = JSON.parse(String(record)) as Json;
      if (postedByHost(ask) && ask.answer === null) database.prepare(`DELETE FROM ${side}.asks WHERE id = ?`).run(id!);
      else {
        const director = ask.directorDelivery as Json | undefined;
        database.prepare(`UPDATE ${side}.asks SET record = ? WHERE id = ?`)
          .run(inOrder({ ...without(ask, ASK_FIELDS), ...director === undefined ? {} : { directorDelivery: without(director, DELIVERY) } }), id!);
      }
    }
  }
  // An agent that started again has a new ID. The host puts it in the old one's place and remembers which it replaced.
  const [live, saved] = SIDES.map((side) => JSON.parse(String(database.prepare(`SELECT record FROM ${side}.rail_groups WHERE id = 1`).get()?.record ?? "[]")) as Group[]);
  const before = new Set(saved!.flatMap(({ memberIds }) => memberIds));
  const replaced = new Map(live!.flatMap(({ remembered = [] }) => remembered.map((memory) => [memory.id, memory.replaced] as const)));
  const asSaved = (id: string): string => before.has(id) ? id : replaced.get(id)?.find((old) => before.has(old)) ?? id;
  for (const [side, groups] of [["main", live!.map((group) => ({ ...group, memberIds: group.memberIds.map(asSaved) }))], ["saved", saved!]] as const) {
    database.prepare(`UPDATE ${side}.rail_groups SET record = ? WHERE id = 1`).run(inOrder(groups.map((group) => without(group, ["remembered"]))));
  }
}

function leaveOutOfInbox(database: DatabaseSync): void {
  const now = new Date();
  purgeExpiredInboxRows(database, now);
  purgeExpiredInboxRows(database, now, "saved");
  for (const side of SIDES) {
    // Pending host notices are automatic. An acknowledgement is an agent write and stays in the comparison.
    database.exec(`DELETE FROM ${side}.inbox_entries WHERE json_extract(record, '$.source') = 'host' AND acked_at IS NULL`);
    database.prepare(`DELETE FROM ${side}.entries WHERE unread = 1 AND json_extract(record, '$.body.kind') = 'message'
      AND json_extract(record, '$.sender.kind') = 'cairn' AND json_extract(record, '$.sender.value') = ?`).run(DIRECTOR_RESET_NOTICE_SENDER);
    database.exec(`WITH RECURSIVE owners(key) AS MATERIALIZED (
      SELECT director FROM ${side}.entries UNION SELECT director FROM ${side}.snapshots
      UNION SELECT recipient FROM ${side}.inbox_entries UNION SELECT sender FROM ${side}.inbox_receipts
      UNION SELECT alias FROM ${side}.aliases JOIN owners ON director = key
      UNION SELECT director FROM ${side}.aliases JOIN owners ON alias = key
    ) DELETE FROM ${side}.aliases WHERE director NOT IN (SELECT key FROM owners) AND alias NOT IN (SELECT key FROM owners)`);
  }
}

/** Install the saved mail, keeping retention and removing saved pending notices already gone from the live inbox. */
export function prepareRestoredInbox(stagedPath: string, live: DatabaseSync | undefined): void {
  const liveNotices = live !== undefined && hasHostInboxTables(live);
  let staged = new DatabaseSync(existingDatabaseUri(stagedPath, "rw"));
  try {
    if (!hasHostInboxTables(staged)) {
      if (!liveNotices || live.prepare("SELECT 1 FROM inbox_notices LIMIT 1").get() === undefined) return;
      const upgraded = openInbox(stagedPath);
      staged.close();
      staged = upgraded;
    }
    staged.exec("BEGIN IMMEDIATE");
    if (liveNotices) {
      const pending = live.prepare("SELECT 1 FROM inbox_entries WHERE id = ? AND acked_at IS NULL");
      const remove = staged.prepare("DELETE FROM inbox_entries WHERE id = ?");
      for (const { id } of staged.prepare("SELECT id FROM inbox_entries WHERE acked_at IS NULL AND json_extract(record, '$.source') = 'host'").all()) {
        if (typeof id === "string" && pending.get(id) === undefined) remove.run(id);
      }
      mergeRestoredInboxNotices(staged, live);
    }
    purgeExpiredInboxRows(staged, new Date());
    staged.exec("COMMIT");
  } finally { staged.close(); }
}

/** The generation of each machine at the save. A set of `cairn tracked-work backup` holds no registry. */
function savedGenerations(folder: string): string {
  const path = join(folder, "fleet-registry");
  const admitted = existsSync(path) ? parseRevocationDocument(readFileSync(path, "utf8")).admitted : [];
  return JSON.stringify(Object.fromEntries(admitted.map(({ nodeId, credentialGeneration }) => [nodeId, credentialGeneration])));
}

/**
 * Of a launch only its Release counts. It ends one that held its place with an unconfirmed start, whether or not the place gets
 * free; a pending one becomes unconfirmed at the next start. While a lane is open, its own row says so. It also frees the place
 * of one that ended under an older generation of its machine, which the host never does.
 */
function leaveOutOfLaunches(database: DatabaseSync, folder: string): void {
  database.prepare(`DELETE FROM saved.launches WHERE NOT (held = 1 AND (
      ((phase = 'uncertain' OR (phase = 'pending' AND armed = 1))
        AND id NOT IN (SELECT json_extract(state, '$.id') FROM saved.lane_attempts WHERE json_extract(state, '$.phase') <> 'done')
        AND id NOT IN (SELECT id FROM main.launches WHERE phase <> 'ended'))
      OR (phase = 'ended' AND generation <> (SELECT value FROM json_each(?) WHERE key = node_id)
        AND id NOT IN (SELECT id FROM main.launches WHERE held = 1))))`).run(savedGenerations(folder));
  database.exec("DELETE FROM main.launches");
}

/** Why the host keeps a project on its own when its initiative drops it (#leaveInitiative in tracked-work-store.ts). */
const KEPT_BY_HOST = `(orchestrator_name IS NOT NULL OR keel_source IS NOT NULL OR version > 1 OR item_id IN (
    SELECT value FROM json_each((SELECT iif(json_valid(projects), projects, '[]') FROM saved.board_settings ORDER BY sequence DESC LIMIT 1))))`;
/**
 * Each read of an initiative adds its projects and drops them again. One that the host has a reason to keep stays in the
 * comparison, so its removal counts. Without a reason in the saved row, a person tracked it on its own.
 */
const PROJECTS_OF_INITIATIVES = `
  UPDATE main.tracked_items SET on_own = 0 WHERE initiative_id IS NULL
    AND item_id IN (SELECT item_id FROM saved.tracked_items WHERE on_own = 0 AND initiative_id IS NOT NULL AND ${KEPT_BY_HOST});
  ${SIDES.map((side) => `DELETE FROM ${side}.tracked_items WHERE on_own = 0 AND NOT ${KEPT_BY_HOST} AND orchestrator_set_by IS NULL
    AND json_extract(added_by, '$.kind') = 'initiative'`).join(";\n  ")}`;

/**
 * Takes out of two scratch copies, `main` (live) and `saved`, the rows and fields that the host writes by itself and that no
 * column name tells apart. What is left was entered by a person or an agent, and any difference in it stops the restore.
 */
export const LEAVE_OUT: Readonly<Record<"operator-asks" | "director-inbox" | "lane-attempts" | "tracked-work", (copies: DatabaseSync, savedFolder: string) => void>> = {
  "operator-asks": leaveOutOfAsks,
  "director-inbox": leaveOutOfInbox,
  "lane-attempts": leaveOutOfLaunches,
  "tracked-work": (copies) => { copies.exec(PROJECTS_OF_INITIATIVES); },
};
