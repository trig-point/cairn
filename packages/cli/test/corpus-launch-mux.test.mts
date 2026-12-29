import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { deriveCorpusLaunch, corpusControlInvocation, preflightCorpusSockets } from "../src/corpus-launch.ts";
import { MuxPreparationError, preparePinnedMux, takeMuxInstallLock } from "../src/mcp-mux-runtime.ts";
import { allowedEnvironment, launchFixture, finishCleanup, realNodeProbe, waitForCorpusDaemonExit } from "./support/corpus-launch-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

import { installCorpusMcpPeer } from "./support/corpus-mcp-peer.mts";
import { McpStdioClient } from "./support/corpus-launch-client.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS,
  skip: process.platform !== "darwin" || process.arch !== "arm64" ? "Pinned mux is qualified only on darwin/arm64" : false };
/** Must name a file on disk: with SIP off, dyld loads this into /usr/bin/env and aborts it if the path is missing (CAI-6411). libSystem is in the dyld shared cache, not on disk. */
const DYLD_POISON_LIBRARY = "/usr/lib/libffi-trampolines.dylib";
void test("CAI-6411 the DYLD poison names a file that exists, so an unrestricted first hop is not killed by dyld", { skip: process.platform !== "darwin" }, () => {
  assert.ok(existsSync(DYLD_POISON_LIBRARY), `${DYLD_POISON_LIBRARY} is missing: dyld aborts any non-SIP-restricted process that inherits it`);
});
void test("E2 real pinned mux: poisoned first daemon, second isolated owner, replacement and separate install", options, async (context) => {
  const fixture = await launchFixture();
  fixture.inputs = { ...fixture.inputs, probeNodeVersion: realNodeProbe(context.signal) };
  const clients: McpStdioClient[] = [];
  const definitions: Awaited<ReturnType<typeof deriveCorpusLaunch>>[] = [];
  const daemonPids = new Map<number, string>();
  const failures: unknown[] = [];
  async function recordDaemon(definition: Awaited<ReturnType<typeof deriveCorpusLaunch>>): Promise<number> {
    const invocation = corpusControlInvocation(definition, ["status"]);
    const result = await promisify(execFile)(invocation.command, [...invocation.args], { env: {}, cwd: fixture.home });
    const status = JSON.parse(result.stdout) as { daemon: boolean; pid: number; engine_name: string };
    assert.equal(status.daemon, true); assert.equal(status.engine_name, "mcp-mux");
    assert.ok(Number.isSafeInteger(status.pid) && status.pid > 0); daemonPids.set(status.pid, definition.namespace);
    return status.pid;
  }
  try {
    const muxContext = { environment: fixture.inputs.environment, platform: process.platform, architecture: process.arch };
    const lock = await takeMuxInstallLock(muxContext);
    try { await preparePinnedMux(muxContext); }
    catch (error) {
      if (!(error instanceof MuxPreparationError) || !["download-unavailable", "download-http-error", "download-timeout"].includes(error.code)) throw error;
      context.skip(`Verified pin unavailable: ${error.code}`); return;
    } finally { lock.release(); }
    await installCorpusMcpPeer(fixture.serverPath, "env-fixture", [{ name: "environment", description: "Read environment", inputSchema: { type: "object" } }]);
    const definition = await deriveCorpusLaunch(fixture.inputs); definitions.push(definition);
    await mkdir(definition.namespace, { recursive: true, mode: 0o700 });
    const expected = allowedEnvironment(fixture.home, definition.namespace, fixture.paths.configHome, fixture.inputs.publisher.canonical.authoringRoot);
    const poison = { ...expected, HTTP_PROXY: "poison", NODE_OPTIONS: "--no-warnings", NODE_PATH: "/poison", CAIRN_PUBLISHER_LIFETIME_FD: "bad",
      AIDB_UNKNOWN: "poison", CAIRN_UNKNOWN: "poison", MCPMUX_UNKNOWN: "poison", MCP_MUX_UNKNOWN: "poison", AWS_SECRET_ACCESS_KEY: "fixture-only" };
    const outer = { ...poison, HTTPS_PROXY: "poison", ALL_PROXY: "poison", MCP_MUX_DAEMON: "/poison", MCP_MUX_NO_DAEMON: "1",
      MCPMUX_ACTIVE_ENGINE_FILE: "/poison", MCPMUX_LAUNCHER_OWNS_DAEMON: "1", MCPMUX_ENGINE: "0", MCPMUX_DISABLE_LAUNCHER: "0",
      NODE_EXTRA_CA_CERTS: "/poison", DYLD_INSERT_LIBRARIES: DYLD_POISON_LIBRARY, NPM_CONFIG_USERCONFIG: "/poison", OPENAI_API_KEY: "fixture-only" };
    const first = new McpStdioClient(definition.registration, fixture.home, outer, context.signal); clients.push(first);
    await first.initialize();
    const initialDaemon = await recordDaemon(definition);
    const initial = await first.environment(); assert.deepEqual(initial.env, expected);
    const sessions: Record<string, string>[] = [{ HERDR_PANE_ID: "w1:p1", CLAUDE_JOB_DIR: "", CAIRN_AGENT_KIND: "director" },
      { HERDR_PANE_ID: "w2:p2", CLAUDE_JOB_DIR: "/jobs/example", CAIRN_AGENT_KIND: "" }];
    const panes = sessions.map(session => {
      // Claude expands the registration's words before it starts the command.
      const args = definition.registration.args.map(word => word.replace(/\$\{(\w+):-\}/gu, (_whole, name: string) => session[name]!));
      return new McpStdioClient({ ...definition.registration, args }, fixture.home, outer, context.signal);
    });
    clients.push(...panes);
    for (const pane of panes) await pane.initialize();
    // Read only once both are up, so a shared server would show.
    for (const [index, session] of sessions.entries()) assert.deepEqual((await panes[index]!.environment()).env, { ...expected, ...session });
    const second = new McpStdioClient(definition.registration, fixture.home, { ...outer, CAIRN_PUBLISHER_LIFETIME_FD: "3" }, context.signal); clients.push(second);
    await second.initialize(); assert.deepEqual((await second.environment()).env, expected);
    const sockets = (await readdir(definition.namespace)).filter(name => /-r1\.ctl\.sock$/u.test(name));
    assert.equal(sockets.length, 1);
    const socketBytes = Buffer.byteLength(join(definition.namespace, sockets[0]!));
    assert.ok(socketBytes <= preflightCorpusSockets(fixture.home).owner);
    context.diagnostic(`second owner -r1 endpoint ${socketBytes} bytes; bound ${preflightCorpusSockets(fixture.home).owner}`);
    process.kill(initial.pid, "SIGKILL");
    let reply = await first.request("tools/call", { name: "environment", arguments: {} });
    while (reply.error !== undefined) {
      context.diagnostic(`replacement pending: ${reply.error.message}`);
      reply = await first.request("tools/call", { name: "environment", arguments: {} });
    }
    let replacement = JSON.parse(reply.result!.content![0]!.text) as { env: Record<string, string>; pid: number };
    while (replacement.pid === initial.pid) replacement = await first.environment();
    assert.deepEqual(replacement.env, expected);
    const other = await deriveCorpusLaunch({ ...fixture.inputs, environment: { HOME: fixture.home, XDG_CONFIG_HOME: join(fixture.home, "separate install") }, disableDense: "1" });
    definitions.push(other); await mkdir(other.namespace, { mode: 0o700 });
    const otherClient = new McpStdioClient(other.registration, fixture.home, outer, context.signal); clients.push(otherClient); await otherClient.initialize();
    await recordDaemon(other);
    assert.deepEqual((await otherClient.environment()).env, { ...allowedEnvironment(fixture.home, other.namespace, join(fixture.home, "separate install"), fixture.inputs.publisher.canonical.authoringRoot), CAIRN_DISABLE_DENSE: "1" });
    assert.notEqual(other.namespace, definition.namespace);
    assert.deepEqual((await first.environment()).env, expected);
    context.diagnostic(`first PID ${initial.pid}; replacement PID ${replacement.pid}; separate namespaces ${definition.namespaceId}/${other.namespaceId}`);
    for (const client of clients) await client.close();
    const stop = corpusControlInvocation(definition, ["stop", "--force"]);
    await promisify(execFile)(stop.command, [...stop.args], { env: {}, cwd: fixture.home });
    // Mux acknowledges shutdown before its daemon releases the control socket.
    await waitForCorpusDaemonExit(initialDaemon, context.signal, definition.namespace);
    daemonPids.delete(initialDaemon);
    const unsanitized = new McpStdioClient({ command: definition.prefix.at(-1)!, args: definition.registration.args.slice(definition.prefix.length), env: {} }, fixture.home, poison, context.signal);
    clients.push(unsanitized); await unsanitized.initialize(); await recordDaemon(definition);
    const leaked = (await unsanitized.environment()).env;
    assert.throws(() => assert.deepEqual(leaked, expected), assert.AssertionError);
    assert.equal(leaked.HTTP_PROXY, "poison"); assert.equal(leaked.CAIRN_PUBLISHER_LIFETIME_FD, "bad");
    context.diagnostic("RED control: unsanitized real daemon fails the exact environment oracle");
  } catch (error) { failures.push(error); }
  finally {
    const remaining = new Set(daemonPids.keys());
    const cleanupSignal = AbortSignal.timeout(BACKUP_TEST_HANG_CEILING_MILLISECONDS);
    await finishCleanup([
      ...clients.map(client => () => client.close()),
      ...definitions.map(definition => async () => {
        const stop = corpusControlInvocation(definition, ["stop", "--force"]);
        await promisify(execFile)(stop.command, [...stop.args], { env: {}, cwd: fixture.home, signal: cleanupSignal });
      }),
      ...[...daemonPids].map(([pid, namespace]) => async () => {
        await waitForCorpusDaemonExit(pid, cleanupSignal, namespace);
        remaining.delete(pid);
      }),
      async () => {
        assert.equal(remaining.size, 0, "Owned daemons remain; scratch HOME retained");
        await fixture.cleanup();
        context.diagnostic(`cleanup: ${daemonPids.size} owned daemons exited; scratch HOME removed`);
      },
    ], failures);
  }
});

