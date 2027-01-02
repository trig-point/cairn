import { isAbsolute } from "node:path";
import type { PublicationFileId } from "./corpus-restart-publication.ts";
import { corpusDaemonEndpoint, requireRestart, restartInteger, restartKeys, restartObject, restartResult, restartStrings, restartText, type RestartResult } from "./corpus-restart-validation.ts";

export type CorpusRestartExit = 0 | 1 | 2 | 3 | 4;
type Replacement = Readonly<{ id: string; generation: string; pid: number; live: boolean; state: string; finalizationError: string }>;
type SelectedOwner = Readonly<{ id: string; oldGeneration: string; oldPid: number; replacement: Replacement | null }>;
type RestartIdentity = Readonly<{
  installIdentity: string; configPath: string; launchDigest: string; environmentRevision: string;
  namespace: string; endpoint: string; expectedBundle: string;
}>;
type Publication = Readonly<{
  lockHeld: boolean; unchanged: boolean; releaseSlot: string; sourceSha: string; bundleName: string;
  entryDevice: PublicationFileId; entryInode: PublicationFileId; bundleDigest: string;
}>;
export type CorpusRestartEvidence = Readonly<{
  identity: RestartIdentity | null;
  daemon: Readonly<{ preexisted: boolean; pid: number; generation: string; unchanged: boolean }> | null;
  publication: Publication | null; censusComplete: boolean; selected: readonly SelectedOwner[];
  retired: readonly string[]; exited: readonly string[]; ready: readonly string[];
  awaitingDemand: readonly string[]; readinessIncomplete: readonly string[]; outcomeUnknown: readonly string[];
  notAttempted: readonly string[]; newAdmissions: readonly string[];
  canary: Readonly<{ passed: boolean; bundle: string | null; id: string | null; cleanup: "absent" | "pending" | "failed" }>;
  failures: readonly Readonly<{ stage: string; exitCode: Exclude<CorpusRestartExit, 0> }>[];
}>;
export type CorpusRestartReceipt = CorpusRestartEvidence & Readonly<{
  version: 1; exitCode: CorpusRestartExit; failedStage: string | null; message: string;
  /** True when each survivor has a new-generation, live, error-free READY member in its ID family. A fresh client's suffixed sibling at the same CWD counts, so this does not prove an already-open session reconnected. */
  existingSessionsVerified: boolean;
}>;

type FieldCheck = (value: unknown) => boolean;
const booleanField: FieldCheck = value => typeof value === "boolean";
const nullableText: FieldCheck = value => value === null || restartText(value);
const stringField: FieldCheck = value => typeof value === "string";
const selectedIdentifierLists = ["retired", "exited", "ready", "awaitingDemand", "readinessIncomplete", "outcomeUnknown", "notAttempted"] as const;
const identifierLists = [...selectedIdentifierLists, "newAdmissions"] as const;

function shape(value: unknown, fields: Record<string, FieldCheck>): Record<string, unknown> {
  const raw = restartObject(value);
  restartKeys(raw, Object.keys(fields));
  for (const [field, check] of Object.entries(fields)) requireRestart(check(raw[field]), `Invalid receipt field: ${field}`);
  return raw;
}

function readSelected(value: unknown): void {
  const owner = shape(value, { id: restartText, oldGeneration: restartText, oldPid: restartInteger,
    replacement: candidate => candidate === null || typeof candidate === "object" });
  if (owner.replacement !== null) shape(owner.replacement, { id: restartText, generation: restartText, pid: restartInteger,
    live: booleanField, state: restartText, finalizationError: stringField });
}

const decimalFileId: FieldCheck = value => restartInteger(value) || (typeof value === "string" && /^(?:0|[1-9]\d*)$/u.test(value));

