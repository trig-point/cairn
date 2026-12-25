import { join } from "node:path";

export function windowsAttemptDirectory(accountHome: string, run: string, pathJoin = join): string {
  if (!/^[1-9][0-9]*-[1-9][0-9]*(?:-previous-release)?$/u.test(run)) throw new Error("Invalid Windows install attempt");
  return pathJoin(accountHome, `.cairn-nightly-windows-${run}${process.env.CAIRN_PRODUCT_PAIR === "windows-host" ? "-pair" : ""}`);
}

export function windowsHarnessDirectory(accountHome: string, run: string, pathJoin = join): string {
  return pathJoin(windowsAttemptDirectory(accountHome, run, pathJoin), "harness");
}

export const windowsEvidenceStaging = (temp: string, run: string): string => join(temp, `cairn-evidence-staging-${run}`);
