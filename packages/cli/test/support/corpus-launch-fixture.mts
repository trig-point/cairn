import { randomInt } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as pollAgain } from "node:timers/promises";
import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { parseExistingConfig } from "@cairn/contract/config";
import { shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import type { CorpusLaunchInputs } from "../../src/corpus-launch.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./backup-sandbox.mts";
import { windowsLaunchHome } from "./corpus-launch-windows-home.mts";

export function realNodeProbe(signal: AbortSignal): NonNullable<CorpusLaunchInputs["probeNodeVersion"]> {
  return async (program, environment) => (await promisify(execFile)(program, ["--version"], { env: environment, signal, windowsHide: true })).stdout;
}

export async function waitForCorpusDaemonExit(pid: number, signal: AbortSignal, namespace: string): Promise<void> {
  const socketPath = join(namespace, "mcp-mux-muxd.ctl.sock");
  const deadline = Date.now() + BACKUP_TEST_HANG_CEILING_MILLISECONDS / 2;
  for (;;) {
    signal.throwIfAborted();
    let alive = true;
    try { process.kill(pid, 0); }
    catch (error) {
      if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      alive = false;
    }
    if (!alive) {
      try { await lstat(socketPath); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    }
    if (Date.now() >= deadline) throw new Error(`corpus-launch-daemon-exit-timeout: pid=${pid} socket=${socketPath}`);
    await pollAgain(10, undefined, { signal });
  }
}

async function posixLaunchHome(temporaryRoot: string, homeBytes: number) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const padding = Math.max(0, homeBytes - Buffer.byteLength(join(temporaryRoot, "l-0000")));
    // A repeated name inherits this process's open receipt runs for that path, so every character is random.
    const home = join(temporaryRoot, `l-${Array.from({ length: padding + 4 }, () => randomInt(36).toString(36)).join("")}`);
    try {
      await mkdir(home, { mode: 0o700 });
      return { home, cleanup: () => rm(home, { recursive: true, force: true }) };
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  throw new Error("Scratch HOME collisions");
}

export async function launchFixture(homeBytes = 19) {
  const temporaryRoot = await realpath(process.platform === "win32" ? process.env.PUBLIC! : "/tmp");
  const { home, cleanup } = await (process.platform === "win32" ? windowsLaunchHome : posixLaunchHome)(temporaryRoot, homeBytes);
  const releaseSlot = join(home, "release slot");
  const serverPath = join(releaseSlot, "packages/mcp/dist/server.mjs");
  const environment = { HOME: home, XDG_CONFIG_HOME: join(home, "config space") };
  const paths = resolveHostInstallPaths(environment, "fixture");
  const fixtureHostname = ["fixture", "example", "test"].join(".");
  const raw = buildHostInstallConfig({ nodeId: "fixture", browserOrigin: "http://localhost:8420", uplinkHostname: fixtureHostname,
    tunnelName: "fixture", reviewResearchHostNodeId: "fixture", environment, repositoryRoot: releaseSlot,
    nodeProgram: process.execPath, connectorLabel: "fixture" });
  raw.corpus = { ...raw.corpus, canonicalNodeId: "fixture", authoringRoot: join(home, "custom authoring") };
  const config = parseExistingConfig(JSON.stringify(raw), paths.configPath);
  const publisher = { corpusHome: paths.corpusHome, canonical: { host: shortHostname(), authoringRoot: join(home, "custom authoring") },
    remoteUrl: `git@${fixtureHostname}:fixture/corpus.git`, fetchIntervalMinutes: 5, freshnessWindowMinutes: 10 };
  await mkdir(dirname(serverPath), { recursive: true });
  await writeFile(serverPath, "export {};\n");
  await mkdir(publisher.canonical.authoringRoot);
  await mkdir(publisher.corpusHome, { recursive: true });
  await mkdir(dirname(paths.configPath), { recursive: true });
  await mkdir(dirname(paths.publisherConfigPath), { recursive: true });
  await writeFile(paths.configPath, JSON.stringify(raw));
  await writeFile(paths.publisherConfigPath, JSON.stringify(publisher));
  const inputs: CorpusLaunchInputs = { installationBase: home, releaseSlot, environment, config, publisher, uid: process.getuid!(), platform: "darwin", architecture: "arm64",
    probeNodeVersion: () => Promise.resolve(process.version) };
  return { home, releaseSlot, serverPath, paths, inputs, raw, cleanup };
}

export async function finishCleanup(steps: readonly (() => Promise<unknown>)[], priorFailures: readonly unknown[] = []): Promise<void> {
  const failures = [...priorFailures];
  for (const step of steps) {
    try { await step(); } catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw failures[0];
}

export function allowedEnvironment(home: string, namespace: string, configHome: string, root?: string): Record<string, string> {
  return { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: join(home, ".local/state"),
    XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache"), PATH: "/usr/bin:/bin",
    HERDR_PANE_ID: "${HERDR_PANE_ID:-}", CLAUDE_JOB_DIR: "${CLAUDE_JOB_DIR:-}", CAIRN_AGENT_KIND: "${CAIRN_AGENT_KIND:-}",
    TMPDIR: namespace, TMP: namespace, TEMP: namespace, LANG: "C", LC_ALL: "C", __CF_USER_TEXT_ENCODING: `${process.getuid!()}:0:0`,
    ...(root === undefined ? {} : { AIDB_ROOT: root }), AIDB_CORPUS_CONFIG: join(home, ".config/aidb-corpus/config.json"),
    CAIRN_DB_PATH: join(home, ".local/state/cairn/corpus.db"),
    CAIRN_VEC_DB: join(home, ".cache/cairn/aidb-vec.db"), CAIRN_FASTEMBED_CACHE: join(home, ".cache/cairn/fastembed"),
    CAIRN_DISABLE_DENSE: "0", CAIRN_EMBED_INIT_TIMEOUT_MS: "60000", CAIRN_CORPUS_WRITE_LOCK_DB: join(home, ".local/state/cairn/corpus-write-lock.db"),
    MCPMUX_DISABLE_LAUNCHER: "1", MCPMUX_ENGINE: "1" };
}
