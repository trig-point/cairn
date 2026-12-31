import { requireNoMemberHandoff } from "./member-handoff-guard.ts";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isReleaseBuild, type ConfigEnvironment } from "@cairn/contract/config";
import { expectedHostCompletion, resolveSetupLockPath } from "@cairn/contract/install-config";
import { writeConfigFileAtomically, nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { createWindowsConfigWriteOperations, describeLockRefusal, takePrivateRunLock, assertRunLockHeld, type RunLock } from "@cairn/host-service";
import { readSetupDocument } from "./setup-answers.ts";
import type { SetupContext, SetupStep } from "./setup-runner.ts";
import { SetupStepFailed } from "./setup-types.ts";

export const SETUP_PARTS = ["install", "connect", "agents", "check"] as const;
export type SetupPart = typeof SETUP_PARTS[number];
export type RunnablePart = Exclude<SetupPart, "check">;
/** `connect-only` marks a step that runs only in `cairn setup connect`, never in the plain run. */
export type PartStep<Answers> = Readonly<{ part: RunnablePart | "connect-only"; step: SetupStep<Answers> }>;

type Entry = Readonly<{ finishedAt: string; build: string }>;
type Record = Partial<{ [Part in SetupPart]: Entry }>;
type Context = Pick<SetupContext, "environment" | "platform" | "writeOperations">;
export type PartStamp = () => Entry;
type SetupPartStamp = () => Entry | Promise<Entry>;

/** Prerequisites gate part invocations only, on an entry being present; its build is for diagnosis. */
type Gated = RunnablePart | "check";
const NEEDS: Readonly<{ [Part in RunnablePart]: readonly RunnablePart[] }> = { install: [], connect: ["install"], agents: ["install"] };
const WEB_SETUP_PARTS = expectedHostCompletion("web-address").requiredSetupParts;

export function setupPartsPath(environment: ConfigEnvironment): string {
  return join(dirname(resolveSetupLockPath(environment)), "setup-parts.json");
}

function isEntry(value: unknown): value is Entry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { finishedAt, build, ...rest } = value as { finishedAt?: unknown; build?: unknown };
  return Object.keys(rest).length === 0 && typeof finishedAt === "string" && !Number.isNaN(Date.parse(finishedAt))
    && new Date(finishedAt).toISOString() === finishedAt && isReleaseBuild(build);
}

function parseRecord(value: unknown): Record | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { version, parts, ...rest } = value as { version?: unknown; parts?: unknown };
  if (version !== 1 || Object.keys(rest).length > 0 || typeof parts !== "object" || parts === null || Array.isArray(parts)) return undefined;
  const entries = Object.entries(parts);
  return entries.every(([name, entry]) => (SETUP_PARTS as readonly string[]).includes(name) && isEntry(entry)) ? Object.fromEntries(entries) : undefined;
}

/** Missing means nothing finished; anything unreadable or malformed is refused by path and never rewritten. */
export async function readSetupParts(context: Context): Promise<Readonly<{ exists: boolean; parts: Record }>> {
  const path = setupPartsPath(context.environment);
  let document: unknown;
  try { document = await readSetupDocument(path, context.platform); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, parts: {} };
    throw new SetupStepFailed(`Cannot read ${path}.`);
  }
  const parts = parseRecord(document);
  if (parts === undefined) throw new SetupStepFailed(`Cannot read ${path}.`);
  return { exists: true, parts };
}

async function writeSetupParts(context: Context, parts: Record, replaceExisting: boolean): Promise<void> {
  const path = setupPartsPath(context.environment);
  const windows = context.writeOperations === undefined && context.platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
  if (windows !== undefined) await windows.createPrivateDirectory(dirname(path));
  await writeConfigFileAtomically(path, `${JSON.stringify({ version: 1, parts }, null, 2)}\n`, { replaceExisting }, context.writeOperations ?? windows ?? nodeConfigWriteOperations);
}

export function missingPrerequisite(part: Gated, parts: Record, requiredSetupParts: readonly RunnablePart[] = WEB_SETUP_PARTS): RunnablePart | undefined {
  return (part === "check" ? requiredSetupParts : NEEDS[part]).find(needed => parts[needed] === undefined);
}

