import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { buildMemberInstallConfig } from "@cairn/contract/install-config";
import { createPaneCheck, windowsParents } from "../src/pane-check.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS as timeout } from "./support/hang-ceiling.mts";

const PANE = "w1:p7";
const itself = () => Promise.resolve({ pids: new Set([process.pid]) });
type Answer = Readonly<{ result: Record<string, unknown> }> | Readonly<{ error: Record<string, unknown> }> | "silent";
const pane = (processInfo: Record<string, unknown>): Answer => ({ result: { type: "pane_process_info", process_info: { pane_id: PANE, ...processInfo } } });

/** A Herdr socket that answers each ping and then `answer`, and the environment of a machine configured for it. */
async function herdr(context: TestContext, answer: Answer) {
  const root = await mkdtemp(join(tmpdir(), "cairn-pane-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = process.platform === "win32" ? `//./pipe/cairn-pane-${randomUUID()}` : join(root, "herdr.sock");
  const asked: unknown[] = [];
  const server = createServer(socket => {
    socket.on("error", () => undefined);
    socket.setEncoding("utf8").once("data", (frame: string) => {
      const { id, method, params } = JSON.parse(frame) as { id: string; method: string; params: unknown };
      if (method === "ping") { socket.end(`${JSON.stringify({ id, result: { type: "pong", protocol: 22 } })}\n`); return; }
      asked.push([method, params]);
      if (answer === "silent") server.emit("silent", socket);
      else socket.end(`${JSON.stringify({ id, ...answer })}\n`);
    });
  });
  server.listen(path);
  await once(server, "listening");
  context.after(() => { server.close(); });
  const environment = { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const config = buildMemberInstallConfig({ nodeId: "member", uplinkUrl: "ws://127.0.0.1:1/connector", repositoryRoot: root,
    environment, nodeProgram: process.execPath, connectorLabel: "fixture" });
  config.daemon.stateFeedUrl = `unix:///${encodeURIComponent(path.slice(1))}`;
  const configPath = resolveConfigFilePath(environment);
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify(config));
  return { environment, server, asked };
}

void test("a pane is accepted only when Herdr names the same pane and its shell is this process or a parent", { timeout }, async context => {
  const lost = { refusal: "not-in-pane" };
  for (const [name, answer, expected] of [
    ["the shell is this process", pane({ shell_pid: process.pid }), undefined],
    ["the shell is a parent", pane({ shell_pid: process.ppid }), undefined],
    ["an old ID that Herdr answers with the new one", pane({ pane_id: "w2:p1", shell_pid: process.pid }), lost],
    ["no such pane", { error: { code: "pane_not_found", message: "no pane" } }, lost],
    ["no shell in the answer", pane({}), { refusal: "pane-unchecked", cause: "no-shell" }],
    ["another error", { error: { code: "internal", message: "detail" } }, { refusal: "pane-unchecked", cause: "daemon-error" }],
  ] as const) {
    const { environment, asked } = await herdr(context, answer);
    // One real read is enough: each one starts PowerShell on Windows.
    const check = createPaneCheck(environment, name === "the shell is a parent" ? {} : { read: itself });
    assert.deepEqual(await check(PANE), expected, name);
    assert.deepEqual(asked, [["pane.process_info", { pane_id: PANE }]], name);
  }
});

void test("a shell that is not among the parents is refused, by the other name while a parent is unread, and a full read is kept", { timeout }, async context => {
  const { environment } = await herdr(context, pane({ shell_pid: 20 }));
  const reads = [{ pids: new Set([40, 30]), cut: new Error("unread") }, { pids: new Set([40, 30]) }, { pids: new Set([40, 30, 20]) }];
  const check = createPaneCheck(environment, { read: () => Promise.resolve(reads.shift()!) });
  assert.deepEqual(await check(PANE), { refusal: "pane-unchecked", cause: "parents-unread" });
  assert.deepEqual(await check(PANE), { refusal: "not-in-pane" });
  assert.deepEqual(await check(PANE), { refusal: "not-in-pane" });
  assert.equal(reads.length, 1);
});

void test("a Herdr that is not there or never answers leaves the pane unchecked, and the limit closes the socket", { timeout }, async context => {
  const gone = await herdr(context, pane({ shell_pid: process.pid }));
  gone.server.close();
  await once(gone.server, "close");
  assert.deepEqual(await createPaneCheck(gone.environment, { read: itself })(PANE), { refusal: "pane-unchecked", cause: "transport" });

  const silent = await herdr(context, "silent");
  const limit = new AbortController();
  const held = once(silent.server, "silent") as Promise<[Socket]>;
  const checked = createPaneCheck(silent.environment, { limit: () => limit.signal, read: itself })(PANE);
  const [socket] = await held;
  const closed = once(socket, "close");
  limit.abort();
  assert.deepEqual(await checked, { refusal: "pane-unchecked", cause: "transport" });
  await closed;
});

void test("on Windows the parents end at a process that started after its child, and a missing start time is named", () => {
  const [early, later, latest] = ["2026-01-05T10:00:00.0000000Z", "2026-01-05T10:00:01.0000000Z", "2026-01-05T10:00:02.0000000Z"];
  const rows = (shellStarted: string) => [
    { pid: 40, parent: 30, started: latest }, { pid: 30, parent: 20, started: later }, { pid: 20, parent: 10, started: shellStarted },
  ];
  assert.deepEqual(windowsParents(rows(early), 40), { pids: new Set([40, 30, 20]) });
  assert.deepEqual(windowsParents(rows(latest), 40), { pids: new Set([40, 30]) });
  for (const [unread, pids] of [[rows(""), [40, 30]], [[], [40]]] as const) {
    const read = windowsParents(unread, 40);
    assert.deepEqual(read.pids, new Set(pids));
    assert.ok(read.cut instanceof Error);
  }
});

void test("CAI-7961: a Windows broken parent chain accepts a shared console with the pane shell, refuses a different console, and skips fallback on a normal chain", { timeout }, async context => {
  const [early, later, latest] = ["2026-01-05T10:00:00.0000000Z", "2026-01-05T10:00:01.0000000Z", "2026-01-05T10:00:02.0000000Z"];
  const rows = [
    { pid: 50, parent: 40, started: latest }, // node.exe -> cmd.exe -> exited timeout.exe (35)
    { pid: 40, parent: 35, started: later },
    { pid: 25, parent: 20, started: later },  // descendant of pane shell 20 on the same ConPTY
    { pid: 20, parent: 10, started: early },  // pane shell
  ];
  const { environment } = await herdr(context, pane({ shell_pid: 20 }));

  const sharedDirect = createPaneCheck(environment, {
    selfPid: 50,
    read: () => Promise.resolve({ pids: new Set([50, 40]), exitedParent: true, rows, consolePids: new Set([50, 40, 20]) }),
  });
  assert.equal(await sharedDirect(PANE), undefined, "shared console with shell_pid passes");

  const sharedDescendant = createPaneCheck(environment, {
    selfPid: 50,
    read: () => Promise.resolve({ pids: new Set([50, 40]), exitedParent: true, rows, consolePids: new Set([50, 25]) }),
  });
  assert.equal(await sharedDescendant(PANE), undefined, "shared console with live descendant of shell_pid passes");

  const spoofedPane = createPaneCheck(environment, {
    selfPid: 50,
    read: () => Promise.resolve({ pids: new Set([50, 40]), exitedParent: true, rows, consolePids: new Set([50, 40, 999]) }),
  });
  assert.deepEqual(await spoofedPane(PANE), { refusal: "not-in-pane" }, "broken chain without shared console is refused");

  const detached = createPaneCheck(environment, {
    selfPid: 50,
    read: () => Promise.resolve({ pids: new Set([50, 40]), exitedParent: true, rows, consolePids: new Set([20]) }),
  });
  assert.deepEqual(await detached(PANE), { refusal: "not-in-pane" }, "console list without selfPid is refused");

  const pidReused = createPaneCheck(environment, {
    selfPid: 50,
    read: () => Promise.resolve({ pids: new Set([50, 40]), exitedParent: false, rows, consolePids: new Set([50, 20]) }),
  });
  assert.deepEqual(await pidReused(PANE), { refusal: "not-in-pane" }, "non-exited stop does not use console fallback");

  const normalChain = createPaneCheck(environment, {
    selfPid: 50,
    read: () => Promise.resolve({ pids: new Set([50, 40, 20]), exitedParent: true, rows, consoleCut: new Error("console unread") }),
  });
  assert.equal(await normalChain(PANE), undefined, "normal parent chain passes without consulting console fallback");

  const consoleFailed = createPaneCheck(environment, {
    selfPid: 50,
    read: () => Promise.resolve({ pids: new Set([50, 40]), exitedParent: true, rows, consolePids: new Set(), consoleCut: new Error("console unread") }),
  });
  assert.deepEqual(await consoleFailed(PANE), { refusal: "pane-unchecked", cause: "parents-unread" }, "console read failure reports pane-unchecked");
});
