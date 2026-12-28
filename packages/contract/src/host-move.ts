import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { ConfigEnvironment } from "./config.ts";
import { writeConfigFileAtomically } from "./config-writer.ts";
import { movePlanSchema, type MovePlan } from "./host-move-view.ts";
import { readHostFile, removeHostFile, resolveHostRecordPaths } from "./host-record.ts";
import { PROGRAM_RUN_SEEN_EVERY_MILLISECONDS, PROGRAM_RUN_SILENT_AFTER_MILLISECONDS } from "./program-run.ts";

/** The move program keeps the plan here from preparation on, and uses `seenAt` to show it is still waiting for the yes. */
export const HOST_MOVE_FILE_NAME = "host-move.json";
/** The sidecar saves the operator's yes here, and the move program picks it up. Only that program writes the record. */
export const HOST_MOVE_YES_FILE_NAME = "host-move-yes.json";
export const MOVE_PLAN_VALID_MILLISECONDS = 10 * 60_000;
export const MOVE_PROGRAM_SEEN_EVERY_MILLISECONDS = PROGRAM_RUN_SEEN_EVERY_MILLISECONDS;
/** Three missed writes: the program no longer waits, so a yes would start nothing. */
export const MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS = PROGRAM_RUN_SILENT_AFTER_MILLISECONDS;

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const hostMoveSchema = z.strictObject({
  version: z.literal(1), plan: movePlanSchema, seenAt: z.iso.datetime(),
  /** The program's own last check failed after a yes. It comes with a new plan, whose new `madeAt` keeps the old yes from matching. */
  lastRefusal: z.string().min(1).optional(),
  /** The program is at work but can't check the plan, so it takes no yes. Gone once a check works. */
  checkFailed: z.strictObject({ reason: z.string().min(1), at: z.iso.datetime() }).optional(),
});
/** `digest` names the plan that was on the screen; `by` and `how` go into the record's entry. */
const moveYesSchema = z.strictObject({ version: z.literal(1), digest: digestSchema, by: z.string().min(1), how: z.enum(["button", "terminal"]), at: z.iso.datetime() });
export type HostMove = Omit<z.infer<typeof hostMoveSchema>, "version">;
export type MoveYes = Omit<z.infer<typeof moveYesSchema>, "version">;

const pathOf = (name: string, environment: ConfigEnvironment) => join(dirname(resolveHostRecordPaths(environment).recordPath), name);

async function save<Value extends object>(name: string, schema: z.ZodType, value: Value, environment: ConfigEnvironment): Promise<void> {
  const text = `${JSON.stringify(schema.parse({ version: 1, ...value }), null, 2)}\n`;
  await writeConfigFileAtomically(pathOf(name, environment), text, { replaceExisting: true });
}

export const writeHostMove = (move: HostMove, environment: ConfigEnvironment = process.env): Promise<void> =>
  save(HOST_MOVE_FILE_NAME, hostMoveSchema, move, environment);
export const readHostMove = (environment: ConfigEnvironment = process.env): Promise<HostMove | undefined> =>
  readHostFile(pathOf(HOST_MOVE_FILE_NAME, environment), hostMoveSchema);
export const saveMoveYes = (yes: MoveYes, environment: ConfigEnvironment = process.env): Promise<void> =>
  save(HOST_MOVE_YES_FILE_NAME, moveYesSchema, yes, environment);
export const readMoveYes = (environment: ConfigEnvironment = process.env): Promise<MoveYes | undefined> =>
  readHostFile(pathOf(HOST_MOVE_YES_FILE_NAME, environment), moveYesSchema);

export const removeHostMove = (environment: ConfigEnvironment = process.env): Promise<boolean> => removeHostFile(pathOf(HOST_MOVE_FILE_NAME, environment));
export const removeMoveYes = (environment: ConfigEnvironment = process.env): Promise<boolean> => removeHostFile(pathOf(HOST_MOVE_YES_FILE_NAME, environment));

/** What a yes is bound to. Busy and unsaved files change every few seconds on a full fleet, so with them no yes would ever count. */
export function movePlanDigest(plan: MovePlan): string {
  // Parsed first: the program and the sidecar must get the same digest whatever order the fields or agents came in.
  const parsed = movePlanSchema.parse(plan);
  const bound = { ...parsed, agents: parsed.agents.map(({ name, machine, kind, ends }) => JSON.stringify([machine, name, kind, ends])).sort() };
  return createHash("sha256").update(JSON.stringify(bound)).digest("hex");
}
