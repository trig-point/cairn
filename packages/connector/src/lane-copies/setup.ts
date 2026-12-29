import { findRelayGit } from "../github-lane-environment.ts";
import { fetchBase, fetchPull, type CopyRelay } from "./fetch-base.ts";
import { copyGit } from "./git.ts";
import { LaneCopies } from "./lane-copies.ts";
import type { MergedPulls } from "./merge-proof.ts";
import { laneCopiesPath, LaneCopyStore } from "./store.ts";

type Machine = Readonly<{
  stateRoot: string;
  spawnRoot: string | undefined;
  nodeId: string;
  environment: NodeJS.ProcessEnv;
  tokenFor: CopyRelay["tokenFor"];
  mergedPulls: MergedPulls;
  /** The relay starts after the connector is built, so it is asked for at each fetch. */
  relayRoute: (() => Awaited<ReturnType<CopyRelay["route"]>> | undefined) | undefined;
  report: (line: string, error: unknown) => void;
}>;

/** The copy service of one machine: the real Git, not the lane shim, and the connector's own relay. */
export async function createLaneCopies({ stateRoot, spawnRoot, nodeId, environment, tokenFor, mergedPulls, relayRoute, report }: Machine): Promise<LaneCopies> {
  const program = await findRelayGit(stateRoot, environment) ?? "git";
  const git = copyGit(program, environment);
  const route = () => {
    const running = relayRoute?.();
    return running === undefined ? Promise.reject(new Error("GitHub Git relay unavailable.")) : Promise.resolve(running);
  };
  return new LaneCopies({
    git, store: new LaneCopyStore(laneCopiesPath(stateRoot, nodeId)), spawnRoot, windows: process.platform === "win32", report,
    fetchBase: fetchBase(git, program, environment, { tokenFor, route }),
    merges: { pulls: mergedPulls, fetchPull: fetchPull(git, program, environment, { tokenFor, route }) },
  });
}
