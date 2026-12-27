import { machineUpdateLine, type MachineUpdateRun } from "@cairn/contract";
import type { AttributedAgentFeedStatusMessage } from "./feed/types.ts";

export type DirectorMachine = Readonly<{ name: string; connected: boolean; build?: string; update?: string }>;

/** The fleet as the page is sent it: the same feed statuses and update runs. */
export function directorMachines(statuses: readonly AttributedAgentFeedStatusMessage[],
  runs: readonly MachineUpdateRun[] | undefined): DirectorMachine[] | undefined {
  if (runs === undefined) return undefined;
  return statuses.map(({ nodeId, message }) => {
    const cairn = message.harness?.report?.cairn;
    const update = machineUpdateLine(message, runs.find(run => run.nodeId === nodeId));
    return {
      name: message.machineName ?? nodeId,
      connected: message.status === "feed-available",
      ...(cairn?.status === "read" ? { build: cairn.value.build } : {}),
      ...(update === undefined ? {} : { update }),
    };
  });
}
