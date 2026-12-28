import { stat, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { resolveFleetStatePath, type ConfigEnvironment } from "./config.ts";
import { writeConfigFileAtomically, type ConfigWriteOperations } from "./config-writer.ts";
import { machineRoleSchema } from "./fleet/role-number.ts";
import { readHostFile, readRecordedMoveRefusal, removeHostFile, UnreadableHostFile } from "./host-record.ts";

/**
 * The journal of a program that works through named steps and must go on or go back after a break. One file per kind
 * of run; it says nothing about what a step does.
 */
const nameSchema = z.string().regex(/^[a-z][a-z0-9-]*$/u);
/** The machine whose record is further than this run, up to which number, and who runs the role by its word. */
const aheadSchema = z.strictObject({ machine: z.string().min(1), role: machineRoleSchema, number: z.number().int().positive(), runsOn: z.string().min(1).nullable() });
const stepSchema = z.strictObject({
  name: nameSchema,
  state: z.enum(["waiting", "begun", "finished", "undoing", "undone"]),
  /** When the state last changed. */
  at: z.iso.datetime().nullable(),
  /** Why the step's last try failed; null once it worked. */
  reason: z.string().min(1).nullable(),
  /** Set once a machine is ahead, until it answered again and fits. */
  ahead: aheadSchema.optional(),
});
const runSchema = z.strictObject({
  version: z.literal(1),
  run: nameSchema,
  id: z.string().min(1),
  startedAt: z.iso.datetime(),
  direction: z.enum(["forward", "back"]),
  /** Why the run turned back. */
  reason: z.string().min(1).nullable(),
  end: z.enum(["completed", "went-back"]).nullable(),
  steps: z.array(stepSchema).min(1),
}).refine(({ steps }) => new Set(steps.map(({ name }) => name)).size === steps.length, "each step has its own name");

export type ProgramRun = z.infer<typeof runSchema>;
/** An error that a step throws because a machine is ahead; the journal keeps which one. */
export class MachineAhead extends Error {
  public readonly ahead: z.infer<typeof aheadSchema>;
  public constructor(message: string, ahead: z.infer<typeof aheadSchema>, options?: ErrorOptions) {
    super(message, options);
    this.ahead = ahead;
  }
}
export const aheadIn = (error: unknown) => error instanceof MachineAhead ? error.ahead : undefined;

export type ProgramRunReading =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "run"; run: ProgramRun }>
  | Readonly<{ kind: "unreadable"; path: string; cause: string }>;

/** While a program works on a run, in every step, it renews the time stamp of the journal's file this often. */
export const PROGRAM_RUN_SEEN_EVERY_MILLISECONDS = 10_000;
/** Three missed signs: no program goes on with the run. */
export const PROGRAM_RUN_SILENT_AFTER_MILLISECONDS = 3 * PROGRAM_RUN_SEEN_EVERY_MILLISECONDS;

/** The run that moves the host or the gateways to another machine. */
export const ROLE_MOVE_RUN = "role-move";

/** Whether going on with a role move can still start the old or the new side. */
export function canStillStartASide({ direction, steps }: Pick<ProgramRun, "direction" | "steps">): boolean {
  const stateOf = (step: string) => steps.find(({ name }) => name === step)?.state;
  if (direction === "forward") return (stateOf("done") ?? "waiting") === "waiting";
  // On the way back a step that never began is passed over.
  return stateOf("start-old-again") !== "undone" && stateOf("start-old-again") !== "waiting";
}

export function resolveProgramRunPath(run: string, environment: ConfigEnvironment = process.env): string {
  return join(dirname(resolveFleetStatePath(undefined, environment)), "program-runs", `${nameSchema.parse(run)}.json`);
}

/** An unreadable journal is its own answer, never "none": a run may be open behind it. */
export async function readProgramRun(run: string, environment: ConfigEnvironment = process.env): Promise<ProgramRunReading> {
  const path = resolveProgramRunPath(run, environment);
  try {
    const found = await readHostFile(path, runSchema);
    return found === undefined ? { kind: "none" } : { kind: "run", run: found };
  } catch (error) {
    if (!(error instanceof UnreadableHostFile)) throw error;
    return { kind: "unreadable", path, cause: error.reason };
  }
}

/** Why no install or update may begin on this machine, in one line, or undefined: a move is open here, or nobody can tell. */
export async function readInstallMoveRefusal(environment: ConfigEnvironment = process.env): Promise<string | undefined> {
  const recorded = await readRecordedMoveRefusal(environment);
  if (recorded !== undefined) return recorded;
  const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (journal.kind === "unreadable") return `Can't read ${journal.path}: ${journal.cause}`;
  return journal.kind === "run" && journal.run.end === null ? `The move ${journal.run.id} isn't over. See: cairn role-move status` : undefined;
}

export async function saveProgramRun(run: ProgramRun, environment: ConfigEnvironment = process.env, operations?: ConfigWriteOperations): Promise<void> {
  await writeConfigFileAtomically(resolveProgramRunPath(run.run, environment), `${JSON.stringify(runSchema.parse(run), null, 2)}\n`, { replaceExisting: true, flushFolder: true }, operations);
}

export async function showProgramRunAlive(run: string, environment: ConfigEnvironment = process.env): Promise<void> {
  const now = new Date();
  await utimes(resolveProgramRunPath(run, environment), now, now);
}

/** When a program last worked on the run, also for a journal that can't be read; undefined without a journal. */
export async function programRunSeenAt(run: string, environment: ConfigEnvironment = process.env): Promise<number | undefined> {
  try { return (await stat(resolveProgramRunPath(run, environment))).mtimeMs; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export const removeProgramRun = (run: string, environment: ConfigEnvironment = process.env): Promise<boolean> => removeHostFile(resolveProgramRunPath(run, environment));

/** Writes the journal of a new run with every step waiting. An open or unreadable run of the same kind refuses it. */
export async function openProgramRun(request: Readonly<{ run: string; id: string; steps: readonly string[] }>, environment: ConfigEnvironment = process.env,
  operations?: ConfigWriteOperations): Promise<ProgramRun> {
  const current = await readProgramRun(request.run, environment);
  if (current.kind === "unreadable") throw new Error(`Can't read ${current.path}: ${current.cause}`);
  if (current.kind === "run" && current.run.end === null) throw new Error(`${current.run.id} is still running.`);
  const opened: ProgramRun = { version: 1, run: request.run, id: request.id, startedAt: new Date().toISOString(), direction: "forward", reason: null, end: null,
    steps: request.steps.map((name) => ({ name, state: "waiting", at: null, reason: null })) };
  await saveProgramRun(opened, environment, operations);
  return opened;
}

export type ProgramRunProgress = Readonly<{ step: string | null; since: string; next: string | null; reason: string | null }>;

/** The step a run is at, since when, and the one after it in the direction it goes. */
export function programRunProgress({ steps, direction, startedAt, reason, end }: ProgramRun): ProgramRunProgress {
  const ahead = direction === "forward" ? steps.filter(({ state }) => state !== "finished")
    : steps.filter(({ state }) => state !== "waiting" && state !== "undone").reverse();
  const [current, next] = ahead;
  const last = steps.reduce((latest, { at }) => at !== null && at > latest ? at : latest, startedAt);
  return { step: current?.name ?? null, since: current?.at ?? last, next: next?.name ?? null,
    reason: end === null ? current?.reason ?? reason : reason };
}
