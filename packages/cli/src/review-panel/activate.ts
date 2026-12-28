import { lstatSync, readdirSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { loadConfigSync } from "@cairn/contract/config";
import { installedAdmissionDirectory, provisionReviewAdmission, ReviewAdmission } from "@cairn/critic-harness";
import { classifyReviewRunWithIdentity, readReviewRunManifest, resolveReviewRunsRoot } from "./run-state.ts";

type ActivationInputs = Readonly<{ directory: string; roots: readonly string[]; node: () => string }>;

export function activationInputs(home: string, environment: NodeJS.ProcessEnv, node: () => string): ActivationInputs {
  const accountRuns = join(home, ".local", "state", "cairn", "review-runs");
  return { directory: installedAdmissionDirectory(home), roots: [...new Set([accountRuns, resolveReviewRunsRoot(environment, home)])], node };
}

const defaultInputs = () => activationInputs(userInfo().homedir, process.env, () => loadConfigSync().daemon.nodeId);

async function admittedRuns(directory: string): Promise<Map<string, number>> {
  try { lstatSync(directory, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
  try {
    const admission = await ReviewAdmission.open(directory);
    try { return admission.admitted(); } finally { admission.close(); }
  } catch (error) {
    // An authority from before request IDs has no accepted runs to exempt.
    if (error instanceof Error && error.message.includes("needs activation")) return new Map();
    throw error;
  }
}

type Scan = { unreadable: string[]; running: Array<{ path: string; runId: string; pid: number }> };

// Scans before reading admitted runs: an admitted start commits its row before it writes run.json.
function scanRuns(roots: readonly string[]): Scan {
  const scan: Scan = { unreadable: [], running: [] };
  for (const root of roots) {
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries.filter(candidate => candidate.isDirectory())) {
      const runDirectory = join(root, entry.name);
      const read = readReviewRunManifest(runDirectory);
      if (read.kind !== "ok") scan.unreadable.push(`${runDirectory} (${read.message})`);
      else if (classifyReviewRunWithIdentity(read.manifest).displayState === "RUNNING") {
        scan.running.push({ path: runDirectory, runId: read.manifest.runId, pid: read.manifest.pid });
      }
    }
  }
  return scan;
}

export async function activateReviewAdmission(args: readonly string[], output: (text: string) => void,
  inputs: ActivationInputs = defaultInputs()): Promise<number> {
  if (args.length > 0) throw new Error("activate takes no options");
  if (!ReviewAdmission.activationSupported) throw new Error("Review admission is unavailable on this platform");
  const node = inputs.node();
  if (!/^[\w.-]+$/u.test(node)) throw new Error(`Node ID ${JSON.stringify(node)} cannot own review admission`);
  await verifyReviewAdmissionCutover(inputs);
  ReviewAdmission.prepareActivationParent(inputs.directory);
  await provisionReviewAdmission(node, inputs.directory);
  output(`Review admission active for node ${node}`);
  return 0;
}

export async function verifyReviewAdmissionCutover(inputs: ActivationInputs = defaultInputs()): Promise<void> {
  const scan = scanRuns(inputs.roots);
  const admitted = await admittedRuns(inputs.directory);
  const blocked = [...scan.unreadable, ...scan.running.filter(run => admitted.get(run.runId) !== run.pid).map(run => run.path)];
  if (blocked.length > 0) {
    throw new Error(`Review runs outside Cairn admission are active or unreadable; let them finish or remove them:\n${blocked.join("\n")}`);
  }
}