function readEvidence(value: Record<string, unknown>): CorpusRestartEvidence {
  if (value.identity !== null) shape(value.identity, { installIdentity: restartText, configPath: restartText, launchDigest: restartText,
    environmentRevision: restartText, namespace: restartText, endpoint: restartText, expectedBundle: restartText });
  if (value.daemon !== null) shape(value.daemon, { preexisted: booleanField, pid: candidate => restartInteger(candidate, 1),
    generation: restartText, unchanged: booleanField });
  if (value.publication !== null) shape(value.publication, { lockHeld: booleanField, unchanged: booleanField, releaseSlot: restartText,
    sourceSha: restartText, bundleName: restartText, entryDevice: decimalFileId, entryInode: decimalFileId, bundleDigest: restartText });
  requireRestart(typeof value.censusComplete === "boolean" && Array.isArray(value.selected), "Missing census evidence");
  value.selected.forEach(readSelected);
  for (const field of identifierLists) {
    const identifiers = value[field];
    requireRestart(restartStrings(identifiers) && new Set(identifiers).size === identifiers.length, `Invalid receipt IDs: ${field}`);
  }
  shape(value.canary, { passed: booleanField, bundle: nullableText, id: nullableText,
    cleanup: candidate => typeof candidate === "string" && ["absent", "pending", "failed"].includes(candidate) });
  requireRestart(Array.isArray(value.failures), "Missing failure history");
  value.failures.forEach(failure => shape(failure, { stage: restartText, exitCode: candidate => typeof candidate === "number" && [1, 2, 3, 4].includes(candidate) }));
  return value as unknown as CorpusRestartEvidence;
}

const familyId = (id: string): string => id.replace(/-r[1-9][0-9]*$/u, "");

function consistentOwners(evidence: CorpusRestartEvidence): boolean {
  const selectedIds = evidence.selected.map(owner => owner.id);
  const selected = new Set(selectedIds);
  const replacements = evidence.selected.flatMap(owner => owner.replacement === null ? [] : [owner.replacement.id]);
  if (selected.size !== selectedIds.length || new Set(replacements).size !== replacements.length) return false;
  if (selectedIdentifierLists.some(field => evidence[field].some(id => !selected.has(id)))) return false;
  if (evidence.selected.some(owner => owner.replacement !== null && owner.replacement.id !== owner.id && selected.has(owner.replacement.id))) return false;
  if (evidence.selected.some(owner => owner.replacement !== null && familyId(owner.replacement.id) !== familyId(owner.id))) return false;
  if (evidence.canary.id !== null && [...selectedIds, ...replacements, ...evidence.newAdmissions].includes(evidence.canary.id)) return false;
  if (evidence.newAdmissions.some(id => selected.has(id) || replacements.includes(id))) return false;
  const classifications = [evidence.exited, evidence.ready, evidence.awaitingDemand, evidence.readinessIncomplete, evidence.outcomeUnknown, evidence.notAttempted].flat();
  if (new Set(classifications).size !== classifications.length) return false;
  return evidence.exited.every(id => evidence.retired.includes(id)) && evidence.ready.every(id => evidence.retired.includes(id));
}

function replacementReady(owner: SelectedOwner, retiredPids: ReadonlySet<number>): boolean {
  const next = owner.replacement;
  return next !== null && next.generation !== owner.oldGeneration && next.pid > 0 && !retiredPids.has(next.pid) && next.live
    && next.state === "READY" && next.finalizationError === "";
}

function proofFailure(evidence: CorpusRestartEvidence): boolean {
  const { identity, daemon, publication } = evidence;
  if (identity === null || daemon === null || publication === null || !evidence.censusComplete || !daemon.preexisted || !daemon.unchanged) return true;
  if (!isAbsolute(identity.namespace) || identity.endpoint !== corpusDaemonEndpoint(identity.namespace)
    || !isAbsolute(identity.configPath) || !isAbsolute(publication.releaseSlot) || publication.bundleName !== identity.expectedBundle) return true;
  if (!consistentOwners(evidence) || evidence.outcomeUnknown.length > 0 || evidence.notAttempted.length > 0) return true;
  if (evidence.selected.some(owner => !evidence.retired.includes(owner.id))) return true;
  if (evidence.selected.some(owner => evidence.ready.includes(owner.id) && !replacementReady(owner, new Set(evidence.selected.map(selected => selected.oldPid))))) return true;
  if (evidence.selected.some(owner => owner.replacement?.state === "FINALIZE_BLOCKED" || (owner.replacement !== null && owner.replacement.finalizationError !== ""))) return true;
  return evidence.canary.cleanup !== "absent" || (evidence.canary.passed
    && (evidence.canary.bundle !== identity.expectedBundle || evidence.canary.id === null));
}

