import { MemberHandoffPending, requireNoMemberHandoff } from "./member-handoff-guard.ts";
import { describeLockRefusal, protectInstallLock, takePrivateRunLock } from "@cairn/host-service";
import { lstat } from "node:fs/promises";
import type { AdmitContext } from "./install-shared-types.ts";
import { admissionClock } from "./admission-probe.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { validInstallerNodeId } from "./admit-arguments.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { revokeMachine } from "./revoke.ts";
import { installedMember, printMemberRevoke, requestMemberRevoke } from "./member-revoke.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";

export const REVOKE_USAGE = "  cairn revoke <node> [--restart-sidecar]";

export async function runRevokeCommand(args: readonly string[], context: AdmitContext & ProgressContext): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  const print = context.print ?? ((line: string) => process.stdout.write(`${line}\n`));
  try {
    const paths = resolveHostInstallPaths(context.environment, "");
    if (args.length === 0) { exitCode = await revokeSelf(context, paths, print); return exitCode; }
    if ((await revokeRecord(paths.recordPath)).member !== undefined) {
      print("Run named revocation on the host"); print(REVOKE_USAGE); exitCode = 2; return exitCode;
    }
    const nodeId = args[0];
    if (nodeId === undefined || !validInstallerNodeId(nodeId) || args.length > 2 || args.length === 2 && args[1] !== "--restart-sidecar") {
      print(REVOKE_USAGE); exitCode = 2; return exitCode;
    }
    const outcome = await installWait(context, "revoking machine", context.hostAdmission?.clock ?? admissionClock,
      () => revokeMachine(nodeId, context, { restartSidecar: args[1] === "--restart-sidecar" }), result => result.complete);
    print(`Registry ${outcome.registry}: ${nodeId}`);
    if (outcome.registry !== "refused") {
      print(`Live teardown ${outcome.teardown}`);
      print(outcome.cleanup === "not-configured" ? "Balancer cleanup not configured" : `Balancer cleanup ${outcome.cleanup}`);
    }
    if (outcome.teardown === "confirmed" && outcome.cleanup !== "not-configured") print("Relay streams close within 5 s of commit");
    if (outcome.reason !== undefined) print(outcome.reason);
    exitCode = outcome.complete ? 0 : 1;
    return exitCode;
  } catch (error) {
    if (error instanceof MemberHandoffPending || error instanceof RevokeRecordError) { print(error.message); return exitCode; }
    throw error;
  } finally { await emitCommandRun("revoke-command.ts", started, exitCode, context.environment); }
}

async function revokeSelf(context: AdmitContext & ProgressContext, paths: ReturnType<typeof resolveHostInstallPaths>, print: (line: string) => void): Promise<number> {
  await requireNoMemberHandoff(context.environment);
  if (!(await revokeRecord(paths.recordPath)).member) { print(REVOKE_USAGE); return 2; }
  const attempt = await takePrivateRunLock(paths.lockPath);
  if (attempt.kind !== "held") { print(attempt.kind === "busy" ? "Install is already running." : describeLockRefusal(attempt)); return 1; }
  try {
    await protectInstallLock(paths.lockPath);
    await requireNoMemberHandoff(context.environment);
    const metadata = (await revokeRecord(paths.recordPath)).member;
    if (metadata === undefined) { print(REVOKE_USAGE); return 2; }
    const result = await installWait(context, "revoking member", context.hostAdmission?.clock ?? admissionClock, async () => {
      const member = await installedMember(context.environment, metadata);
      return member === undefined ? { kind: "unconfirmed" as const } : requestMemberRevoke(member);
    }, outcome => outcome.kind === "committed").catch(() => ({ kind: "unconfirmed" as const }));
    printMemberRevoke(metadata.nodeId, result, print);
    return result.kind === "committed" ? 0 : 1;
  } finally { attempt.lock.release(); }
}

class RevokeRecordError extends Error {}

async function revokeRecord(path: string) {
  try {
    if (!(await lstat(path)).isFile()) throw new Error("Not a regular file");
    const problems: string[] = [];
    const record = await readInstallRecord(path, problems);
    if (problems.length === 0) return record;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { member: undefined }; }
  throw new RevokeRecordError("Cannot read the install record.");
}
