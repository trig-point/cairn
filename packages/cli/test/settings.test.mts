import assert from "node:assert/strict";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { resolveModelSettingsPaths } from "@cairn/contract/config";
import { requestSettingsReset, runSettingsCommand } from "../src/settings.ts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

const testOptions = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

async function withPeer(
  socketPath: string,
  reply: string,
  run: (requests: unknown[]) => Promise<void>,
  beforeReply: () => void = () => undefined,
): Promise<void> {
  const requests: unknown[] = [];
  const clients = new Set<Socket>();
  const server = createServer((socket) => {
    clients.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => clients.delete(socket));
    let incoming = "";
    socket.on("data", (chunk: Buffer) => {
      incoming += chunk.toString("utf8");
      if (!incoming.includes("\n")) return;
      requests.push(JSON.parse(incoming));
      beforeReply();
      socket.end(reply);
    });
  });
  await new Promise<void>((resolveListening, rejectListening) => {
    server.once("error", rejectListening);
    server.listen(socketPath, resolveListening);
  });
  try {
    await run(requests);
  } finally {
    for (const socket of clients) socket.destroy();
    await new Promise<void>((resolveClosed, rejectClosed) => {
      server.close((error) => error === undefined ? resolveClosed() : rejectClosed(error));
    });
  }
}

void test("IPC client sends only the key and requires an explicit successful result", testOptions, async () => {
  const directory = await mkdtemp(join(tmpdir(), "rs-"));
  const socketPath = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, directory).socketPath;
  try {
    await withPeer(socketPath, '{"ok":true,"result":{"appliedVersion":"v1"}}\n', async (requests) => {
      assert.deepEqual(await requestSettingsReset(socketPath, "MODEL_DEFAULT"), { appliedVersion: "v1" });
      assert.deepEqual(requests, [{ key: "MODEL_DEFAULT" }]);
    });
    for (const reply of ['{"ok":false,"error":"private-value"}\n', '{}\n', '{"ok":true}\n', 'not-json\n', '']) {
      await withPeer(socketPath, reply, async () => {
        await assert.rejects(requestSettingsReset(socketPath, "all"), { message: "reset-failed" });
      });
    }
    await assert.rejects(requestSettingsReset(socketPath, "all"), { message: "reset-failed" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("command resolves connector IPC from the selected config and main bin dispatches it", testOptions, async () => {
  const directory = await mkdtemp(join(tmpdir(), "rs-"));
  const environment = { ...process.env, HOME: directory, XDG_CONFIG_HOME: join(directory, "c"), XDG_STATE_HOME: join(directory, "s") };
  const input = buildInstallConfig({ role: "member", nodeId: "reset-fixture",
    uplinkUrl: `wss://uplink.${["example", "test"].join(".")}/connector`, environment });
  assert.ok(input.connector);
  input.connector.paths.stateRoot = directory;
  const configPath = join(directory, "selected.json");
  await writeFile(configPath, JSON.stringify({ ...input, fleet: { reviewResearchHostNodeId: "reset-fixture" } }));
  const socketPath = resolveModelSettingsPaths(directory, environment).resetSocketPath;
  const output: string[] = [];
  const clock = new SteppedAdmissionClock();
  const progress: string[] = [];
  const warnings: string[] = [];
  try {
    await withPeer(socketPath, '{"ok":true,"result":{"appliedVersion":"v1"}}\n', async (requests) => {
      assert.equal(await runSettingsCommand(["reset", "MODEL_DEFAULT", "--config", configPath], {
        clock, progress: { isTerminal: true, write: text => progress.push(text) },
        environment, print: (line) => output.push(line), warn: (line) => warnings.push(line),
      }), 0);
      assert.deepEqual(output, ["settings reset applied"]);
      assert.match(progress.join(""), /resetting settings \(2s\)/u);
      assert.equal(clock.pendingTimers(), 0);
      assert.deepEqual(warnings, []);
      const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning",
        fileURLToPath(new URL("../src/bin.ts", import.meta.url)), "settings", "reset", "--all", "--config", configPath],
      { env: environment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
        child.once("error", rejectExit);
        child.once("close", resolveExit);
      });
      assert.equal(exitCode, 0, stderr);
      assert.equal(stdout, "settings reset applied\n");
      assert.match(stderr, /cairn: resetting settings\ncairn: resetting settings: done\n/u);
      assert.deepEqual(requests, [{ key: "MODEL_DEFAULT" }, { key: "all" }]);
    }, () => { clock.step(2_100); });
    assert.equal(await runSettingsCommand(["reset", "--all", "--config", configPath], {
      clock, progress: { isTerminal: true, write: text => progress.push(text) },
      environment, print: (line) => output.push(line), warn: (line) => warnings.push(line),
    }), 1);
    assert.equal(clock.pendingTimers(), 0);
    assert.equal(warnings.at(-1), "cairn: settings reset failed");
    assert.equal(await runSettingsCommand(["reset", "--all", "--config", join(directory, "missing.json")], {
      environment, print: (line) => output.push(line), warn: (line) => warnings.push(line),
    }), 1);
    await writeFile(configPath, "{broken-private-value");
    assert.equal(await runSettingsCommand(["reset", "--all", "--config", configPath], {
      environment, print: (line) => output.push(line), warn: (line) => warnings.push(line),
    }), 1);
    assert.equal(warnings.at(-1), "cairn: settings reset failed");
    assert.equal(await runSettingsCommand(["reset"], {
      clock, progress: { isTerminal: true, write: text => progress.push(text) },
      environment, print: (line) => output.push(line), warn: (line) => warnings.push(line),
    }), 2);
    assert.equal(clock.pendingTimers(), 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
