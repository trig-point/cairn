import { existsSync } from "node:fs";
import { loadConfig, resolveFleetStatePath } from "@cairn/contract/config";
import { readHostRefusal } from "@cairn/contract/host-record";
import { TrackedWorkStore, trackedWorkHoldPath, trackedWorkStorePath } from "@cairn/sidecar";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import type { ProgressContext } from "./install-progress.ts";
import { TRACKED_WORK_ITEMS_USAGE, runTrackedWorkItems } from "./tracked-work-items.ts";
import { backupStores, restoreStores } from "./tracked-work-rollback.ts";

export const TRACKED_WORK_USAGE = [
  TRACKED_WORK_ITEMS_USAGE,
  "  cairn tracked-work clear-merge-observations",
  "  cairn tracked-work backup <new absolute folder>",
  "  cairn tracked-work restore <backup folder>",
  "  cairn tracked-work restore <backup folder> --if-unchanged",
].join("\n");

type TrackedWorkContext = Pick<ProgressContext, "progress"> & Readonly<{ environment: NodeJS.ProcessEnv; print: (line: string) => void; warn: (line: string) => void }>;

export async function runTrackedWorkCommand(args: readonly string[], context: TrackedWorkContext): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    const [subcommand, folder, flag] = args;
    if (args.length === 1 && subcommand === "clear-merge-observations") return exitCode = await clearMergeObservations(context);
    if (args.length === 2 && folder !== undefined && subcommand === "backup") {
      return exitCode = await backupStores(await fleetStatePathFor(context), folder, context);
    }
    if (folder !== undefined && subcommand === "restore" && (args.length === 2 || (args.length === 3 && flag === "--if-unchanged"))) {
      const refusal = await readHostRefusal(context.environment);
      if (refusal !== undefined) throw new Error(refusal);
      return exitCode = await restoreStores(await fleetStatePathFor(context), folder, context, undefined, { ifUnchanged: flag !== undefined });
    }
    const items = await runTrackedWorkItems(args, context);
    if (items !== undefined) return exitCode = items;
    context.warn(TRACKED_WORK_USAGE);
    return exitCode = 64;
  } catch (error) {
    context.warn(error instanceof Error ? error.message : "Cannot run the tracked-work command.");
    return exitCode;
  } finally {
    await emitCommandRun("tracked-work-command.ts", started, exitCode, context.environment);
  }
}

async function fleetStatePathFor(context: TrackedWorkContext): Promise<string> {
  const config = await loadConfig({ environment: context.environment });
  return resolveFleetStatePath(config.sidecar.fleet?.statePath, context.environment);
}

async function clearMergeObservations(context: TrackedWorkContext): Promise<number> {
  const storePath = trackedWorkStorePath(await fleetStatePathFor(context));
  if (!existsSync(storePath)) {
    context.warn(`No tracked work store at ${storePath}.`);
    return 1;
  }
  const hold = await tryTakeRunLock(trackedWorkHoldPath(storePath));
  if (hold.kind !== "held") {
    context.warn(hold.kind === "busy" ? "A sidecar holds the tracked work store. Stop it first." : `Cannot check the tracked work store: ${hold.message}`);
    return 1;
  }
  try {
    const opened = TrackedWorkStore.open(storePath);
    if (opened.kind !== "opened") {
      context.warn("The tracked work store is busy. Try again.");
      return 1;
    }
    try {
      const cleared = opened.store.clearMergeObservations();
      if (cleared.kind !== "cleared") {
        context.warn("The tracked work store is busy. Try again.");
        return 1;
      }
      context.print(`Merge observations before: ${cleared.before}`);
      context.print(`Merge observations after: ${cleared.after}`);
      return 0;
    } finally { opened.store.close(); }
  } finally { hold.lock.release(); }
}