// Current readiness cannot clear a failure recorded earlier in the operation.
export function corpusRestartExit(evidence: CorpusRestartEvidence): CorpusRestartExit {
  if (evidence.failures.some(failure => failure.exitCode === 4)
    || (evidence.publication !== null && (!evidence.publication.lockHeld || !evidence.publication.unchanged))) return 4;
  if (evidence.failures.some(failure => failure.exitCode === 1)) return 1;
  if (evidence.failures.some(failure => failure.exitCode === 2)) return 2;
  if (proofFailure(evidence)) return 1;
  if (evidence.failures.some(failure => failure.exitCode === 3) || !evidence.canary.passed
    || evidence.awaitingDemand.length > 0 || evidence.readinessIncomplete.length > 0
    || evidence.selected.some(owner => !evidence.exited.includes(owner.id) && !evidence.ready.includes(owner.id))) return 3;
  return 0;
}

function receiptSummary(evidence: CorpusRestartEvidence, exitCode: CorpusRestartExit): { message: string; existingSessionsVerified: boolean } {
  if (exitCode !== 0) return { message: "Corpus recovery is unverified", existingSessionsVerified: false };
  if (evidence.selected.length === 0) return { message: "no mux-managed owners", existingSessionsVerified: false };
  if (evidence.ready.length === 0) return { message: "no surviving mux-managed sessions", existingSessionsVerified: false };
  return { message: "Corpus server restarted. New sessions use the new build.", existingSessionsVerified: true };
}

export function createCorpusRestartReceipt(evidence: CorpusRestartEvidence): CorpusRestartReceipt {
  const payload = readEvidence({ identity: evidence.identity, daemon: evidence.daemon, publication: evidence.publication,
    censusComplete: evidence.censusComplete, selected: evidence.selected, retired: evidence.retired, exited: evidence.exited,
    ready: evidence.ready, awaitingDemand: evidence.awaitingDemand, readinessIncomplete: evidence.readinessIncomplete,
    outcomeUnknown: evidence.outcomeUnknown, notAttempted: evidence.notAttempted, newAdmissions: evidence.newAdmissions,
    canary: evidence.canary, failures: evidence.failures });
  const exitCode = corpusRestartExit(payload);
  const failedStage = exitCode === 0 ? null : payload.failures.find(failure => failure.exitCode === exitCode)?.stage ?? (exitCode === 4 ? "publication" : "verification");
  return { ...payload, version: 1, exitCode, failedStage, ...receiptSummary(payload, exitCode) };
}

function decodeReceipt(bytes: string | Uint8Array | null | undefined): Record<string, unknown> {
  requireRestart(bytes !== null && bytes !== undefined && bytes.length > 0, "Missing corpus receipt");
  let decoded: unknown;
  try { decoded = JSON.parse(typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { requireRestart(false, "Malformed corpus receipt"); }
  const raw = restartObject(decoded);
  restartKeys(raw, ["version", "identity", "daemon", "publication", "censusComplete", "selected", ...identifierLists,
    "canary", "failures", "exitCode", "failedStage", "message", "existingSessionsVerified"]);
  return raw;
}

/** Reads a saved receipt of any outcome; its derived fields must match its own evidence. */
export function readCorpusRestartReceipt(bytes: string | Uint8Array | null | undefined): RestartResult<CorpusRestartReceipt> {
  return restartResult("receipt", () => {
    const raw = decodeReceipt(bytes);
    requireRestart(raw.version === 1, "Incompatible corpus receipt");
    const expected = createCorpusRestartReceipt(readEvidence(raw));
    requireRestart(raw.exitCode === expected.exitCode && raw.failedStage === expected.failedStage
      && raw.existingSessionsVerified === expected.existingSessionsVerified && raw.message === expected.message, "Inconsistent corpus receipt");
    return expected;
  });
}

export function validateCorpusRestartReceipt(runnerExit: unknown, bytes: string | Uint8Array | null | undefined): RestartResult<CorpusRestartReceipt> {
  return restartResult("receipt", () => {
    requireRestart(runnerExit === 0, "Corpus runner failed");
    const raw = decodeReceipt(bytes);
    requireRestart(raw.version === 1 && raw.exitCode === 0 && raw.failedStage === null, "Incompatible or unsuccessful corpus receipt");
    const evidence = readEvidence(raw);
    const expected = createCorpusRestartReceipt(evidence);
    requireRestart(expected.exitCode === 0 && raw.existingSessionsVerified === expected.existingSessionsVerified
      && raw.message === expected.message, "Inconsistent corpus receipt");
    return expected;
  });
}