/** Clears the entries this run will record and any confirmation recorded before this run. */
function startedStep<Answers>(parts: readonly RunnablePart[]): SetupStep<Answers> {
  const cleared: readonly SetupPart[] = [...parts, "check"];
  return {
    id: "setup-parts-started", applies: () => true,
    check: async context => {
      try {
        const { parts: current } = await readSetupParts(context);
        return cleared.some(part => current[part] !== undefined) ? { state: "absent" } : { state: "done-and-ours" };
      }
      catch (error) { return { state: "unknown", reason: (error as Error).message }; }
    },
    action: async context => {
      const current = await readSetupParts(context);
      const kept = Object.fromEntries(Object.entries(current.parts).filter(([part]) => !cleared.includes(part as SetupPart)));
      await writeSetupParts(context, kept, current.exists);
    },
  };
}

/**
 * Only a person's confirmation writes `check`, under the setup lock and only when the setup it
 * checked (`checked`, read before the probe) is still the current one. False means setup ran meanwhile.
 */
export async function recordCheckConfirmation(context: Context, stamp: PartStamp, checked: Record, lock?: RunLock, requiredSetupParts: readonly RunnablePart[] = WEB_SETUP_PARTS): Promise<boolean> {
  const path = resolveSetupLockPath(context.environment);
  const attempt = lock === undefined ? await takePrivateRunLock(path) : undefined;
  if (attempt?.kind === "busy") return false;
  if (attempt !== undefined && attempt.kind !== "held") throw new SetupStepFailed(`Cannot lock setup: ${describeLockRefusal(attempt)}.`);
  if (lock !== undefined) assertRunLockHeld(lock, path);
  try {
    await requireNoMemberHandoff(context.environment);
    const current = await readSetupParts(context);
    if (requiredSetupParts.some(part => !isDeepStrictEqual(current.parts[part], checked[part]))) return false;
    const entry = stamp();
    await writeSetupParts(context, { ...current.parts, check: entry }, current.exists);
    if (!isDeepStrictEqual((await readSetupParts(context)).parts.check, entry)) throw new SetupStepFailed(`Cannot record the check in ${setupPartsPath(context.environment)}.`);
    return true;
  } finally { attempt?.lock.release(); }
}

function finishedStep<Answers>(part: RunnablePart, stamp: SetupPartStamp): SetupStep<Answers> {
  let written: Entry | undefined;
  return {
    id: `${part}-finished`, applies: () => true,
    check: async context => {
      try { return written !== undefined && isDeepStrictEqual((await readSetupParts(context)).parts[part], written) ? { state: "done-and-ours" } : { state: "absent" }; }
      catch (error) { return { state: "unknown", reason: (error as Error).message }; }
    },
    action: async context => {
      const current = await readSetupParts(context);
      const entry = await stamp();
      await writeSetupParts(context, { ...current.parts, [part]: entry }, current.exists);
      written = entry;
    },
  };
}

/**
 * The step list for one invocation, from one set of tagged steps. The plain run keeps every
 * plain step in its order and records each part right after its last step; a part run keeps
 * only that part's steps.
 */
export function setupInvocationSteps<Answers>(invocation: RunnablePart | undefined, tagged: readonly PartStep<Answers>[], stamp: SetupPartStamp, saveAfterCutover?: SetupStep<Answers>): SetupStep<Answers>[] {
  if (invocation !== undefined) {
    const cutover = invocation === "connect" && saveAfterCutover !== undefined;
    const steps = tagged.filter(({ part, step }) => {
      if (cutover && (step.id === "host-install" || step.id === "host-connect")) return step.id === "host-install";
      return part === invocation || (invocation === "connect" && part === "connect-only");
    }).map(({ step }) => step);
    const started = startedStep<Answers>([invocation]);
    if (cutover) {
      const installed = steps.findIndex(step => step.id === "host-install");
      if (installed < 0 || !steps.slice(installed + 1).some(step => step.id === "host-reachability")) throw new SetupStepFailed("Cannot plan the web address cutover.");
      steps.splice(installed + 1, 0, started);
      steps.push(saveAfterCutover);
    } else steps.unshift(started);
    return [...steps, finishedStep(invocation, stamp)];
  }
  const plain = tagged.filter((entry): entry is PartStep<Answers> & { part: RunnablePart } => entry.part !== "connect-only");
  const last = new Map(plain.map(({ part }, index) => [part, index]));
  return [startedStep(["install", "connect", "agents"]),
    ...plain.flatMap(({ part, step }, index) => last.get(part) === index ? [step, finishedStep(part, stamp)] : [step])];
}
