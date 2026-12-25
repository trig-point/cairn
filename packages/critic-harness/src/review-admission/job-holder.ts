/** How a Windows launch row names the process that holds its job: no start time, so a reused PID only keeps the row. */
export function jobHolderRecord(pid: number): string {
  return `win32job:${pid}`;
}

export function jobHolderPid(birth: string | null | undefined): number | undefined {
  const pid = Number(/^win32job:([1-9]\d{0,9})$/u.exec(birth ?? "")?.[1]);
  return pid <= 2 ** 31 - 1 ? pid : undefined;
}

export type SeatLaunchRecord = ((pid: number | undefined, birth?: string | null) => void) & {
  readonly paid?: true;
  /** The launch's job reported that all its processes are gone. */
  readonly ended?: (() => void) | undefined;
};
