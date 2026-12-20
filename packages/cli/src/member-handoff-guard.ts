import { createHash } from "node:crypto";
import { protectInstallLock, readRunLockHolder, tryTakeRunLock } from "@cairn/host-service";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS, MEMBER_INSTALL_POLL_MILLISECONDS, installLockDiagnosticPaths, resolveHostInstallPaths, resolveSetupLockPath } from "@cairn/contract/install-config";

export class MemberHandoffPending extends Error {}

export function memberHandoffPath(environment: ConfigEnvironment): string {
  return join(resolveHostInstallPaths(environment, "").cairnState, "member-handoff.json");
}

export async function requireNoMemberHandoff(environment: ConfigEnvironment): Promise<void> {
  try { await lstat(memberHandoffPath(environment)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  throw new MemberHandoffPending("Recover the connector handoff first.");
}

export function memberHandoffLockFiles(environment: ConfigEnvironment): string[] {
  const install = resolveHostInstallPaths(environment, "").lockPath;
  return [resolveSetupLockPath(environment), install].flatMap(lock => {
    const { holderPath, witnessPath } = installLockDiagnosticPaths(lock);
    return [holderPath, ...[lock, witnessPath].flatMap(path => ["", "-wal", "-shm", "-journal"].map(suffix => path + suffix))];
  });
}

type AdmissionMember = readonly [nodeId: string, uplinkUrl: string, reviewResearchHost: string, secret: string];

function admissionWaitIdentity(environment: ConfigEnvironment, member?: AdmissionMember) {
  const path = resolveSetupLockPath(environment) + ".admission";
  const command = member === undefined ? "admission " : "admission " + createHash("sha256").update(JSON.stringify(member)).digest("hex");
  return { path, command };
}

export async function takeSetupAdmissionWait(environment: ConfigEnvironment, member: AdmissionMember) {
  const { path, command } = admissionWaitIdentity(environment, member);
  const attempt = await tryTakeRunLock(path, command);
  if (attempt.kind !== "held") throw new Error("Cannot mark setup admission wait.");
  try {
    await protectInstallLock(path);
    if ((await readRunLockHolder(path))?.command !== command) throw new Error("Cannot mark setup admission wait.");
  }
  catch (error) { attempt.lock.release(); throw error; }
  return attempt.lock;
}

export async function setupAdmissionWaiting(environment: ConfigEnvironment, member?: AdmissionMember): Promise<boolean> {
  const { path, command } = admissionWaitIdentity(environment, member);
  const holder = await readRunLockHolder(path);
  return member === undefined ? holder?.command.startsWith(command) === true : holder?.command === command;
}

export function waitForAdmissionLock(path: string, context: ProgressContext & { clock?: AdmissionClock | undefined; signal?: AbortSignal | undefined }) {
  const clock = context.clock ?? admissionClock;
  const signal = context.signal ?? new AbortController().signal;
  return installWait(context, "settling member admission", clock, async () => {
    const deadline = clock.now() + MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS;
    for (;;) {
      signal.throwIfAborted();
      const lock = await tryTakeRunLock(path, "settling member admission");
      const left = deadline - clock.now();
      if (lock.kind !== "busy" || left <= 0) return lock;
      await clock.wait(Math.min(MEMBER_INSTALL_POLL_MILLISECONDS, left), signal);
    }
  });
}
