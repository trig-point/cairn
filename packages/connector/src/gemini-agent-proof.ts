import { lstat, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withWindowsScriptSignal } from "@cairn/host-service";
import type { ProcessIdentity } from "./agent-identities.ts";
import type { ProcessReadBounds } from "./agent-process-reader.ts";
import { writeFileDurablyExclusive } from "./durable-write.ts";
import type { GeminiChildEnvironment, readGeminiChildEnvironment } from "./gemini-launch-env.ts";
import type { LaunchMarker } from "./managed-pane-launch.ts";
import type { WindowsPrivacy } from "./model-gateway/windows-privacy.ts";
import type { ProcessTableRow } from "./process-table-rows.ts";

/**
 * What the Windows starter writes about the agy child it started, as JSON at the marker's `record`
 * path, in a folder only this user can use. The two clock readings are taken around the start.
 */
export type GeminiStarterRecord = Readonly<{
  processId: number;
  argvDigest: string;
  clockBeforeStartMs: number;
  clockAfterStartMs: number;
}>;

const RECORD_BYTE_LIMIT = 4_096;
const START_WINDOW_SLACK_MS = 1_000;

/** The gateway's owner-only checks. Making an existing folder "private" refuses one that is not already so. */
export type StarterRecordPrivacy = Pick<WindowsPrivacy, "fileIsPrivate" | "makePrivateDirectory">;

export type GeminiAgentProofPorts = Readonly<{
  platform: NodeJS.Platform;
  readEnvironment: typeof readGeminiChildEnvironment;
  /** Without it no record is accepted. */
  windowsPrivacy: StarterRecordPrivacy | undefined;
  onDiagnostic: (message: string, error?: unknown) => void;
  bounds?: ProcessReadBounds | undefined;
}>;

/** Whether this process is the Gemini agent of this marker; undefined when that can't be read, or isn't written yet. */
export async function isMarkedGeminiAgent(marker: LaunchMarker & Readonly<{ childEnv: GeminiChildEnvironment }>,
  agent: ProcessIdentity, ports: GeminiAgentProofPorts): Promise<boolean | undefined> {
  if (ports.platform === "win32") return await matchesStarterRecord(marker, agent, ports);
  const owner = await readFile(join(dirname(marker.link), "pid"), { encoding: "utf8", signal: ports.bounds?.signal });
  return Number(owner) === agent.pid && await ports.readEnvironment(agent.pid, marker.childEnv, ports.bounds);
}

/** Windows never reads another process's environment: the starter's record stands in for it. */
async function matchesStarterRecord(marker: LaunchMarker, agent: ProcessIdentity, ports: GeminiAgentProofPorts): Promise<boolean | undefined> {
  const path = marker.record;
  if (path === undefined) return false;
  try {
    const record = await readStarterRecord(path, ports);
    if (record === undefined || record.processId !== agent.pid || record.argvDigest !== marker.argvDigest) return false;
    // The first start time read is kept beside the record, so a restarted connector compares exactly too.
    const firstRead = `${path}.started`;
    const kept = await readFile(firstRead, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (kept !== undefined) return kept === String(agent.startedAtMs);
    if (agent.startedAtMs < record.clockBeforeStartMs - START_WINDOW_SLACK_MS
      || agent.startedAtMs > record.clockAfterStartMs + START_WINDOW_SLACK_MS) return false;
    const written = writeFileDurablyExclusive(firstRead, String(agent.startedAtMs), 0o600);
    return written.written || await readFile(firstRead, "utf8") === String(agent.startedAtMs);
  } catch (error) {
    // The starter writes it just after agy appears, so a missing record means "not yet".
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    ports.onDiagnostic("The Gemini starter record could not be read", error);
    return false;
  }
}

async function readStarterRecord(path: string, ports: GeminiAgentProofPorts): Promise<GeminiStarterRecord | undefined> {
  const folder = dirname(path);
  const [folderStat, fileStat] = [await lstat(folder), await lstat(path)];
  if (!folderStat.isDirectory() || !fileStat.isFile() || fileStat.size > RECORD_BYTE_LIMIT) return undefined;
  const privacy = ports.windowsPrivacy;
  if (privacy === undefined) return undefined;
  const isPrivate = async () => await privacy.makePrivateDirectory(folder) && await privacy.fileIsPrivate(path);
  const { bounds } = ports;
  if (!(bounds === undefined ? await isPrivate() : await withWindowsScriptSignal(AbortSignal.any([
    AbortSignal.timeout(Math.max(0, Math.floor(bounds.timeoutMs))), ...(bounds.signal === undefined ? [] : [bounds.signal]),
  ]), isPrivate))) return undefined;
  const value = JSON.parse(await readFile(path, "utf8")) as Partial<GeminiStarterRecord> | null;
  return value !== null && Number.isSafeInteger(value.processId) && typeof value.argvDigest === "string"
    && Number.isFinite(value.clockBeforeStartMs) && Number.isFinite(value.clockAfterStartMs)
    && value.clockBeforeStartMs! <= value.clockAfterStartMs! ? value as GeminiStarterRecord : undefined;
}

/**
 * The running Herdr on Windows: the parent of a pane's shell, read from the process table without
 * opening Herdr's pipe. A parent younger than the shell is another process on a reused ID.
 */
export function windowsHerdrIdentity(rows: readonly ProcessTableRow[], shellPid: number): string | undefined {
  const shell = rows.find(row => row.pid === shellPid);
  if (shell?.kind !== "valid") return undefined;
  const parent = rows.find(row => row.pid === shell.parentPid);
  return parent?.kind === "valid" && parent.startedAtMs <= shell.startedAtMs
    ? `windows:${parent.pid}:${parent.startedAtMs}` : undefined;
}
