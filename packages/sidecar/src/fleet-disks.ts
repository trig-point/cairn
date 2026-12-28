import { DISK_NAMES, DISK_NOT_READ, diskSpaceText, judgeDisk, type FleetHealthSnapshotMessage, type LowDiskLimit, type MachineDisks } from "@cairn/contract";

type ObservedDisks = Readonly<{ receivedAt: number; sample: Readonly<{ disks?: MachineDisks | undefined }> }>;
export type DiskRow = NonNullable<FleetHealthSnapshotMessage["disks"]>[number];

/** One row for each machine, two where lanes work on another disk. A row without `space` was not read. */
export function fleetDisks(members: Iterable<string>, loadFor: (nodeId: string) => ObservedDisks | undefined,
  { limit, ttlMs, nameFor }: Readonly<{ limit: LowDiskLimit; ttlMs: number; nameFor: (nodeId: string) => string | undefined }>, now = performance.now()): DiskRow[] {
  return [...members].flatMap(nodeId => {
    const observation = loadFor(nodeId);
    const age = observation === undefined ? 0 : Math.max(0, Math.floor(now - observation.receivedAt));
    const disks = age < ttlMs ? observation?.sample.disks : undefined;
    const evidence = disks === undefined ? { ageMs: 0, expiresInMs: 0 } : { ageMs: age, expiresInMs: Math.floor(ttlMs - age) };
    return (["state", "lanes"] as const).flatMap((use): DiskRow[] => {
      const space = disks?.[use];
      if (use === "lanes" && space === undefined) return [];
      return [{ nodeId, name: nameFor(nodeId) ?? nodeId, use, ...evidence, ...(space ? { space: judgeDisk(space, limit) } : {}) }];
    });
  });
}

/** One machine's disks as one line for the director. */
export function diskLine(rows: readonly DiskRow[], nodeId: string): string {
  const own = rows.filter(row => row.nodeId === nodeId);
  const text = ({ space }: DiskRow) => space === undefined ? DISK_NOT_READ : `${diskSpaceText(space)}${space.low ? ", low" : ""}`;
  if (own.length === 0) return DISK_NOT_READ;
  return own.map(row => row.use === "state" ? text(row) : `${DISK_NAMES[row.use]}: ${text(row)}`).join("; ");
}
