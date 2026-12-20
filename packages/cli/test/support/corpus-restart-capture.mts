#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { corpusControlInvocation, deriveCorpusLaunch } from "../../src/corpus-launch.ts";
import { preparePinnedMux, takeMuxInstallLock } from "../../src/mcp-mux-runtime.ts";
import { McpStdioClient } from "./corpus-launch-client.mts";
import { launchFixture, realNodeProbe, waitForCorpusDaemonExit } from "./corpus-launch-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./backup-sandbox.mts";
import { installCorpusMcpPeer } from "./corpus-mcp-peer.mts";

assert.equal(process.platform, "darwin", "Capture requires the qualified darwin/arm64 host");
assert.equal(process.arch, "arm64", "Capture requires the qualified darwin/arm64 host");
const signal = AbortSignal.timeout(BACKUP_TEST_HANG_CEILING_MILLISECONDS);
const fixture = await launchFixture();
const clients: McpStdioClient[] = [];
let daemonPid: number | undefined;
let definition: Awaited<ReturnType<typeof deriveCorpusLaunch>> | undefined;
let captured = false;
try {
  const muxContext = { environment: fixture.inputs.environment, platform: "darwin" as const, architecture: "arm64" };
  const lock = await takeMuxInstallLock(muxContext);
  try { await preparePinnedMux(muxContext); } finally { lock.release(); }
  await installCorpusMcpPeer(fixture.serverPath, "restart-fixture");
  definition = await deriveCorpusLaunch({ ...fixture.inputs, platform: "darwin", architecture: "arm64", probeNodeVersion: realNodeProbe(signal) });
  await mkdir(definition.namespace, { recursive: true, mode: 0o700 });
  const invoke = async (args: readonly string[]) => {
    const invocation = corpusControlInvocation(definition!, args);
    return (await promisify(execFile)(invocation.command, [...invocation.args], { env: {}, cwd: fixture.home, signal })).stdout;
  };
  for (const cwd of [fixture.home, join(fixture.home, "second project")]) {
    await mkdir(cwd, { recursive: true });
    const client = new McpStdioClient(definition.registration, cwd, {}, signal);
    clients.push(client); await client.initialize("restart-fixture");
    const status = JSON.parse(await invoke(["status"])) as { pid: number };
    assert.ok(Number.isSafeInteger(status.pid) && status.pid > 0); daemonPid = status.pid;
  }
  const statusBytes = await invoke(["status"]);
  const control = new McpStdioClient(corpusControlInvocation(definition, ["serve"]), fixture.home, {}, signal);
  clients.push(control); await control.initialize("mcp-mux");
  const list = await control.request("tools/call", { name: "mux_list", arguments: { all: true, verbose: true } });
  assert.equal(list.error, undefined); assert.equal(list.result?.isError, undefined);
  const metadata = { capture: "Captured from pinned mcp-mux v0.31.0 using a scratch launchFixture with two initialized isolated clients across CWDs. The status CLI and serve tools/call mux_list with all:true and verbose:true returned no environment values.",
    pinDigest: definition.pinDigest, namespace: definition.namespace,
    launch: { command: definition.registration.args.at(-2), args: [definition.registration.args.at(-1)] },
    statusBytes, listBytes: JSON.stringify(list) };
  await writeFile(new URL("../fixtures/corpus-restart/captured.txt", import.meta.url), `${JSON.stringify(metadata, null, 2)}\n`);
  captured = true;
  console.log(`capture: daemon=${daemonPid}; namespace=${definition.namespace}; status=${Buffer.byteLength(statusBytes)} bytes; list=${Buffer.byteLength(metadata.listBytes)} bytes`);
} finally {
  for (const client of clients) await client.close();
  if (definition !== undefined) {
    if (daemonPid === undefined) {
      const statusInvocation = corpusControlInvocation(definition, ["status"]);
      const response = await promisify(execFile)(statusInvocation.command, [...statusInvocation.args], { env: {}, cwd: fixture.home, signal });
      const status = JSON.parse(response.stdout) as { pid: number };
      assert.ok(Number.isSafeInteger(status.pid) && status.pid > 0); daemonPid = status.pid;
    }
    const invocation = corpusControlInvocation(definition, ["stop", "--force"]);
    await promisify(execFile)(invocation.command, [...invocation.args], { env: {}, cwd: fixture.home, signal });
    await waitForCorpusDaemonExit(daemonPid, signal, definition.namespace);
  }
  await fixture.cleanup();
  console.log(`cleanup: daemon=${daemonPid ?? "none"} exited; scratch HOME removed; captured=${captured}`);
}
