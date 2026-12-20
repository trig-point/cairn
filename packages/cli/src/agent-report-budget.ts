const MAX_REPORT_MILLISECONDS = 500;
const REPORT_EXIT_RESERVE_MILLISECONDS = 25;

export function armReportWatchdog(started: number, exit: () => void, now = () => performance.now()): (timeout: unknown) => void {
  let deadline = started + MAX_REPORT_MILLISECONDS;
  const shutdownAt = deadline - REPORT_EXIT_RESERVE_MILLISECONDS;
  const arm = () => {
    const remaining = Math.min(deadline, shutdownAt) - now();
    if (remaining <= 0) {
      exit();
      return undefined;
    }
    return setTimeout(exit, remaining);
  };
  let timer = arm();
  return timeout => {
    if (typeof timeout !== "number" || !Number.isFinite(timeout) || started + timeout >= deadline) return;
    deadline = started + timeout;
    clearTimeout(timer);
    timer = arm();
  };
}
