import { corpusAvailabilityLine } from "@cairn/contract";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CorpusCensus } from "./corpus-restart-census.ts";
import { within, type RestartClock } from "./corpus-restart-clock.ts";
import { MuxSession } from "./corpus-restart-control.ts";
import type { CanaryLimits, CanaryResult } from "./corpus-restart-run.ts";
import type { OwnedCorpusDefinition } from "./corpus-launch.ts";

export type CanaryRun = CanaryLimits & Readonly<{
  definition: OwnedCorpusDefinition; clock: RestartClock; expectedBundle: string;
  census(): Promise<CorpusCensus | null>; stop(serverId: string): Promise<void>; allowance: number;
}>;

const POLL_MILLISECONDS = 50;
const REFUSED: CanaryResult = { passed: false, bundle: null, id: null, cleanup: "absent", outcome: "refused" };

// The MCP build script names bundles this way and cannot be imported from the CLI.
function stampedBundleName(buildStamp: string, isoBuildTime: string): string {
  return `server-${buildStamp}-${isoBuildTime.replace(/[-:.]/gu, "")}.mjs`;
}

/** The canary owner must be gone and every earlier owner still present; owners others admitted meanwhile are reported by the run, not blamed here. */
async function canaryRemoved(run: CanaryRun, baseline: ReadonlySet<string>, canaryId: string): Promise<boolean> {
  const limit = run.clock.now() + run.allowance;
  for (;;) {
    const census = await run.census();
    const present = new Set(census?.owners.map(owner => owner.server_id));
    if (census !== null && !present.has(canaryId) && [...baseline].every(id => present.has(id))) return true;
    if (census === null || run.clock.now() >= limit) return false;
    await run.clock.after(POLL_MILLISECONDS);
  }
}

/** Starts one installed child in a private CWD, reads its build identity, then removes exactly the owner it caused; nothing starts once the budget is spent or the run stops waiting. */
export async function runCorpusCanary(run: CanaryRun): Promise<CanaryResult> {
  const begun = run.clock.now();
  const left = (): number => run.milliseconds - (run.clock.now() - begun);
  const before = await within(run.clock, left(), () => run.census());
  if (before === "late" || before === null || !run.mayStart()) return REFUSED;
  const baseline = new Set(before.owners.map(owner => owner.server_id));
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "cairn-canary-")));
  if (left() <= 0 || !run.mayStart()) { await rm(cwd, { recursive: true, force: true }); return REFUSED; }
  const session = new MuxSession(run.definition.registration, cwd);
  const asked = await within(run.clock, left(), async () => { await session.initialize(); return session.tool("index_status"); }).catch(() => undefined);
  const reply = asked === "late" ? undefined : asked;
  await session.close(run.clock, run.allowance);
  const owned = (await run.census())?.owners.filter(owner => !baseline.has(owner.server_id) && owner.cwd === cwd);
  const id = owned?.length === 1 ? owned[0]!.server_id : null;
  let cleanup: CanaryResult["cleanup"] = owned === undefined || owned.length > 1 ? "failed" : "absent";
  if (id !== null) {
    try { await run.stop(id); cleanup = await canaryRemoved(run, baseline, id) ? "absent" : "failed"; }
    catch { cleanup = "failed"; }
  }
  if (cleanup === "absent") await rm(cwd, { recursive: true, force: true });
  // Read the started server's own build line even on a corpus refusal so outages do not fail the restart check.
  const stamp = reply === undefined ? null : /^build: (\S+) @ (\S+)$/mu.exec(reply.text);
  const bundle = stamp === null ? null : stampedBundleName(stamp[1]!, stamp[2]!);
  const outcome = bundle === null ? "unavailable" : bundle === run.expectedBundle ? "passed" : "identity";
  // Other refusals can list document paths, so only their code is kept.
  const refusal = reply?.isError ? corpusAvailabilityLine(reply.text) ?? /^\[[\w-]+\]/mu.exec(reply.text)?.[0] : undefined;
  return { passed: outcome === "passed" && cleanup === "absent" && id !== null, bundle, id, cleanup, outcome, ...(refusal === undefined ? {} : { refusal }) };
}

/** The receipt's line with what the check read; the saved message stays as older receipts have it. */
export function corpusRestartReport(receipt: Readonly<{ message: string; canary: Readonly<{ bundle: string | null }> }>, refusal: string | undefined): string {
  const base = receipt.message.replace(/\.$/u, "");
  const found = receipt.canary.bundle === null ? base : `${base}. The check found ${receipt.canary.bundle}`;
  if (refusal !== undefined) return `${found}. The check got: ${refusal}`;
  return receipt.canary.bundle === null ? receipt.message : `${found}.`;
}
