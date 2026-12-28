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

/** Answers with the last reading and never waits for a disk: a heartbeat calls it. */
export function machineDiskReader(folders: Folders, onDiagnostic: (message: string, cause?: unknown) => void,
  probe = probeDisk, now = () => performance.now()): () => MachineDisks | undefined {
  const failing = new Set<string>();
  let latest: Readonly<{ disks: MachineDisks; at: number }> | undefined;
  let startedAt: number | undefined;
  let pending = false;

  async function read(use: keyof Folders): Promise<Probe | undefined> {
    try {
      const reading = await probe(folders[use]);
      failing.delete(use);
      return reading;
    } catch (error: unknown) {
      // Once per failure, not once a minute.
      if (!failing.has(use)) onDiagnostic(`The ${use} disk could not be read`, error);
      failing.add(use);
      return undefined;
    }
  }

  async function refresh(at: number): Promise<void> {
    const [state, lanes] = await Promise.all([read("state"), read("lanes")]);
    const same = state !== undefined && state.device === lanes?.device;
    latest = { at, disks: { state: state?.space ?? null, ...(same ? {} : { lanes: lanes?.space ?? null }) } };
    pending = false;
  }

  const current = () => {
    const at = now();
    if (!pending && (startedAt === undefined || at - startedAt >= REFRESH_MS)) {
      pending = true;
      startedAt = at;
      void refresh(at);
    }
    return latest !== undefined && at - latest.at <= TTL_MS ? latest.disks : undefined;
  };
  current();
  return current;
}
