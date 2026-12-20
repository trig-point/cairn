import { mkdir, mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { linkDirectory } from "../../../test-support/symlink.mts";

export type PinnedWorkspace = Readonly<{ workingDirectory: string; dispose: () => Promise<void> }>;

/**
 * Makes `directory` a working directory the connector accepts for a pane. Windows panes need a repository
 * pin and the pinned Node under %LOCALAPPDATA%, so there the directory gets a pin and this process's own
 * Node is linked in; elsewhere the connector checks nothing. Returns the undo.
 */
export async function pinDirectory(directory: string): Promise<() => Promise<void>> {
  if (process.platform !== "win32") return () => Promise.resolve();
  const localAppData = await mkdtemp(join(tmpdir(), "cairn-pinned-local-"));
  const tools = join(localAppData, "Cairn", "tools");
  const installedNode = join(tools, `node-v${process.versions.node}`);
  // rmdir removes the junction itself; a recursive rm must never reach the real Node install behind it.
  const removeTools = async (): Promise<void> => {
    try {
      await rmdir(installedNode);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await rm(localAppData, { recursive: true, force: true });
  };
  try {
    await mkdir(tools, { recursive: true });
    await writeFile(join(directory, ".nvmrc"), `${process.versions.node}\n`);
    await linkDirectory(dirname(process.execPath), installedNode);
  } catch (error: unknown) {
    await removeTools();
    throw error;
  }
  const key = Object.keys(process.env).find((name) => name.toUpperCase() === "LOCALAPPDATA") ?? "LOCALAPPDATA";
  const previous = process.env[key];
  process.env[key] = localAppData;
  return async () => {
    if (previous === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = previous;
    await removeTools();
  };
}

/** A pinned working directory for tests that name one: a real repository on Windows, the fixed POSIX path elsewhere. */
export async function pinnedWorkspace(posixDirectory = "/repo"): Promise<PinnedWorkspace> {
  if (process.platform !== "win32") return { workingDirectory: posixDirectory, dispose: () => Promise.resolve() };
  const root = await mkdtemp(join(tmpdir(), "cairn-pinned-workspace-"));
  const workingDirectory = join(root, "repository");
  await mkdir(workingDirectory, { recursive: true });
  let unpin: () => Promise<void>;
  try {
    unpin = await pinDirectory(workingDirectory);
  } catch (error: unknown) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  return {
    workingDirectory,
    dispose: async () => {
      try {
        await unpin();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}
