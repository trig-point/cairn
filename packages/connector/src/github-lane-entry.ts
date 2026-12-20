import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { GITHUB_HOST } from "@cairn/contract/config";
import { GIT_RELAY_PATH, gitRelayAccess } from "./github-git-relay.ts";
import { runGitHubCli } from "./github-lane-command.ts";
import { GITHUB_GIT_RELAY_UNAVAILABLE, gitIncludePathKey, readGitRelayRoute } from "./github-lane-environment.ts";
import { forwardFiltered } from "./github-lane-output.ts";
import { invokeRelayGit, relayGitEnvironment } from "./github-relay-git.ts";
import { loadSpawnRelayKey } from "./spawn-relay-client.ts";
import { windowsGitHubLauncherDirectory } from "./windows-gh-launcher.ts";

const [executable, ...parameters] = process.argv.slice(2);
if (executable === "--git") {
  const [git, stateRoot, credentialPath, ...args] = parameters;
  process.exitCode = !git || !stateRoot || !credentialPath ? 1 : await runLaneGit(git, stateRoot, credentialPath, args);
} else {
  const [stateRoot, credentialPath, socketPath, ...args] = parameters;
  const [git, systemRoot, ...windowsArgs] = process.platform === "win32" ? args : [];
  const windows = stateRoot && git !== undefined && systemRoot ? {
    launcher: join(windowsGitHubLauncherDirectory(join(stateRoot, "lane-bin")), "gh.exe"), git, systemRoot, entry: process.argv[1]!,
  } : undefined;
  process.exitCode = executable !== undefined && stateRoot && credentialPath && socketPath
    && (process.platform !== "win32" || windows !== undefined)
    ? await runGitHubCli(process.platform === "win32" ? windowsArgs : args,
      { executable, stateRoot, credentialPath, socketPath, ...(windows === undefined ? {} : { windows }) }) : 1;
}

async function runLaneGit(git: string, stateRoot: string, credentialPath: string, args: string[]): Promise<number> {
  try {
    const configPath = join(stateRoot, "lane-bin", "gitconfig");
    const port = await readGitRelayRoute(configPath);
    if (!isAbsolute(git) || port === undefined || (port === "retired" && process.platform === "win32")) {
      throw new Error(GITHUB_GIT_RELAY_UNAVAILABLE);
    }
    if (port === "retired") return await runRetiredLaneGit(git, args, configPath);
    const relay = `http://127.0.0.1:${port}${GIT_RELAY_PATH}`;
    const { lane: access } = gitRelayAccess(await loadSpawnRelayKey(credentialPath, stateRoot));
    const env = relayGitEnvironment(process.env, [
      [gitIncludePathKey, configPath], [`http.${relay}.extraHeader`, "Authorization: Cairn " + access],
    ]);
    const child = invokeRelayGit(git, args, env);
    forwardFiltered(child.stderr, process.stderr, [access]);
    if (args.length === 2 && args[0] === "remote" && args[1] === "-v") {
      const [stdout, status] = await Promise.all([text(child.stdout), child.closed]);
      const target = new RegExp(`(\\s)http://127[.]0[.]0[.]1:[0-9]+${GIT_RELAY_PATH}([a-z0-9_.-]+/[a-z0-9_.-]+)(\\s+\\()`, "giu");
      process.stdout.write(stdout.replaceAll(access, "[redacted]").replace(target, `$1https://${GITHUB_HOST}/$2$3`));
      return status;
    }
    forwardFiltered(child.stdout, process.stdout, [access]);
    return await child.closed;
  } catch {
    process.stderr.write(GITHUB_GIT_RELAY_UNAVAILABLE + "\n");
    return 1;
  }
}

async function runRetiredLaneGit(git: string, args: string[], configPath: string): Promise<number> {
  // Git applies the protocol restrictions when it needs a transport, including through aliases.
  const env = relayGitEnvironment({ ...process.env, GIT_ALLOW_PROTOCOL: "" }, [[gitIncludePathKey, configPath]]);
  const child = invokeRelayGit(git, args, env);
  forwardFiltered(child.stdout, process.stdout, []);
  createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", (line: string) => {
    const denied = /^fatal: transport '[^']+' not allowed$/u.test(line);
    process.stderr.write((denied ? GITHUB_GIT_RELAY_UNAVAILABLE : line) + "\n");
  });
  return await child.closed;
}