for (const wait of [false, true]) {
  void test(`E2 shutdown race ${wait ? "waits for retirement before a fresh daemon starts" : "without the wait fails after fast_ping with spawn ENOENT"}`, options, async (context) => {
    const fixture = await launchFixture();
    let client: McpStdioClient | undefined;
    let retiring: ReturnType<typeof spawn> | undefined;
    let retiringStdinError: NodeJS.ErrnoException | undefined;
    let daemonPid: number | undefined;
    let definition: Awaited<ReturnType<typeof deriveCorpusLaunch>> | undefined;
    const cleanupSignal = AbortSignal.timeout(BACKUP_TEST_HANG_CEILING_MILLISECONDS);
    try {
      const preparation = { environment: fixture.inputs.environment, platform: process.platform, architecture: process.arch };
      const lock = await takeMuxInstallLock(preparation);
      try { await preparePinnedMux(preparation); }
      catch (error) {
        if (!(error instanceof MuxPreparationError) || !["download-unavailable", "download-http-error", "download-timeout"].includes(error.code)) throw error;
        context.skip(`Verified pin unavailable: ${error.code}`); return;
      } finally { lock.release(); }
      definition = await deriveCorpusLaunch(fixture.inputs);
      await mkdir(definition.namespace, { recursive: true, mode: 0o700 });
      await installCorpusMcpPeer(fixture.serverPath, "env-fixture", [{ name: "environment", description: "Read environment", inputSchema: { type: "object" } }]);
      const peerPath = fileURLToPath(new URL("./support/corpus-launch-retiring-peer.mts", import.meta.url));
      const socketPath = join(definition.namespace, ["mcp-mux-muxd", "ctl", "sock"].join("."));
      retiring = spawn(process.execPath, [peerPath, socketPath],
        { env: {}, stdio: "pipe", signal: context.signal });
      await once(createInterface({ input: retiring.stdout! }), "line", { signal: context.signal });
      if (wait) {
        const retired = waitForCorpusDaemonExit(retiring.pid!, context.signal, definition.namespace);
        retiring.stdin!.end("retire\n");
        await retired;
      }
      client = new McpStdioClient(definition.registration, fixture.home, {}, context.signal);
      if (!wait) {
        await assert.rejects(client.initialize(), /fast_ping[^\n]*status=ok[\s\S]*daemon_rpc_spawn[\s\S]*no such file or directory/u);
        context.diagnostic("RED control: retiring peer replies to fast_ping after removing its socket; spawn fails with ENOENT");
      } else {
        await client.initialize();
        const status = corpusControlInvocation(definition, ["status"]);
        const output = await promisify(execFile)(status.command, [...status.args], { env: {}, cwd: fixture.home, signal: context.signal });
        const parsed = JSON.parse(output.stdout) as { daemon: boolean; pid: number };
        assert.equal(parsed.daemon, true);
        assert.ok(Number.isSafeInteger(parsed.pid) && parsed.pid > 0);
        daemonPid = parsed.pid;
        assert.notEqual(daemonPid, retiring.pid);
        assert.deepEqual((await client.environment()).env, definition.environment);
        context.diagnostic("Shutdown wait admits a fresh real pinned daemon after the old PID and socket disappear");
      }
    } finally {
      if (client !== undefined) await client.close();
      if (retiring !== undefined && retiring.exitCode === null) {
        const closed = once(retiring, "close");
        // The peer already exits after replying to fast_ping, so cleanup may write after its stdin closes.
        retiring.stdin!.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "EPIPE") retiringStdinError ??= error;
        });
        retiring.stdin!.end("retire\n");
        await closed;
      }
      if (definition !== undefined && daemonPid !== undefined) {
        const stop = corpusControlInvocation(definition, ["stop", "--force"]);
        await promisify(execFile)(stop.command, [...stop.args], { env: {}, cwd: fixture.home, signal: cleanupSignal });
        await waitForCorpusDaemonExit(daemonPid, cleanupSignal, definition.namespace);
      }
      if (definition !== undefined && retiring?.pid !== undefined) await waitForCorpusDaemonExit(retiring.pid, cleanupSignal, definition.namespace);
      await fixture.cleanup();
    }
    if (retiringStdinError !== undefined) throw retiringStdinError;
  });
}
