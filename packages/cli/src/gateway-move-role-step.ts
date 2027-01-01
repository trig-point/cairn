import { withSystemHome } from "@cairn/contract/config";
import { confirmConfigFileSurvives, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { GATEWAY_ROLE_DISCARD_COMMAND } from "@cairn/contract/gateway-move-state";
import { isSameMove, readRecordEntries, resolveHostRecordPaths, type HostRecordEntry } from "@cairn/contract/host-record";
import { journalMatchesMove, readProgramRun, ROLE_MOVE_RUN } from "@cairn/contract/program-run";
import { applyGatewayRoleFiles, checkRestoredGatewayRoleFiles, confirmGatewayRoleRollback, discardGatewayRolePlan, forgetGatewayRoleChange, gatewayRoleErrorKind, planGatewayRoleChange, readGatewayRolePlan, RoleRefusal, undoGatewayRoleFiles,
  type GatewayRoleRequest } from "./gateway-role-files.ts";
import { MemberHandoffPending, requireNoMemberHandoff } from "./member-handoff-guard.ts";
import { MoveProblem, withGatewayRecord } from "./model-gateway-update.ts";
import type { GatewayRoleRestart } from "./gateway-role-restart.ts";
import { stepReason } from "./gateway-restart-job.ts";

type RoleStepContext = GatewayRoleRequest & Pick<Parameters<typeof withGatewayRecord>[0], "clock" | "progress"> & Readonly<{
  operations: ConfigWriteOperations;
}>;

async function checkCleanupRecordAndJournal(environment: NodeJS.ProcessEnv, entry: HostRecordEntry, entries: readonly HostRecordEntry[], discard: boolean): Promise<void> {
  const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
  const open = entry.outcome === "open";
  const message = open ? "This machine still shows the move as open." : "This move has ended in the record.";
  if (journal.kind === "unreadable" || (journal.kind === "run" && journalMatchesMove(journal.run, entry) && journal.run.end === null)) {
    throw new RoleRefusal(`${message} Check cairn role-move status for the local journal's cairn role-move end command.`);
  }
  if (open) throw new RoleRefusal(`${message} Connect it to the host, wait a minute, then run this again.`);
  if (!discard && entry.outcome === "done" && entries.findLast(candidate => candidate.outcome === "started" || candidate.outcome === "done")?.machine !== entry.machine) {
    throw new RoleRefusal(`The gateway role now belongs to another machine. To keep the files as they are, run ${GATEWAY_ROLE_DISCARD_COMMAND}.`);
  }
}

async function restartCleanedGatewayRole(restart: (() => Promise<GatewayRoleRestart>) | undefined): Promise<void> {
  if (restart === undefined) throw new RoleRefusal("Gateway role restart is unavailable.");
  const result = await restart();
  if (result.status === "refused") throw new RoleRefusal(`Gateway role services did not restart. Services may be down. Run cleanup again. Reason: ${stepReason(result.reason)}`);
}

/** Runs with the move-run and install locks held by the local end command. */
export async function cleanEndedGatewayRolePlan({ environment, platform, writes, discard, removeRestartJob, restart, print }: Readonly<{
  environment: NodeJS.ProcessEnv; platform: NodeJS.Platform; writes: ConfigWriteOperations; discard: boolean;
  removeRestartJob: (entry: HostRecordEntry) => Promise<void>; restart: (() => Promise<GatewayRoleRestart>) | undefined; print: (line: string) => void;
}>): Promise<void> {
  const plan = await readGatewayRolePlan(environment);
  if (plan === undefined) { print("No saved gateway role plan."); return; }
  await requireNoMemberHandoff(environment);
  const { move } = plan;
  const entries = (await readRecordEntries(environment)).filter(entry => entry.role === "gateways");
  const entry = entries.find(({ number, at, machine, previousMachine }) =>
    number === move.number && at === move.recordAt && machine === move.to && previousMachine === move.from);
  if (entry !== undefined) await checkCleanupRecordAndJournal(environment, entry, entries, discard);
  if (entry?.outcome !== "went-back" && entry?.outcome !== "done") throw new RoleRefusal("The local record does not show this gateway move has ended.");
  await confirmConfigFileSurvives(resolveHostRecordPaths(environment).recordPath, writes);
  const scope = entries.at(-1) === entry ? "current" : "older";
  await removeRestartJob(entry);
  if (discard) {
    const files = await discardGatewayRolePlan(environment, move, writes);
    print("Discarded the gateway role plan. Files left as they are:");
    for (const file of files) print(file);
    if (plan.rollback === "restart-pending") print("The gateway role services still need a restart.");
    return;
  }
  if (entry.outcome === "went-back") {
    let restored;
    try {
      restored = await undoGatewayRoleFiles(environment, move, platform, writes, scope);
      if (plan.rollback === "restart-pending") await checkRestoredGatewayRoleFiles(plan, environment, writes);
    } catch (error) {
      if (error instanceof RoleRefusal) throw new RoleRefusal(`${error.message} To keep the files as they are, run ${GATEWAY_ROLE_DISCARD_COMMAND}.`);
      throw error;
    }
    if (restored.status === "restart-pending") {
      await restartCleanedGatewayRole(restart);
      await confirmGatewayRoleRollback(environment, move, writes, scope);
    }
  }
  await forgetGatewayRoleChange(environment, move, entry.outcome, writes, scope);
  print("Cleaned up the gateway role plan.");
}

/** Local write-role-files actions, including restart confirmation on the way back. */
export function gatewayMoveRoleStep({ environment: supplied, move, platform, operations: writes, ...context }: RoleStepContext) {
  const environment = withSystemHome(supplied);
  const readMove = async () => {
    const entries = (await readRecordEntries(environment)).filter(({ role }) => role === "gateways");
    const entry = entries.find(({ number, at, machine, previousMachine }) =>
      number === move.number && at === move.recordAt && machine === move.to && previousMachine === move.from);
    return { entry, latest: entries.at(-1) === entry };
  };

  async function requireMove() {
    const before = await readMove();
    const refusal = "The local gateway record does not permit this move step.";
    if (before.entry === undefined || move.from === move.to) throw new RoleRefusal(refusal);
    await confirmConfigFileSurvives(resolveHostRecordPaths(environment).recordPath, writes);
    const after = await readMove();
    if (after.entry === undefined || !isSameMove(before.entry, after.entry) || before.entry.outcome !== after.entry.outcome
      || before.latest !== after.latest) throw new RoleRefusal(refusal);
    return { entry: after.entry, scope: after.latest ? "current" : "older" } as const;
  }

  async function goingBack(entry: HostRecordEntry): Promise<boolean> {
    const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
    if (reading.kind === "unreadable") throw new RoleRefusal("The local move journal could not be read.");
    return reading.kind === "run" && journalMatchesMove(reading.run, entry) && reading.run.direction === "back";
  }

  async function requireRollback() {
    const { entry, scope } = await requireMove();
    if (entry.outcome !== "went-back" && (scope !== "current" || entry.outcome !== "open" || !await goingBack(entry))) {
      throw new RoleRefusal("The gateway move is not going back.");
    }
    return { outcome: entry.outcome, scope };
  }

  async function locked<Result>(work: () => Promise<Result>) {
    try {
      return await withGatewayRecord({ ...context, environment }, "cairn role-move gateways", work, "stop");
    } catch (error) {
      if (error instanceof RoleRefusal || error instanceof MoveProblem || error instanceof MemberHandoffPending) {
        return { status: "refused", reason: error.message } as const;
      }
      return { status: "refused", reason: `Could not change the gateway role files (${gatewayRoleErrorKind(error)}).` } as const;
    }
  }

  return {
    apply: () => locked(async () => {
      const { entry, scope } = await requireMove();
      if (scope !== "current" || entry.outcome !== "open" || await goingBack(entry)) throw new RoleRefusal("The gateway move is not open for writing.");
      const planned = await planGatewayRoleChange({ ...context, environment, move, platform });
      return planned.status === "refused" ? planned : await applyGatewayRoleFiles(planned.plan, platform, environment, writes);
    }),
    undo: () => locked(async () => {
      const { scope } = await requireRollback();
      return undoGatewayRoleFiles(environment, move, platform, writes, scope);
    }),
    // Called after the separate restart job reports done and releases its install lock.
    confirmRestart: () => locked(async () => {
      const { outcome, scope } = await requireRollback();
      const status = await confirmGatewayRoleRollback(environment, move, writes, scope);
      if (outcome === "went-back") await forgetGatewayRoleChange(environment, move, "went-back", writes, scope);
      return { status } as const;
    }),
    forget: () => locked(async () => {
      const { entry: { outcome }, scope } = await requireMove();
      if (outcome !== "done" && outcome !== "went-back") throw new RoleRefusal("The gateway move has not finished.");
      await forgetGatewayRoleChange(environment, move, outcome, writes, scope);
      return { status: "forgotten" } as const;
    }),
  };
}
