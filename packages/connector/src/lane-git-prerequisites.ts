import { GIT_IDENTITY_UNSET_CAUSE, GIT_LONG_PATHS_OFF_CAUSE } from "@cairn/contract/fleet";

type ReadGitConfig = (args: readonly string[]) => Promise<string | undefined>;

export async function requireLaneGitIdentity(read: ReadGitConfig): Promise<void> {
  const [name, email] = await Promise.all([
    read(["config", "--get", "user.name"]),
    read(["config", "--get", "user.email"]),
  ]);
  if (!name?.trim() || !email?.trim()) {
    throw new Error(GIT_IDENTITY_UNSET_CAUSE);
  }
}

export async function requireWindowsGitLongPaths(read: ReadGitConfig): Promise<void> {
  if ((await read(["config", "--type=bool", "--get", "core.longpaths"]))?.trim() !== "true") {
    throw new Error(GIT_LONG_PATHS_OFF_CAUSE);
  }
}
