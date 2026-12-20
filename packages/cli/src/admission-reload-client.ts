import { resolveRegistryReloadPaths, readSidecarRuntimeDigest } from "@cairn/contract/config";
import { rename } from "node:fs/promises";
import { withWindowsScriptSignal } from "@cairn/host-service";
import { ConfigPublicationError, createReplacingCommit, nodeConfigWriteOperations, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import type { OwnedSidecar } from "./admission-service.ts";
import { signalOwnedSidecar, type AdmissionCommand } from "./admission-service.ts";
import { readProtectedText, qualifyProtectedDirectory } from "./admission-files.ts";
import type { AdmissionAttempt } from "./admission-record.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";

export type ReloadReportOutcome = "applied" | "failed-effects" | "validation" | "commit" | "indeterminate" | "unavailable" | "unconfirmed";
type PublicationStep = "time already spent" | "root qualification" | "folder creation" | "request write";
type ReloadPublicationRefusal = { reason: string; publication?: ConfigPublicationError["outcome"] };
export function reloadPublicationFailure(step: PublicationStep, milliseconds: number): string {
  return `reload stopped before request: ${step} (${Math.floor(milliseconds / 1_000)}s under lock)`;
}

export type ReloadInputs = {
  service: OwnedSidecar; attemptId: string; configDigest: string; repositoryRoot: string;
  inspect: () => Promise<OwnedSidecar>;
  command?: AdmissionCommand; clock?: AdmissionClock; writeOperations?: ConfigWriteOperations;
  deadline?: number; signal?: AbortSignal;
  publicationDeadline?: number; lockStarted?: number;
};

export type AdmissionReloadInputs = ReloadInputs & { publicationDeadline: number; lockStarted: number };

export function applyRegistryReload(inputs: AdmissionReloadInputs): Promise<ReloadReportOutcome | ReloadPublicationRefusal>;
export function applyRegistryReload(inputs: ReloadInputs): Promise<ReloadReportOutcome>;
export async function applyRegistryReload(inputs: ReloadInputs): Promise<ReloadReportOutcome | ReloadPublicationRefusal> {
  if (inputs.service.pid === undefined) return "unconfirmed";
  const clock = inputs.clock ?? admissionClock;
  const started = clock.now();
  const paths = resolveRegistryReloadPaths(inputs.service.environment, inputs.attemptId);
  const request = { version: 1, attemptId: inputs.attemptId, configDigest: inputs.configDigest, pid: inputs.service.pid,
    releaseDigest: readSidecarRuntimeDigest(inputs.repositoryRoot) };
  const publicationDeadline = inputs.publicationDeadline ?? inputs.deadline ?? started + 60_000;
  const publication = new AbortController();
  const cancelPublication = clock.schedule(() => publication.abort(), Math.max(0, publicationDeadline - clock.now()));
  const publicationSignal = inputs.signal === undefined ? publication.signal : AbortSignal.any([publication.signal, inputs.signal]);
  const expired = () => publicationSignal.aborted || clock.now() >= publicationDeadline;
  const refuse = (step: PublicationStep) => inputs.lockStarted === undefined ? "unconfirmed" as const
    : { reason: reloadPublicationFailure(step, clock.now() - inputs.lockStarted) };
  let step: PublicationStep = "root qualification";
  try {
    const refusal = await withWindowsScriptSignal(publicationSignal, async () => {
      if (expired()) return refuse("time already spent");
      await qualifyProtectedDirectory(paths.root, true);
      if (expired()) return refuse("time already spent");
      step = "folder creation";
      await qualifyProtectedDirectory(paths.directory, true);
      if (expired()) return refuse("time already spent");
      step = "request write";
      const checkCommit = () => { if (expired()) throw new Error("reload publication budget exhausted"); };
      const commitReplacing = createReplacingCommit({ renameFile: (source, target) => {
        checkCommit();
        return rename(source, target);
      } });
      await writeConfigFileAtomically(paths.requestPath, `${JSON.stringify(request)}\n`, { replaceExisting: true }, {
        ...nodeConfigWriteOperations, ...inputs.writeOperations,
        commitReplacing: (source, target) => {
          checkCommit();
          return inputs.writeOperations === undefined ? commitReplacing(source, target) : inputs.writeOperations.commitReplacing(source, target);
        },
      });
      return undefined;
    });
    if (refusal !== undefined) return refusal;
  } catch (error) {
    const refusal = refuse(expired() ? "time already spent" : step);
    return error instanceof ConfigPublicationError && typeof refusal !== "string" ? { reason: `${refusal.reason}: ${error.message}`, publication: error.outcome } : refusal;
  } finally { cancelPublication(); }

  const deadline = inputs.publicationDeadline === undefined ? publicationDeadline
    : Math.min(inputs.deadline ?? Infinity, clock.now() + 60_000);
  const abort = new AbortController();
  const signal = inputs.signal === undefined ? abort.signal : AbortSignal.any([abort.signal, inputs.signal]);
  const cancel = clock.schedule(() => abort.abort(), Math.max(0, deadline - clock.now()));
  try {
    return await withWindowsScriptSignal(signal, async () => {
      if (signal.aborted || !(await signalOwnedSidecar(inputs.service, inputs.command))) return "unconfirmed";
      while (!signal.aborted && clock.now() < deadline) {
        const text = await readProtectedText(paths.resultPath);
        if (signal.aborted || clock.now() >= deadline) break;
        if (text !== undefined) {
          const outcome = matchingReport(JSON.parse(text), request);
          if (outcome !== undefined) {
            if (outcome === "validation" || outcome === "commit") return outcome;
            const current = await inputs.inspect();
            return !signal.aborted && clock.now() < deadline && current.running && current.loaded && current.pid === request.pid ? outcome : "unconfirmed";
          }
        }
        await clock.wait(Math.min(500, deadline - clock.now()), signal);
      }
      return "unconfirmed";
    });
  } catch { return "unconfirmed"; }
  finally { cancel(); }
}

export async function readReloadRefusal(attempt: AdmissionAttempt): Promise<"validation" | "commit" | undefined> {
  if (attempt.executionId === undefined || attempt.reloadProof === undefined) return undefined;
  const text = await readProtectedText(attempt.reloadProof.resultPath);
  if (text === undefined) return undefined;
  let report: unknown;
  // Optional receipt bytes establish a refusal only when they parse and correlate.
  try { report = JSON.parse(text); } catch { return undefined; }
  const outcome = matchingReport(report, { attemptId: attempt.executionId, configDigest: attempt.candidateDigest, ...attempt.reloadProof });
  return outcome === "validation" || outcome === "commit" ? outcome : undefined;
}

function matchingReport(value: unknown, request: { attemptId: string; configDigest: string; pid: number; releaseDigest: string }): Exclude<ReloadReportOutcome, "unconfirmed"> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || record.attemptId !== request.attemptId || record.configDigest !== request.configDigest || record.pid !== request.pid || record.releaseDigest !== request.releaseDigest) return undefined;
  const outcome = record.outcome;
  return outcome === "applied" || outcome === "failed-effects" || outcome === "validation" || outcome === "commit" || outcome === "indeterminate" || outcome === "unavailable" ? outcome : undefined;
}
