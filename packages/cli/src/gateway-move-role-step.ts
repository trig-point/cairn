import { withSystemHome } from "@cairn/contract/config";
import { confirmConfigFileSurvives, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { isSameMove, readRecordEntries, resolveHostRecordPaths, type HostRecordEntry } from "@cairn/contract/host-record";
import { journalMatchesMove, readProgramRun, ROLE_MOVE_RUN } from "@cairn/contract/program-run";
import { createWindowsConfigWriteOperations } from "@cairn/host-service";
import { applyGatewayRoleFiles, confirmGatewayRoleRollback, forgetGatewayRoleChange, planGatewayRoleChange, RoleRefusal, undoGatewayRoleFiles,
  type GatewayRoleRequest } from "./gateway-role-files.ts";
import type { GatewayRoleRestart } from "./gateway-role-restart.ts";
import { MoveProblem, withGatewayRecord } from "./model-gateway-update.ts";

type RoleStepContext = GatewayRoleRequest & Pick<Parameters<typeof withGatewayRecord>[0], "clock" | "progress"> & Readonly<{
  operations?: ConfigWriteOperations;
  /** Runs under the install lock and returns once the restored services are ready. */
  restart: () => Promise<GatewayRoleRestart>;
}>;

/** Local write-role-files actions, including restart confirmation on the way back. */
export function gatewayMoveRoleStep({ environment: supplied, move, platform, operations, restart, ...context }: RoleStepContext) {
  const environment = withSystemHome(supplied);
  const writes = operations ?? (platform === "win32" ? createWindowsConfigWriteOperations() : undefined);
  const current = async () => (await readRecordEntries(environment)).findLast(({ role }) => role === "gateways");

  async function requireMove(): Promise<HostRecordEntry> {
    const before = await current();
    const refusal = "The local gateway record does not permit this move step.";
    if (before?.number !== move.number || before.at !== move.recordAt || before.machine !== move.to || before.previousMachine !== move.from
      || move.from === move.to) throw new RoleRefusal(refusal);
    await confirmConfigFileSurvives(resolveHostRecordPaths(environment).recordPath, writes);
    const after = await current();
    if (after === undefined || !isSameMove(before, after) || before.outcome !== after.outcome) throw new RoleRefusal(refusal);
    return after;
  }

  async function goingBack(entry: HostRecordEntry): Promise<boolean> {
    const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
    if (reading.kind === "unreadable") throw new RoleRefusal("The local move journal could not be read.");
    return reading.kind === "run" && journalMatchesMove(reading.run, entry) && reading.run.direction === "back";
  }

  async function locked<Result>(work: () => Promise<Result>) {
    try {
      return await withGatewayRecord({ ...context, environment }, "cairn role-move gateways", work, "stop");
    } catch (error) {
      return { status: "refused", reason: error instanceof RoleRefusal || error instanceof MoveProblem ? error.message
        : "Could not change the gateway role files." } as const;
    }
  }

  return {
    apply: () => locked(async () => {
      const entry = await requireMove();
      if (entry.outcome !== "open" || await goingBack(entry)) throw new RoleRefusal("The gateway move is not open for writing.");
      const planned = await planGatewayRoleChange({ ...context, environment, move, platform });
      return planned.status === "refused" ? planned : await applyGatewayRoleFiles(planned.plan, platform, environment, writes);
    }),
    undo: () => locked(async () => {
      const entry = await requireMove();
      if (entry.outcome !== "went-back" && (entry.outcome !== "open" || !await goingBack(entry))) {
        throw new RoleRefusal("The gateway move is not going back.");
      }
      const restored = await undoGatewayRoleFiles(environment, move, platform, writes);
      if (restored.status === "nothing-saved") return restored;
      if (restored.status === "restored") {
        const result = await restart();
        if (result.status !== "running") throw new RoleRefusal("The gateway role services did not restart.");
        await confirmGatewayRoleRollback(environment, move, writes);
      }
      if ((await requireMove()).outcome === "went-back") await forgetGatewayRoleChange(environment, move, "went-back", writes);
      return { status: "restored" } as const;
    }),
    forget: () => locked(async () => {
      const { outcome } = await requireMove();
      if (outcome !== "done" && outcome !== "went-back") throw new RoleRefusal("The gateway move has not finished.");
      await forgetGatewayRoleChange(environment, move, outcome, writes);
      return { status: "forgotten" } as const;
    }),
  };
}
