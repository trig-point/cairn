import { withSystemHome } from "@cairn/contract/config";
import { confirmConfigFileSurvives, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { isSameMove, readRecordEntries, resolveHostRecordPaths, type HostRecordEntry } from "@cairn/contract/host-record";
import { journalMatchesMove, readProgramRun, ROLE_MOVE_RUN } from "@cairn/contract/program-run";
import { applyGatewayRoleFiles, confirmGatewayRoleRollback, forgetGatewayRoleChange, planGatewayRoleChange, RoleRefusal, undoGatewayRoleFiles,
  type GatewayRoleRequest } from "./gateway-role-files.ts";
import { MemberHandoffPending } from "./member-handoff-guard.ts";
import { MoveProblem, withGatewayRecord } from "./model-gateway-update.ts";

type RoleStepContext = GatewayRoleRequest & Pick<Parameters<typeof withGatewayRecord>[0], "clock" | "progress"> & Readonly<{
  operations: ConfigWriteOperations;
}>;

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
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const kind = typeof code === "string" && /^(?:E[A-Z0-9]+|ERR_[A-Z0-9_]+)$/u.test(code) ? code
        : error instanceof Error ? error.constructor.name : typeof error;
      return { status: "refused", reason: `Could not change the gateway role files (${kind}).` } as const;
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
