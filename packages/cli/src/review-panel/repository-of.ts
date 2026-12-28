import { GIT_RELAY_PATH } from "@cairn/connector";
import { normalizeRepositoryKey } from "@cairn/contract";

export async function repositoryOf(git: (...args: string[]) => Promise<string>, remote: string): Promise<string> {
  // `remote get-url` would give the relay's own address, so the configured one is read.
  const url = (await git("config", "--default", "", "--get", `remote.${remote}.url`)).trim();
  const relayed = url.indexOf(GIT_RELAY_PATH);
  const key = normalizeRepositoryKey(relayed < 0 ? url : url.slice(relayed + GIT_RELAY_PATH.length));
  if (key === undefined) throw new Error(`remote ${remote} is not a GitHub repository`);
  return key;
}
