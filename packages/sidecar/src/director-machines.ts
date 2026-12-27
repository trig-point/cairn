import { machineUpdateLine, type MachineUpdateRun } from "@cairn/contract";
import { RELEASE_BUILD_NOT_REPORTED } from "@cairn/contract/fleet";
import type { AttributedAgentFeedStatusMessage } from "./feed/types.ts";

export type DirectorMachine = Readonly<{ name: string; nodeId?: string; connected: boolean; build?: string; update?: string }>;

/** The fleet as the page is sent it: the same feed statuses and update runs. */
export function directorMachines(statuses: readonly AttributedAgentFeedStatusMessage[], runs: readonly MachineUpdateRun[] | undefined,
  savedBuild: (nodeId: string) => string | undefined): DirectorMachine[] | undefined {
  if (runs === undefined) return undefined;
  const nameOf = ({ nodeId, message }: AttributedAgentFeedStatusMessage): string => message.machineName ?? nodeId;
  const names = statuses.map(nameOf);
  return statuses.map(status => {
    const { nodeId, message } = status;
    const name = nameOf(status);
    const cairn = message.harness?.report?.cairn;
    // A machine that is off since the host started has no live report, only the saved one.
    const saved = savedBuild(nodeId);
    const build = cairn?.status === "read" ? cairn.value.build : saved === RELEASE_BUILD_NOT_REPORTED ? undefined : saved;
    const update = machineUpdateLine(message, runs.find(run => run.nodeId === nodeId));
    return {
      name,
      ...(names.indexOf(name) === names.lastIndexOf(name) ? {} : { nodeId }),
      connected: message.status === "feed-available",
      ...(build === undefined ? {} : { build }),
      ...(update === undefined ? {} : { update }),
    };
  });
}
