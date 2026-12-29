import { GIT_RELAY_PATH } from "@cairn/connector";
import { normalizeRepositoryKey } from "@cairn/contract";

type Git = (...args: string[]) => Promise<string>;

async function githubKeyOf(git: Git, remote: string): Promise<string | undefined> {
  // `remote get-url` would give the relay's own address, so the configured one is read.
  const url = (await git("config", "--default", "", "--get", `remote.${remote}.url`)).trim();
  const relayed = url.indexOf(GIT_RELAY_PATH);
  return normalizeRepositoryKey(relayed < 0 ? url : url.slice(relayed + GIT_RELAY_PATH.length));
}

export async function repositoryOf(git: Git, remote: string): Promise<string> {
  const key = await githubKeyOf(git, remote);
  if (key === undefined) throw new Error(`remote ${remote} is not a GitHub repository`);
  return key;
}

/** The remote whose address is this repository: origin when it fits, else the first one, as in a checkout of a fork. */
export async function remoteOf(git: Git, repository: string): Promise<string> {
  const names = (await git("remote")).split("\n").filter(Boolean);
  for (const name of new Set(["origin", ...names])) if (await githubKeyOf(git, name) === repository) return name;
  throw new Error(`no remote of this checkout is ${repository}: origin is ${await repositoryOf(git, "origin")}`);
}
