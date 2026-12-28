import { stat, statfs } from "node:fs/promises";
import type { DiskSpace, MachineDisks } from "@cairn/contract";

const REFRESH_MS = 60_000;
/** A disk that hangs answers nothing, so its last value stops counting. */
const TTL_MS = 3 * REFRESH_MS;

type Folders = Readonly<{ state: string; lanes: string }>;
type Probe = Readonly<{ device: number; space: DiskSpace }>;

async function probeDisk(folder: string): Promise<Probe> {
  const [{ dev }, disk] = await Promise.all([stat(folder), statfs(folder)]);
  return { device: dev, space: { freeBytes: disk.bsize * disk.bavail, totalBytes: disk.bsize * disk.blocks } };
}

/** One folder's disk. Each has its own turn, so a folder that hangs never holds up the other. */
function folderDisk(use: keyof Folders, read: () => Promise<Probe>, onDiagnostic: (message: string, cause?: unknown) => void) {
  let latest: Readonly<{ at: number; device: number | undefined; space: DiskSpace | undefined }> | undefined;
  let startedAt: number | undefined;
  let pending = false;
  let failing = false;

  async function refresh(at: number): Promise<void> {
    try {
      latest = { at, ...await read() };
      failing = false;
    } catch (error: unknown) {
      // Once per failure, not once a minute.
      if (!failing) onDiagnostic(`The ${use} disk could not be read`, error);
      failing = true;
      latest = { at, device: latest?.device, space: undefined };
    }
    pending = false;
  }

  return (at: number) => {
    startedAt ??= at;
    if (!pending && (latest === undefined || at - latest.at >= REFRESH_MS)) {
      pending = true;
      void refresh(at);
    }
    return {
      settled: latest !== undefined || at - startedAt > TTL_MS,
      device: latest?.device,
      space: latest !== undefined && at - latest.at <= TTL_MS ? latest.space : undefined,
    };
  };
}

/** Answers with the last reading and never waits for a disk: a heartbeat calls it. */
export function machineDiskReader(folders: Folders, onDiagnostic: (message: string, cause?: unknown) => void,
  probe = probeDisk, now = () => performance.now()): () => MachineDisks | undefined {
  const readState = folderDisk("state", () => probe(folders.state), onDiagnostic);
  const readLanes = folderDisk("lanes", () => probe(folders.lanes), onDiagnostic);
  const current = () => {
    const at = now();
    const [state, lanes] = [readState(at), readLanes(at)];
    // Until both have answered, one disk could look like two.
    if (!state.settled || !lanes.settled) return undefined;
    if (state.device !== undefined && state.device === lanes.device) return { state: state.space ?? lanes.space ?? null };
    return { state: state.space ?? null, lanes: lanes.space ?? null };
  };
  current();
  return current;
}
