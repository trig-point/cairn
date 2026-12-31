import { machineUpdateLine, type MachineUpdateRun, type TrackedWorkDirectorResultMessage } from "@cairn/contract";
import { RELEASE_BUILD_NOT_REPORTED } from "@cairn/contract/fleet";
import type { AttributedAgentFeedStatusMessage } from "./feed/types.ts";
import { diskLine, type DiskRow } from "./fleet-disks.ts";

export type DirectorMachine = Extract<TrackedWorkDirectorResultMessage["result"], { kind: "machines" }>["machines"][number];

/** The fleet as the page is sent it: the same feed statuses and update runs. */
export function directorMachines(statuses: readonly AttributedAgentFeedStatusMessage[], runs: readonly MachineUpdateRun[] | undefined,
  savedBuild: (nodeId: string) => string | undefined, disks: readonly DiskRow[], host: Readonly<{ nodeId: string; webAddress: boolean }>): DirectorMachine[] | undefined {
  if (runs === undefined) return undefined;
  const nameOf = ({ nodeId, message }: AttributedAgentFeedStatusMessage): string => message.machineName ?? nodeId;
  const names = statuses.map(nameOf);
  return statuses.map(status => {
    const { nodeId, message } = status;
    const name = nameOf(status);
    // After a disconnect the last live report stays, marked stale, while a newer hello may have been saved.
    const cairn = message.harness?.freshness === "current" ? message.harness.report?.cairn : undefined;
    const saved = savedBuild(nodeId);
    const build = cairn?.status === "read" ? cairn.value.build : saved === RELEASE_BUILD_NOT_REPORTED ? undefined : saved;
    const update = machineUpdateLine(message, runs.find(run => run.nodeId === nodeId));
    return {
      name,
      ...(nodeId === host.nodeId ? { webAddress: host.webAddress } : {}),
      ...(names.indexOf(name) === names.lastIndexOf(name) ? {} : { nodeId }),
      connected: message.status === "feed-available",
      ...(build === undefined ? {} : { build }),
      ...(update === undefined ? {} : { update }),
      disk: diskLine(disks, nodeId),
    };
  });
}
