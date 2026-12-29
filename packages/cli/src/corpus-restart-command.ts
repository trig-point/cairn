import { admissionClock } from "./admission-probe.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { assertRunLockHeld, type RunLock } from "@cairn/host-service";
import { deriveInstalledCorpus, readInstalledCorpus, type McpInstallContext } from "./mcp-install.ts";
import { muxInstallLockPath, pinnedMuxPath, takeMuxInstallLock, type MuxContext } from "./mcp-mux-runtime.ts";
import { corpusRestartReport, runCorpusCanary } from "./corpus-restart-canary.ts";
import { parseCorpusCensus } from "./corpus-restart-census.ts";
import { OBSERVATION_MILLISECONDS, reconcileCorpusRestart, runCorpusRestart, type CanaryResult, type CorpusRestartRun } from "./corpus-restart-run.ts";
import type { RestartClock } from "./corpus-restart-clock.ts";
import { openCorpusControl, systemRestartClock } from "./corpus-restart-control.ts";
import { captureCorpusPublication } from "./corpus-restart-publication.ts";
import { readCorpusRestartReceipt, type CorpusRestartReceipt } from "./corpus-restart-receipt.ts";
import { corpusDaemonEndpoint } from "./corpus-restart-validation.ts";

export type RestartHooks = Readonly<{ publicationLock?: RunLock; receiptPath?: string; clock?: RestartClock; probeNodeVersion?: Parameters<typeof deriveInstalledCorpus>[3] }>;
export const RESTART_USAGE = "  cairn mcp restart-corpus --repository <live release> --expected-bundle <stamped name> [--json] [--receipt <path>] [--reconcile] [--timeout-ms <n>]";

/** A refusal before any evidence exists; the deploy reads the exit code and no receipt. */
export class RestartRefusal extends Error {
  public readonly exitCode: 1 | 2 | 4;
  public constructor(message: string, exitCode: 1 | 2 | 4) { super(message); this.exitCode = exitCode; }
}

async function saveReceipt(path: string, receipt: CorpusRestartReceipt): Promise<void> {
  const staged = `${path}.${randomUUID()}.tmp`;
  await writeFile(staged, `${JSON.stringify(receipt)}\n`, { mode: 0o600, flag: "wx" });
  await rename(staged, path);
}

async function heldLock(context: MuxContext, hooks: RestartHooks): Promise<Readonly<{ lock: RunLock; owned: boolean }>> {
  if (hooks.publicationLock === undefined) {
    try { return { lock: await takeMuxInstallLock(context), owned: true }; }
    catch (error) { throw error instanceof Error && "code" in error && error.code === "install-running" ? new RestartRefusal("Corpus publication lock is held elsewhere", 4) : error; }
  }
  try { assertRunLockHeld(hooks.publicationLock, muxInstallLockPath(context)); }
  catch { throw new RestartRefusal("Corpus publication lock is not the installation's", 4); }
  return { lock: hooks.publicationLock, owned: false };
}

export async function runRestartCorpus(argumentsList: readonly string[], context: McpInstallContext, hooks: RestartHooks, print: (line: string) => void): Promise<number> {
  const { values } = parseArgs({ args: [...argumentsList], strict: true, allowPositionals: false, options: { repository: { type: "string" },
    "expected-bundle": { type: "string" }, json: { type: "boolean" }, receipt: { type: "string" }, reconcile: { type: "boolean" }, "timeout-ms": { type: "string" } } });
  const repository = values.repository;
  const expectedBundle = values["expected-bundle"];
  const receiptPath = hooks.receiptPath ?? values.receipt;
  const timeout = values["timeout-ms"] === undefined ? undefined : Number(values["timeout-ms"]);
  if (repository === undefined || expectedBundle === undefined || (values.reconcile === true && receiptPath === undefined)
    || (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0))) throw new RestartRefusal("Invalid restart invocation", 2);
  pinnedMuxPath(context);
  const clock = hooks.clock ?? systemRestartClock;
  const progressContext: ProgressContext = { progress: context.progress, phases: context.phases, signal: context.signal };
  const { lock, owned } = await installWait(progressContext, "Acquiring corpus publication lock", context.progressClock ?? admissionClock, () => heldLock(context, hooks));
  try {
    const installed = await installWait(progressContext, "Reading installed corpus", context.progressClock ?? admissionClock, () => readInstalledCorpus(context));
    const definition = await installWait(progressContext, "Checking corpus launch", context.progressClock ?? admissionClock, () => deriveInstalledCorpus(context, installed, repository, hooks.probeNodeVersion));
    const namespace = definition.namespace;
    const prior = values.reconcile === true ? await installWait(progressContext, "Reading corpus restart receipt", context.progressClock ?? admissionClock, async () => readCorpusRestartReceipt(await readFile(receiptPath!).catch(() => undefined)), result => result.ok) : undefined;
    if (prior !== undefined && !prior.ok) throw new RestartRefusal("Prior corpus receipt is unreadable", 1);
    const control = await installWait(progressContext, "Opening corpus control", context.progressClock ?? admissionClock, () => openCorpusControl(definition, definition.environment.HOME!, clock, OBSERVATION_MILLISECONDS));
    const canaries: Promise<unknown>[] = [];
    let refusal: string | undefined;
    try {
      const run: CorpusRestartRun = {
        identity: { installIdentity: definition.installIdentity, configPath: installed.paths.configPath, launchDigest: definition.launchDigest,
          environmentRevision: definition.environmentRevision, namespace, endpoint: corpusDaemonEndpoint(namespace), expectedBundle },
        launch: { command: definition.registration.args.at(-2)!, args: [definition.registration.args.at(-1)!] }, clock, control,
        publication: { initial: await installWait(progressContext, "Reading corpus publication", context.progressClock ?? admissionClock, () => captureCorpusPublication(repository)), capture: () => captureCorpusPublication(repository), lockHeld: () => { try { assertRunLockHeld(lock, muxInstallLockPath(context)); return true; } catch { return false; } } },
        canary: (daemon, limits) => {
          const running: Promise<CanaryResult> = runCorpusCanary({ ...limits, definition, clock, expectedBundle, allowance: OBSERVATION_MILLISECONDS, stop: control.stop,
            census: async () => {
              try {
                const { status, list } = await control.snapshot();
                const census = parseCorpusCensus(status, list);
                return census.ok && census.value.pid === daemon.pid && census.value.daemonGeneration === daemon.generation ? census.value : null;
              } catch { return null; }
            } });
          const noted = running.then(result => { refusal = result.refusal; return result; });
          canaries.push(noted);
          return noted;
        },
        ...(timeout === undefined ? {} : { timeoutMilliseconds: timeout }),
      };
      const receipt = await installWait(progressContext, prior?.ok ? "Reconciling corpus restart" : "Restarting corpus", context.progressClock ?? admissionClock,
        () => prior?.ok ? reconcileCorpusRestart(prior.value, run) : runCorpusRestart(run), result => result.exitCode === 0);
      if (receiptPath !== undefined) await installWait(progressContext, "Saving corpus restart receipt", context.progressClock ?? admissionClock, () => saveReceipt(receiptPath, receipt));
      print(values.json === true ? JSON.stringify(receipt) : corpusRestartReport(receipt, refusal));
      return receipt.exitCode;
    } finally {
      // A canary the run stopped waiting for still holds a child and an owner; it ends before the control and the lock go.
      await installWait(progressContext, "Closing corpus control", context.progressClock ?? admissionClock, async () => {
        await Promise.allSettled(canaries);
        await control.close();
      });
    }
  } finally { if (owned) lock.release(); }
}
