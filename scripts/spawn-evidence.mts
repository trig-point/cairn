import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Both SHA fields are bare 40-digit lowercase hex and equal the target.
 * The archive digest is 64 lowercase hex digits without a sha256: prefix.
 * The unix:// Herdr endpoint decodes to the Windows named pipe path.
 */
export type SpawnEvidenceReceipt = {
  schemaVersion: 1;
  sha: string;
  installedBuildSha: string;
  archiveSha256: string;
  platform: string;
  herdrEndpoint: string;
  startedAgentId: string | null;
  stoppedAgentId: string | null;
  outcome: string;
  sourceLog: string;
};

export type SpawnEvidenceReading =
  | { kind: "receipt"; path: string; receipt: SpawnEvidenceReceipt }
  | { kind: "missing" | "malformed"; path: string; error: string };

const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const agentId = (value: unknown): value is string | null => value === null || nonblank(value);
const isSha = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);

/** Where the host deploy gate reads receipts on the M5. */
export const spawnEvidenceDirectory = (): string => join(homedir(), ".local", "state", "cairn", "host-deploy", "spawn-evidence");

/** What one spawn smoke observed; a null agent ID means that step was not confirmed. */
export type SpawnSmokeFacts = {
  target: string; installedBuildSha: string; archiveSha256: string; herdrEndpoint: string;
  startedAgentId: string | null; stoppedAgentId: string | null; sourceLog: string;
};

/** Every receipt source builds through here: a smoke passes only when the target build ran and the started agent was stopped. */
export function buildSpawnReceipt(smoke: SpawnSmokeFacts): SpawnEvidenceReceipt {
  const passed = smoke.installedBuildSha === smoke.target && smoke.startedAgentId !== null && smoke.stoppedAgentId === smoke.startedAgentId;
  return {
    schemaVersion: 1, sha: smoke.target, installedBuildSha: smoke.installedBuildSha, archiveSha256: smoke.archiveSha256, platform: "win32",
    herdrEndpoint: smoke.herdrEndpoint, startedAgentId: smoke.startedAgentId, stoppedAgentId: smoke.stoppedAgentId,
    outcome: passed ? "passed" : "failed", sourceLog: smoke.sourceLog,
  };
}

/** The receipt is read back from a staging folder first, so one the gate would refuse never replaces the file in place. */
export function writeSpawnEvidence(receipt: SpawnEvidenceReceipt, directory = spawnEvidenceDirectory()): string {
  mkdirSync(directory, { recursive: true });
  const staging = mkdtempSync(join(directory, ".staging-"));
  try {
    writeFileSync(join(staging, `${receipt.sha}.json`), `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
    const reading = readSpawnEvidence(receipt.sha, staging);
    if (reading.kind !== "receipt" || JSON.stringify(reading.receipt) !== JSON.stringify(receipt)) {
      throw new Error(`the receipt reader refused the ${receipt.sha} receipt: ${reading.kind === "receipt" ? "fields changed on read" : reading.error}`);
    }
    const path = join(directory, `${receipt.sha}.json`);
    renameSync(reading.path, path);
    return path;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function readSpawnEvidence(target: string, directory?: string): SpawnEvidenceReading {
  let path = target + ".json";
  let text: string;
  try {
    path = join(directory ?? spawnEvidenceDirectory(), path);
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { kind: "missing", path, error: code === "ENOENT" ? "receipt file is missing" : `receipt file is unreadable (${code ?? "read failed"})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { kind: "malformed", path, error: "receipt is not JSON" };
  }
  const invalidFields: SpawnEvidenceReading = { kind: "malformed", path, error: "receipt has invalid fields" };
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return invalidFields;
  const { schemaVersion, sha, installedBuildSha, archiveSha256, platform, herdrEndpoint, startedAgentId, stoppedAgentId, outcome, sourceLog } = parsed as Record<string, unknown>;
  if (schemaVersion !== 1) return { kind: "malformed", path, error: "unsupported receipt schema" };
  if (!isSha(sha) || !isSha(installedBuildSha) || !isDigest(archiveSha256) || !nonblank(platform) || !nonblank(herdrEndpoint) ||
    !agentId(startedAgentId) || !agentId(stoppedAgentId) || !nonblank(outcome) || !nonblank(sourceLog)) return invalidFields;
  return { kind: "receipt", path, receipt: { schemaVersion, sha, installedBuildSha, archiveSha256, platform, herdrEndpoint, startedAgentId, stoppedAgentId, outcome, sourceLog } };
}
