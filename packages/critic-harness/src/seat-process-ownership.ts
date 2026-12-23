import { inspectReviewProcess, reviewProcessCensus } from "./review-admission/calibration-processes.ts";
import { inspectProcessOwnership } from "./review-admission/process-ownership.ts";

export function reviewProcessBaseline(census = reviewProcessCensus, inspectProcess = inspectReviewProcess) {
  const births = new Set(census("launch").after.filter(row => !row.vanished).map(row => row.birth));
  return (pid: number) => {
    const root = inspectProcess(pid);
    if (!root?.live || births.has(root.birth) || root.parentPid !== process.pid || root.group !== pid ||
      root.session !== pid) throw new Error("Review launch identity unverified");
    const owned = new Set([root.birth]);
    return {
      birth: root.birth,
      inspect: () => inspectProcessOwnership(census("drain"), owned, new Set([pid])),
    };
  };
}
