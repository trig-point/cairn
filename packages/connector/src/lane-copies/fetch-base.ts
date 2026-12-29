import type { GitHubTokenResult } from "@cairn/contract/fleet";
import { GIT_RELAY_PATH, githubRepositoryOwner } from "../github-git-relay.ts";
import { RELAY_FETCH_ARGUMENTS, relayFetchSettings, relayGitEnvironment } from "../github-relay-git.ts";
import { runGit, type CopyGit } from "./git.ts";
import type { FetchPull } from "./merge-proof.ts";

type FetchedBase = Readonly<{ base: string; commit: string }>;
/** Fetches the remote's default branch into `ref`, leaving FETCH_HEAD and the person's remote refs alone. */
export type FetchBase = (mainCheckout: string, repository: string, ref: string, signal: AbortSignal) => Promise<FetchedBase>;

export type CopyRelay = Readonly<{
  tokenFor: (owner: string, signal: AbortSignal) => Promise<GitHubTokenResult>;
  /** The running relay's port and the lane access; both stay in memory. */
  route: () => Promise<Readonly<{ port: number; access: string }>>;
}>;

const defaultBranch = (listed: string): string => {
  const base = /^ref: refs\/heads\/(\S+)\tHEAD$/mu.exec(listed)?.[1];
  if (base === undefined) throw new Error("The remote named no default branch.");
  return base;
};
const commitAt = async (git: CopyGit, checkout: string, ref: string, signal: AbortSignal): Promise<string> =>
  (await git(checkout, ["rev-parse", "--verify", `${ref}^{commit}`], { signal })).trim();

/** Runs a read of the remote: `command`, then the remote, then `after`. */
type Remote = (command: readonly string[], after: readonly string[]) => Promise<string>;

/** With a token for the owner the fetch goes through the relay and nothing else; without one, the person's own Git. */
function remoteFor(git: CopyGit, program: string, environment: NodeJS.ProcessEnv, relay: CopyRelay | undefined) {
  return async (mainCheckout: string, repository: string, signal: AbortSignal): Promise<Remote> => {
    const owner = githubRepositoryOwner(repository)!;
    const token = relay === undefined ? undefined : await relay.tokenFor(owner, signal);
    if (relay === undefined || token?.kind === "missing") return await ownRemote(git, environment, mainCheckout, signal);
    if (token?.kind !== "available") throw new Error("The GitHub token could not be read.");
    const { port, access } = await relay.route();
    const url = `http://127.0.0.1:${port}${GIT_RELAY_PATH}`;
    const destination = `${url}${repository}.git`;
    const settings = relayFetchSettings(url, destination);
    const clean = { ...environment };
    for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE"]) delete clean[name];
    const plain = relayGitEnvironment(clean, settings);
    if ((await runGit(program, ["ls-remote", "--get-url", destination], mainCheckout, plain, signal)).trim() !== destination) {
      throw new Error("A Git URL rewrite conflicts with the relay.");
    }
    const authorized = relayGitEnvironment({ ...clean, GIT_ALLOW_PROTOCOL: "http" },
      [...settings, [`http.${destination}.extraHeader`, "Authorization: Cairn " + access]]);
    // What Git prints here can quote its configuration, so none of it is kept.
    const send = (args: readonly string[]) => runGit(program, args, mainCheckout, authorized, signal).catch((error: NodeJS.ErrnoException) => {
      throw new Error("Git could not fetch through the relay.", { cause: error.code });
    });
    return (command, after) => send([...(command[0] === "fetch" ? RELAY_FETCH_ARGUMENTS : command), destination, ...after]);
  };
}

/** The person's own Git, which may not stop to ask them anything. */
async function ownRemote(git: CopyGit, environment: NodeJS.ProcessEnv, mainCheckout: string, signal: AbortSignal): Promise<Remote> {
  const sshCommand = environment.GIT_SSH_COMMAND === undefined
    && await git(mainCheckout, ["config", "--get", "core.sshCommand"], { signal }).then(() => false, (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === 1) return true;
      throw error;
    });
  const options = { signal, ...(sshCommand ? { env: { GIT_SSH_COMMAND: "ssh -oBatchMode=yes" } } : {}) };
  return (command, after) => git(mainCheckout, [...(command[0] === "fetch" ? ["fetch", "--no-tags", "--no-write-fetch-head",
    "--no-recurse-submodules", "--no-auto-maintenance", "--refmap="] : command), "origin", ...after], options);
}

export function fetchBase(git: CopyGit, program: string, environment: NodeJS.ProcessEnv, relay: CopyRelay | undefined): FetchBase {
  const open = remoteFor(git, program, environment, relay);
  return async (mainCheckout, repository, ref, signal) => {
    const remote = await open(mainCheckout, repository, signal);
    // The remote says which branch is its default; a local origin/HEAD can be years old.
    const base = defaultBranch(await remote(["ls-remote", "--symref"], ["HEAD"]));
    await remote(["fetch"], [`+refs/heads/${base}:${ref}`]);
    return { base, commit: await commitAt(git, mainCheckout, ref, signal) };
  };
}

export function fetchPull(git: CopyGit, program: string, environment: NodeJS.ProcessEnv, relay: CopyRelay | undefined): FetchPull {
  const open = remoteFor(git, program, environment, relay);
  return async (mainCheckout, repository, number, ref, signal) => {
    const remote = await open(mainCheckout, repository, signal);
    await remote(["fetch"], [`+refs/pull/${number}/head:${ref}`]);
  };
}
