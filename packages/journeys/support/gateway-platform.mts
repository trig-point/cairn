import assert from "node:assert/strict";
import type { BigIntStats } from "node:fs";
import { access, constants, lstat, open, readFile, rm, stat } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { digest, readOptional, type GatewayKind } from "../../../test-support/gateway-install-fields.mts";
import { driverPath } from "./driver-entry.mts";
import { command } from "./gateway-services.mts";
import { HANG_CEILING_MS } from "./processes.mts";

type Executable = { path: string; identity: string };
type GuardedDocker = Executable & { originalPlist: string; originalDigest: string };
type DockerDouble = GuardedDocker & { guard: Executable; record: string; environment: NodeJS.ProcessEnv };
const connectorPlistName = "cairn.connector.plist";

function identityOf(info: BigIntStats): string {
  assert.ok(info.isFile() && info.ino !== 0n, "Gateway fixture executable identity unavailable");
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

async function assertOwned(executable: Executable): Promise<void> {
  assert.equal(identityOf(await lstat(executable.path, { bigint: true })), executable.identity, "Gateway fixture executable was replaced");
}

async function writeExecutable(path: string, contents: string): Promise<Executable> {
  const file = await open(path, "wx", 0o700);
  let executable: Executable | undefined;
  try {
    try {
      executable = { path, identity: identityOf(await file.stat({ bigint: true })) };
      await file.writeFile(contents);
    } finally { await file.close(); }
    return executable;
  } catch (error) {
    if (executable) await discardExecutable(executable, error);
    throw error;
  }
}

async function removeExecutable(executable: Executable): Promise<void> {
  await assertOwned(executable);
  await rm(executable.path);
}

async function discardExecutable(executable: Executable, original: unknown): Promise<never> {
  try { await removeExecutable(executable); }
  catch (cleanup) { throw new AggregateError([original, cleanup], "Could not discard the gateway fixture executable"); }
  throw original;
}

export async function makeDockerDouble(directory: string, kind: GatewayKind, env: NodeJS.ProcessEnv, originalPlist: string, signal: AbortSignal,
  run = command): Promise<DockerDouble> {
  signal.throwIfAborted();
  assert.ok(isAbsolute(originalPlist) && basename(originalPlist) === connectorPlistName, "Invalid connector plist path");
  const originalDigest = digest(await readFile(originalPlist, { signal }));
  const path = join(directory, "docker");
  const record = join(directory, "docker-unexpected.jsonl");
  const container = kind === "codex" ? "codex-lb" : "teamclaude";
  const allowed = ["container", "inspect", "--format", "{{json .Id}} {{json .State.Running}} {{json .Config.Image}} {{json .Image}}", container];
  const docker = await writeExecutable(path, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (JSON.stringify(args) === ${JSON.stringify(JSON.stringify(allowed))}) process.exit(1);
import("node:fs").then(({ appendFileSync }) => appendFileSync(${JSON.stringify(record)}, JSON.stringify(args) + "\\n", { mode: 0o600 }));
process.exitCode = 2;
`);
  const environment = { ...env, PROCESS_LAUNCHED_BY_Q: "1", PATH: [directory, env.PATH].filter(Boolean).join(delimiter) };
  const shell = isAbsolute(env.SHELL ?? "") ? env.SHELL! : "/bin/zsh";
  try {
    const result = await run(shell, ["-l", "-i", "-c", "printf '\\nJOURNEY_DOCKER<%s>\\n' \"$(command -v \"$1\")\"", basename(shell), "docker"], signal, environment);
    assert.ok(result.code === 0 && result.stdout.split("\n").filter((line) => line.startsWith("JOURNEY_DOCKER<")).join() === `JOURNEY_DOCKER<${path}>`,
      "Login shell did not resolve the run's Docker double");
    signal.throwIfAborted();
    const guarded = { ...docker, originalPlist, originalDigest };
    const guard = await writeExecutable(join(directory, "launchctl"), `#!/usr/bin/env node
import { launchWithDockerGuard } from ${JSON.stringify(pathToFileURL(driverPath("gateway-platform")).href)};
const result = await launchWithDockerGuard(process.argv.slice(2), ${JSON.stringify(guarded)});
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
`);
    return { ...guarded, guard, record, environment };
  } catch (error) {
    return discardExecutable(docker, error);
  }
}

export async function launchWithDockerGuard(args: readonly string[], docker: GuardedDocker,
  signal = AbortSignal.timeout(HANG_CEILING_MS), run = command) {
  if (args[0] === "bootstrap" && args.some((arg) => basename(arg) === connectorPlistName)) {
    assert.ok(args.length === 3 && args[2] === docker.originalPlist, "Unrecognized connector bootstrap");
    // The installer rewrites the original plist before bootstrapping the rollback.
    if (digest(await readFile(docker.originalPlist, { signal })) !== docker.originalDigest) {
      await assertDockerPath(docker.originalPlist, docker, signal, run);
    }
  }
  signal.throwIfAborted();
  return run("/bin/launchctl", args, signal);
}

export async function assertDockerPath(plist: string, docker: Executable, signal: AbortSignal, run = command): Promise<void> {
  const result = await run("/usr/bin/plutil", ["-extract", "EnvironmentVariables.PATH", "raw", "-o", "-", plist], signal);
  const path = result.stdout.replace(/\r?\n$/u, "");
  assert.ok(result.code === 0 && path, "Connector plist has no PATH");
  for (const dir of path.split(delimiter)) {
    assert.ok(isAbsolute(dir), "Connector PATH contains a relative directory");
    const executable = join(dir, "docker");
    try {
      if (!(await stat(executable)).isFile()) continue;
      await access(executable, constants.X_OK);
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw error;
    }
    assert.equal(executable, docker.path, "Connector PATH does not prefer the run's Docker double");
    await assertOwned(docker);
    return;
  }
  assert.fail("Connector PATH does not resolve Docker");
}

export async function readWindowsDocker(signal: AbortSignal, run = command): Promise<string> {
  const backends = [["docker.exe", []], ["wsl.exe", ["--exec", "docker"]]] as const;
  let inventories = 0;
  for (const [file, args] of backends) {
    signal.throwIfAborted();
    const result = await run(file, [...args, "ps", "-a", "--format", "{{.Names}}"], signal).catch(() => undefined);
    signal.throwIfAborted();
    if (result?.code !== 0) continue;
    assert.ok(!result.stdout.split(/\r?\n/u).some((name) => name === "teamclaude" || name === "codex-lb"), "A real balancer container is present");
    inventories++;
  }
  return inventories === backends.length ? "balancer containers absent" : "balancer inventory unconfirmed";
}

export async function removeDockerDouble(docker: DockerDouble): Promise<void> {
  assert.ok((await readOptional(docker.record) ?? "").length === 0, "Mac Docker double received an unexpected command");
  await assertOwned(docker);
  await removeExecutable(docker.guard);
  await removeExecutable(docker);
}
