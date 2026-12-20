import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { stopTaskJobLines } from "../src/windows-job.ts";
import { listenForWindowsStop, windowsStopPipePath, WINDOWS_STOP_PIPE_PREFIX, WINDOWS_STOP_REQUEST } from "../src/windows-stop-pipe.ts";
import { parseWindowsTaskName, type WindowsTaskName } from "../src/windows-task-name.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

function parseTask(raw: string): WindowsTaskName {
  const name = parseWindowsTaskName(raw);
  if (typeof name !== "string") throw new Error(name.message);
  return name;
}

let sequence = 0;

/** A fresh listening path: a named pipe on Windows, a socket file elsewhere. */
async function listenerPath(): Promise<Readonly<{ path: string; cleanup: () => Promise<void> }>> {
  sequence += 1;
  if (process.platform === "win32") return { path: `\\\\.\\pipe\\cairn-stop-test-${String(process.pid)}-${String(sequence)}`, cleanup: () => Promise.resolve() };
  const directory = await mkdtemp(join(tmpdir(), "cairn-stop-"));
  return { path: join(directory, "stop.sock"), cleanup: () => rm(directory, { recursive: true, force: true }) };
}

async function connected(path: string): Promise<Socket> {
  const client = connect(path);
  await once(client, "connect");
  return client;
}

/** Sends each chunk in its own write and resolves when the listener drops the connection. */
async function send(path: string, chunks: readonly string[]): Promise<void> {
  const client = await connected(path);
  client.on("error", () => undefined);
  const closed = once(client, "close");
  for (const chunk of chunks) await new Promise<void>((resolve, reject) => { client.write(chunk, (error) => { if (error) reject(error); else resolve(); }); });
  await closed;
}

// getActiveResourcesInfo lists only handles that keep the event loop alive, and the test's client is
// unreferenced too, so a pipe handle left over is the listener's. First in the file, so no earlier
// test's closing handle skews the count.
void test("an open client does not keep the listening process alive", { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS }, async () => {
  const { path, cleanup } = await listenerPath();
  const holding = () => process.getActiveResourcesInfo().filter((kind) => kind === "PipeWrap").length;
  const before = holding();
  const listener = listenForWindowsStop(() => undefined, { path });
  let client: Socket | undefined;
  try {
    await once(listener.server, "listening");
    const accepted = once(listener.server, "connection");
    client = await connected(path);
    client.unref();
    client.on("error", () => undefined);
    await accepted;
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    assert.equal(holding(), before, JSON.stringify(process.getActiveResourcesInfo()));
  } finally { client?.destroy(); listener.close(); await cleanup(); }
});

void test("the stop pipe's name and request line are pinned, and the C# sender builds them from the same constants", () => {
  assert.equal(windowsStopPipePath(4242), "\\\\.\\pipe\\cairn-stop-4242");
  assert.equal(WINDOWS_STOP_REQUEST, "cairn:stop\n");
  const sender = [...stopTaskJobLines(parseTask("cairn-pin"), "").matchAll(/FromBase64String\('([^']+)'\)/gu)]
    .map((match) => gunzipSync(Buffer.from(match[1]!, "base64")).toString("utf8"))
    .find((source) => source.includes("class CairnTaskJobProcesses"));
  assert.ok(sender !== undefined, "the stop lines carry the C# sender");
  assert.ok(sender.includes(`string path = ${JSON.stringify(WINDOWS_STOP_PIPE_PREFIX)} + serverId;`), "the sender's pipe path is the listener's prefix");
  assert.ok(sender.includes(`GetBytes(${JSON.stringify(WINDOWS_STOP_REQUEST)})`), "the sender writes the listener's request line");
});

void test("the full request line calls stop once, and stop closes the listener", { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS }, async () => {
  const { path, cleanup } = await listenerPath();
  let stops = 0;
  const listener = listenForWindowsStop(() => { stops += 1; listener.close(); }, { path });
  try {
    await once(listener.server, "listening");
    await send(path, ["cairn:", "stop\n"]);
    assert.equal(stops, 1);
    if (listener.server.listening) await once(listener.server, "close");
    const refused = connect(path);
    const [error] = await once(refused, "error") as [NodeJS.ErrnoException];
    assert.ok(["ENOENT", "ECONNREFUSED"].includes(error.code ?? ""), error.message);
    assert.equal(stops, 1);
  } finally { listener.close(); await cleanup(); }
});

for (const [name, chunks] of [
  ["a bare connect", []],
  ["a wrong line of the same length", ["cairn:stip\n"]],
  ["a short line", ["stop\n"]],
  ["the request line followed by more bytes", [`${WINDOWS_STOP_REQUEST}x`]],
  ["an overflowing line", ["x".repeat(4096)]],
] as const) {
  void test(`${name} does not call stop, and the listener drops the connection`, { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS }, async () => {
    const { path, cleanup } = await listenerPath();
    let stops = 0;
    const listener = listenForWindowsStop(() => { stops += 1; }, { path });
    try {
      await once(listener.server, "listening");
      if (chunks.length === 0 || chunks[0] === "stop\n") {
        const client = await connected(path);
        const closed = once(client, "close");
        for (const chunk of chunks) client.write(chunk);
        client.end();
        await closed;
      } else {
        await send(path, chunks);
      }
      assert.equal(stops, 0);
      await send(path, [WINDOWS_STOP_REQUEST]);
      assert.equal(stops, 1, "the listener still serves the next request");
    } finally { listener.close(); await cleanup(); }
  });
}

void test("a failed listen is logged and the process carries on", { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS }, async () => {
  const { path, cleanup } = await listenerPath();
  const first = listenForWindowsStop(() => undefined, { path });
  try {
    await once(first.server, "listening");
    const lines: string[] = [];
    const second = listenForWindowsStop(() => undefined, { path, log: (line) => { lines.push(line); } });
    await once(second.server, "error");
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^cairn: stop pipe unavailable/u);
    second.close();
  } finally { first.close(); await cleanup(); }
});
