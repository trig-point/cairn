import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { absentPathIdentity, accountStateFolder } from "@cairn/contract/config";

export { absentPathIdentity } from "@cairn/contract/config";

export function reviewRoundDirectory(environment: NodeJS.ProcessEnv, home = environment.HOME || homedir()): string {
  return environment.CAIRN_REVIEW_ROUND_TOKEN_DIR ?? join(accountStateFolder(home), "review-round-overrides");
}

export type ReviewRoundDestination =
  | Readonly<{ kind: "resolved"; directory: string; digest: string; uid: number }>
  | Readonly<{ kind: "refused"; reason: "windows-destination-unsupported" }>;

export function reviewRoundDestination(path: string, platform = process.platform): ReviewRoundDestination {
  const uid = process.geteuid?.();
  if (platform === "win32" || uid === undefined) return { kind: "refused", reason: "windows-destination-unsupported" };
  const directory = absentPathIdentity(path);
  const identity = JSON.stringify(["cairn.review-round-destination.v1", directory, "uid", String(uid)]);
  const digest = createHash("sha256").update(identity).digest("hex");
  return { kind: "resolved", directory, uid, digest };
}
