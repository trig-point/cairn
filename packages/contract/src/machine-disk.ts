export type DiskSpace = Readonly<{ freeBytes: number; totalBytes: number }>;

/** `state` holds Cairn's own data, `lanes` the folders lanes work in. Null could not be read; no `lanes` means the same disk. */
export type MachineDisks = Readonly<{ state: DiskSpace | null; lanes?: DiskSpace | null }>;

export type LowDiskLimit = Readonly<{ freeGigabytes: number; freePercent: number }>;
export const DEFAULT_LOW_DISK_LIMIT: LowDiskLimit = { freeGigabytes: 20, freePercent: 5 };

const GIGABYTE = 1_000_000_000;
/** An alert closes only this far above the limit, so a disk that swings around it rings once. */
const RECOVERED_FACTOR = 1.1;

export type JudgedDisk = DiskSpace & Readonly<{ limitBytes: number; low: boolean; recovered: boolean }>;

/** The larger of the two limits holds. Only the host calls this; every reader takes its answer. */
export function judgeDisk({ freeBytes, totalBytes }: DiskSpace, limit: LowDiskLimit): JudgedDisk {
  const limitBytes = Math.floor(Math.max(limit.freeGigabytes * GIGABYTE, totalBytes * limit.freePercent / 100));
  return { freeBytes, totalBytes, limitBytes, low: freeBytes < limitBytes, recovered: freeBytes >= Math.floor(limitBytes * RECOVERED_FACTOR) };
}

function diskSize(bytes: number): string {
  return bytes < GIGABYTE ? `${Math.floor(bytes / 1_000_000)} MB` : `${Math.floor(bytes / GIGABYTE)} GB`;
}

export function diskSpaceText({ freeBytes, totalBytes }: DiskSpace): string {
  return `${diskSize(freeBytes)} free of ${diskSize(totalBytes)}`;
}

export const DISK_NOT_READ = "Not read";
export const DISK_NAMES = { state: "Disk", lanes: "Lanes disk" } as const;
