import { userInfo } from "node:os";
import { join } from "node:path";
import { accountStateFolder } from "@cairn/contract/config";
import { REVIEW_ADMISSION_DIRECTORY } from "@cairn/contract/host-state-list";
import { reviewAdmissionPlatform, type ProcessEvidence } from "./platform.ts";

export type { ProcessEvidence } from "./platform.ts";

export function reviewProcessIdentity(pid: number, remainingMs = 1_000): ProcessEvidence {
  return reviewAdmissionPlatform.inspect(pid, remainingMs);
}

export function reviewBootIdentity(): string {
  return reviewAdmissionPlatform.boot();
}

export function installedAdmissionDirectory(home = userInfo().homedir): string {
  return join(accountStateFolder(home), REVIEW_ADMISSION_DIRECTORY);
}

export function privateReviewFile(path: string, inspectAcl = true): string {
  return reviewAdmissionPlatform.file(path, inspectAcl);
}

export function sameReviewFile(recorded: string, current: string): boolean {
  return reviewAdmissionPlatform.sameFile(recorded, current);
}

export function withReviewLaunchLock<TResult>(file: string, identity: string, action: () => TResult, remainingMs?: number): TResult {
  return reviewAdmissionPlatform.lock(file, identity, action, remainingMs);
}
