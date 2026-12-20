import type { ServiceManager } from "@cairn/host-service";
import { win32 } from "node:path";
import { flipReleaseLink, readReleaseLink } from "./release-link.ts";
import type { ServicePlan } from "./host-install-record.ts";
import type { InstallRecord } from "./install-shared-types.ts";

type RestoreGuard = Parameters<ServiceManager["replace"]>[3];

export const FLIP_BACK_FAILED = "Could not point the release link back";

type FlipBackInputs = Readonly<{
  releases: string;
  /** The release `current` named before this install flipped it; undefined when there was no link (the migration install). */
  previous: string | undefined;
  record: InstallRecord;
  /** Services this install has applied so far; they run the new release and must restart onto the old one. */
  applied: () => readonly string[];
  persist: () => Promise<void>;
  now: () => Date;
  flip?: typeof flipReleaseLink;
  read?: typeof readReleaseLink;
}>;

/**
 * Points `releases\current` back at the release it named before this install, at most once per install, so a
 * restored definition that names the link launches the old release. It never prunes. A refusal string means the
 * link could not be confirmed on the old release, so the caller must not restore a task through it.
 */
export function releaseFlipBack(inputs: FlipBackInputs): () => Promise<string | undefined> {
  let outcome: Promise<string | undefined> | undefined;
  return () => outcome ??= flipBack(inputs);
}

async function flipBack(inputs: FlipBackInputs): Promise<string | undefined> {
  const { previous, record } = inputs;
  if (previous === undefined) return undefined;
  let from: string | undefined;
  try { from = (await (inputs.flip ?? flipReleaseLink)(inputs.releases, previous)).previous; }
  catch (error) { return failed(error); }
  try {
    const reading = (inputs.read ?? readReleaseLink)(inputs.releases);
    if (reading.kind !== "link" || win32.resolve(reading.target).toLowerCase() !== win32.resolve(previous).toLowerCase()) {
      return `${FLIP_BACK_FAILED}: it does not read back as ${previous}`;
    }
    const link = record.releaseLink ?? { lastGood: null, intended: null, launcherPin: null, flips: [] };
    // intended stays set: the next install reads it to replace services started from the failed release.
    record.releaseLink = { ...link, flips: [...link.flips, { from: from ?? null, to: previous, at: inputs.now().toISOString() }] };
    // The record refuses a pending name it does not own, so only owned services are marked.
    for (const name of inputs.applied()) if (Object.hasOwn(record.services, name) && !record.pendingRestarts.includes(name)) record.pendingRestarts.push(name);
    await inputs.persist();
    return undefined;
  } catch (error) { return failed(error); }
}

/** The restore path does not catch a throw, so every failure comes back as a refusal string. */
function failed(error: unknown): string {
  return `${FLIP_BACK_FAILED}: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Gives every non-skip plan a restore hook: the plan's own rollback check runs first, and only when it passes does
 * the link flip back. Without a flip-back (no link in use) each plan keeps just its own check.
 */
export function restoreGuardsWithFlipBack(checks: (plan: ServicePlan) => RestoreGuard, flipBack: (() => Promise<string | undefined>) | undefined): (plan: ServicePlan) => RestoreGuard {
  return (plan) => {
    const check = checks(plan);
    if (flipBack === undefined || plan.operation === "skip") return check;
    return async (previous) => (await check?.(previous)) ?? flipBack();
  };
}
