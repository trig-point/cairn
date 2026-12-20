import { ConfigPublicationError, nodeConfigWriteOperations, type ConfigWriteOperations } from "@cairn/contract/config-writer";

/** Node writes, except the move onto `path` fails with `outcome`; an unconfirmed move still lands, as it can on Windows. */
export function refusePublication(path: string, outcome: ConfigPublicationError["outcome"], base: ConfigWriteOperations = nodeConfigWriteOperations): ConfigWriteOperations {
  const commit = (move: ConfigWriteOperations["commitReplacing"]): ConfigWriteOperations["commitReplacing"] => async (source, target, baseline) => {
    if (path !== target || outcome === "unconfirmed") await move(source, target, baseline);
    if (path === target) throw new ConfigPublicationError(outcome, outcome + ": move at " + target);
  };
  return { ...base, commitWithoutReplacing: commit((source, target, baseline) => base.commitWithoutReplacing(source, target, baseline)),
    commitReplacing: commit((source, target, baseline) => base.commitReplacing(source, target, baseline)) };
}
