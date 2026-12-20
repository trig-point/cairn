import { inspectReviewProcess, reviewProcessCensus } from "./review-admission/calibration-processes.ts";
import { inspectProcessOwnership, learnProcessDescendants } from "./review-admission/process-ownership.ts";

const seats = new Set<Set<string>>();
let activeSeats = 0;

export function rememberReviewPreparation(pid: number | undefined): void {
  if (activeSeats === 0 || pid === undefined) return;
  const root = inspectReviewProcess(pid);
  if (root?.live && root.parentPid === process.pid && root.group === pid) seats.add(new Set([root.birth]));
}

export function reviewProcessBaseline(census = reviewProcessCensus, inspectProcess = inspectReviewProcess) {
  const baseline = census("launch");
  const byPid = new Map(baseline.stable.map(row => [row.pid, row]));
  const reapers = new Set<string>();
  if (process.platform === "linux") {
    for (let pid = process.pid; pid > 0;) {
      const row = byPid.get(pid);
      if (!row?.live || row.parentPid === undefined || reapers.has(row.birth)) throw new Error("Review ancestors unverified");
      reapers.add(row.birth);
      pid = row.parentPid;
    }
    const init = byPid.get(1);
    if (!init?.live) throw new Error("Review process namespace unverified");
    reapers.add(init.birth);
  }
  const births = new Set(baseline.after.filter(row => !row.vanished).map(row => row.birth));
  return (pid: number) => {
    const root = inspectProcess(pid);
    if (!root?.live || births.has(root.birth) || root.parentPid !== process.pid || root.group !== pid ||
      root.session !== pid) throw new Error("Review launch identity unverified");
    const owned = new Set([root.birth]);
    seats.add(owned);
    activeSeats += 1;
    return {
      birth: root.birth,
      inspect(this: void) {
        const observation = census("drain");
        const peers = new Set<string>();
        for (const seat of seats) {
          if (seat === owned) continue;
          learnProcessDescendants(observation.stable, seat);
          for (const birth of seat) peers.add(birth);
        }
        const ownership = inspectProcessOwnership(observation, owned, new Set([pid]), reapers, births, peers);
        const otherGroupMembers = observation.after.some(row => row.live && row.pid !== pid && row.group === pid);
        return { ...ownership, otherGroupMembers };
      },
      finish() {
        activeSeats -= 1;
        if (activeSeats === 0) seats.clear();
      },
    };
  };
}
