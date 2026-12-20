import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pollAgain } from "node:timers/promises";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { corpusControlInvocation, deriveCorpusLaunch, type OwnedCorpusDefinition } from "../../src/corpus-launch.ts";
import { runMcpCommand } from "../../src/mcp-command.ts";
import { MuxPreparationError, preparePinnedMux, takeMuxInstallLock } from "../../src/mcp-mux-runtime.ts";
import { claudeTarget, saveRegistrationRecord } from "../../src/mcp-registration-record.ts";
import { McpStdioClient } from "./corpus-launch-client.mts";
import { installCorpusMcpPeer } from "./corpus-mcp-peer.mts";
import { finishCleanup, launchFixture, realNodeProbe, waitForCorpusDaemonExit } from "./corpus-launch-fixture.mts";

export const BUNDLE = "server-abc1234-20261020T100000000Z.mjs";
const STAMP = "build: abc1234 @ 2026-10-20T10:00:00.000Z";
export const NEXT_BUNDLE = "server-def5678-20261020T110000000Z.mjs";
export const NEXT_STAMP = "build: def5678 @ 2026-10-20T11:00:00.000Z";

/** A release tree whose stable entry symlinks to a stamped bundle served by the fixture peer. */
export async function buildRelease(slot: string, bundleName: string, stamp: string): Promise<void> {
  const distribution = join(slot, "packages/mcp/dist");
  await mkdir(distribution, { recursive: true });
  await installCorpusMcpPeer(join(distribution, bundleName), "restart-fixture", [], { indexStatus: stamp });
  await symlink(bundleName, join(distribution, "server.mjs"));
  await copyFile(join(distribution, `${bundleName}.json`), join(distribution, "server.mjs.json"));
}

export type CorpusStatus = {
  pid: number; daemon_generation: string; owner_count: number; shim_reconnect_fallback_spawned: number;
  servers: {
    server_id: string; owner_generation: string; command: string; args: string[]; cwd: string;
    session_count: number; upstream_live: boolean; upstream_pid: number; materialization_state: string;
  }[];
};

/** A scratch install, a stamped release the fixture peer serves, and the real pinned daemon behind it. */
export async function restartScene(context: TestContext) {
  const fixture = await launchFixture();
  const clients: McpStdioClient[] = [];
  const stops: (() => Promise<void>)[] = [];
  let definition: OwnedCorpusDefinition | undefined;
  const problems: unknown[] = [];
  const muxContext = { environment: fixture.inputs.environment, platform: "darwin" as const, architecture: "arm64", probeNodeVersion: realNodeProbe(context.signal) };
  const teardown = (): Promise<void> => finishCleanup([() => Promise.all(clients.map(client => client.close())), ...stops.map(stop => () => stop()), () => fixture.cleanup()], problems);
  try {
    const lock = await takeMuxInstallLock(muxContext);
    try { await preparePinnedMux(muxContext); }
    catch (error) {
      if (!(error instanceof MuxPreparationError) || !["download-unavailable", "download-http-error", "download-timeout"].includes(error.code)) throw error;
      context.skip(`Verified pin unavailable: ${error.code}`); await teardown(); return undefined;
    } finally { lock.release(); }
    await rm(fixture.serverPath);
    await buildRelease(fixture.releaseSlot, BUNDLE, STAMP);
    fixture.inputs = { ...fixture.inputs, probeNodeVersion: realNodeProbe(context.signal) };
    definition = await deriveCorpusLaunch(fixture.inputs);
    await mkdir(definition.namespace, { recursive: true, mode: 0o700 });
    await mkdir(fixture.paths.cairnState, { recursive: true, mode: 0o700 });
    const owned = definition;
    const control = async (definitionToUse: OwnedCorpusDefinition, args: readonly string[]) => {
      const invocation = corpusControlInvocation(definitionToUse, args);
      return (await promisify(execFile)(invocation.command, [...invocation.args], { env: {}, cwd: fixture.home, signal: context.signal, windowsHide: true })).stdout;
    };
    const status = async (target = owned): Promise<CorpusStatus> => JSON.parse(await control(target, ["status"])) as CorpusStatus;
    const open = async (cwd: string, target = owned): Promise<McpStdioClient> => {
      await mkdir(cwd, { recursive: true });
      const client = new McpStdioClient(target.registration, cwd, {}, context.signal);
      clients.push(client); await client.initialize("restart-fixture");
      return client;
    };
    const registerDaemon = async (target: OwnedCorpusDefinition): Promise<void> => {
      const { pid } = await status(target);
      stops.push(async () => { await control(target, ["stop", "--force"]); await waitForCorpusDaemonExit(pid, context.signal, target.namespace); });
    };
    const saveRecord = (definitionToSave: OwnedCorpusDefinition): Promise<void> =>
      saveRegistrationRecord(join(fixture.paths.cairnState, "mcp-registration.json"), { version: 1, owned: { ...definitionToSave, claudeTarget: claudeTarget(fixture.inputs.environment) } });
    const restart = async (extra: readonly string[] = [], expectedBundle = BUNDLE, hooks: Parameters<typeof runMcpCommand>[1] = {}) => {
      const lines: string[] = []; const warnings: string[] = [];
      const receiptPath = join(fixture.home, "receipt.json");
      const exit = await runMcpCommand(["restart-corpus", "--repository", fixture.releaseSlot, "--expected-bundle", expectedBundle, "--json", "--receipt", receiptPath, ...extra],
        { ...muxContext, print: line => { lines.push(line); }, warn: line => { warnings.push(line); }, ...hooks });
      const bytes = await readFile(receiptPath, "utf8").catch(() => undefined);
      let receipt: { exitCode: number; message: string; [key: string]: unknown } | undefined;
      try { receipt = bytes === undefined ? undefined : JSON.parse(bytes) as typeof receipt; } catch { receipt = undefined; }
      return { exit, lines, warnings, bytes, receipt };
    };
    await saveRecord(owned);
    const until = async (condition: () => Promise<boolean>): Promise<void> => {
      while (!await condition()) await pollAgain(25, undefined, { signal: context.signal });
    };
    return { fixture, definition: owned, muxContext, status, open, registerDaemon, restart, until, control, saveRecord, teardown, fail: (error: unknown) => { problems.push(error); } };
  } catch (error) { problems.push(error); await teardown(); throw error; }
}
