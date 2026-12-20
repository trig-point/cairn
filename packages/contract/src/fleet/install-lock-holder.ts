export type InstallLockHolder = Readonly<{ pid: number; command: string; acquiredAt: string }>;

export function parseInstallLockHolder(value: unknown): InstallLockHolder | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { pid, command, acquiredAt } = value as Record<string, unknown>;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) return undefined;
  if (typeof command !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9 -]{0,79}$/u.test(command)) return undefined;
  if (typeof acquiredAt !== "string" || acquiredAt.length !== 24) return undefined;
  const time = Date.parse(acquiredAt);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== acquiredAt) return undefined;
  return { pid, command, acquiredAt };
}
