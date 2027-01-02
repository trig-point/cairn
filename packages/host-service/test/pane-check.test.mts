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
import { createPaneCheck, parseWindowsParents, windowsParents } from "../src/pane-check.ts";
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
      socket.once("close", () => { server.emit("answer-closed"); });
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
    const check = createPaneCheck(environment, name === "the shell is a parent" ? { limit: () => AbortSignal.timeout(timeout) } : { read: itself });
    assert.deepEqual(await check(PANE), expected, name);
    assert.deepEqual(asked, [["pane.process_info", { pane_id: PANE }]], name);
  }
});

void test("the default five-second limit leaves a slow parent lookup unchecked", { timeout }, async context => {
  const { environment, server } = await herdr(context, pane({ shell_pid: 20 }));
  const controller = new AbortController();
  let elapsed = 0;
  let deadline = 0;
  const advanceClock = (milliseconds: number) => {
    elapsed += milliseconds;
    if (elapsed >= deadline) controller.abort();
  };
  context.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    assert.equal(milliseconds, 5_000);
    deadline = milliseconds;
    return controller.signal;
  });
  const answered = once(server, "answer-closed");
  const checked = createPaneCheck(environment, {
    read: signal => new Promise(resolve => {
      signal.addEventListener("abort", () => { resolve({ pids: new Set([20]) }); }, { once: true });
    }),
  })(PANE);
  await answered;
  advanceClock(4_999);
  assert.equal(controller.signal.aborted, false);
  advanceClock(1);
  assert.deepEqual(await checked, { refusal: "pane-unchecked", cause: "parents-timed-out" });
  context.mock.restoreAll();
});

void test("a parent answer arriving after its limit cannot prove the pane", { timeout }, async context => {
  const { environment, server, asked } = await herdr(context, pane({ shell_pid: 20 }));
  const limit = new AbortController();
  const nextLimit = new AbortController();
  let release!: (answer: { pids: Set<number> }) => void;
  const parents = new Promise<{ pids: Set<number> }>(resolve => { release = resolve; });
  const answered = once(server, "answer-closed");
  let reads = 0;
  const check = createPaneCheck(environment, {
    limit: () => reads === 0 ? limit.signal : nextLimit.signal,
    read: () => { reads += 1; return reads === 1 ? parents : Promise.resolve({ pids: new Set([30]) }); },
  });
  const checked = check(PANE);
  await answered;
  limit.abort();
  release({ pids: new Set([20]) });
  assert.deepEqual(await checked, { refusal: "pane-unchecked", cause: "parents-timed-out" });
  assert.deepEqual(await check(PANE), { refusal: "not-in-pane" });
  assert.equal(reads, 2);
  assert.equal(asked.length, 2);
});

void test("a console answer arriving after its limit cannot prove the pane", { timeout }, async context => {
  const { environment } = await herdr(context, pane({ shell_pid: 20 }));
  const fallbackLimit = new AbortController();
  let limits = 0;
  const check = createPaneCheck(environment, {
    limit: () => { limits += 1; return limits === 1 ? new AbortController().signal : fallbackLimit.signal; },
    read: (_signal, includeConsole) => {
      if (includeConsole === true) {
        fallbackLimit.abort();
        return Promise.resolve({ pids: new Set([20]) });
      }
      return Promise.resolve({ pids: new Set([30]), exitedParent: true });
    },
  });
  assert.deepEqual(await check(PANE), { refusal: "pane-unchecked", cause: "parents-timed-out" });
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
    { pid: 25, parent: 20, started: later },  // descendant of pane shell 20 in another console
    { pid: 20, parent: 10, started: early },  // pane shell
  ];
  const { environment } = await herdr(context, pane({ shell_pid: 20 }));

  // Lazy fallback: intact parent chain never requests console attachment.
  const normalModes: boolean[] = [];
  const normalChain = createPaneCheck(environment, {
    selfPid: 50,
    read: (_signal, includeConsole = false) => {
      normalModes.push(includeConsole);
      return Promise.resolve({ pids: new Set([50, 40, 20]), exitedParent: true });
    },
  });
  assert.equal(await normalChain(PANE), undefined, "normal parent chain passes");
  assert.deepEqual(normalModes, [false], "intact parent chain skips lazy console read");

  // Direct shared console with shellPid and valid start-time ordering passes.
  const sharedModes: boolean[] = [];
  const sharedDirect = createPaneCheck(environment, {
    selfPid: 50,
    read: (_signal, includeConsole = false) => {
      sharedModes.push(includeConsole);
      return Promise.resolve(includeConsole
        ? { pids: new Set([50, 40]), exitedParent: true, rows, consolePids: new Set([50, 40, 20]) }
        : { pids: new Set([50, 40]), exitedParent: true });
    },
  });
  assert.equal(await sharedDirect(PANE), undefined, "shared console with shell_pid passes");
  assert.deepEqual(sharedModes, [false, true], "broken chain triggers lazy console read");

  // A descendant of shellPid in a separate CREATE_NEW_CONSOLE without shellPid itself must NOT pass.
  const descendantOnly = createPaneCheck(environment, {
    selfPid: 50,
    read: (_signal, includeConsole = false) => Promise.resolve(includeConsole
      ? { pids: new Set([50, 40]), exitedParent: true, rows, consolePids: new Set([50, 25]) }
      : { pids: new Set([50, 40]), exitedParent: true }),
  });
  assert.deepEqual(await descendantOnly(PANE), { refusal: "not-in-pane" }, "descendant-only console is refused");

  // A younger process reusing shellPid on the same console must NOT pass; missing start time is unchecked.
  const youngerShellRows = [
    { pid: 50, parent: 40, started: later },
    { pid: 40, parent: 35, started: early },
    { pid: 20, parent: 10, started: latest },
  ];
  const youngerShell = createPaneCheck(environment, {
    selfPid: 50,
    read: (_signal, includeConsole = false) => Promise.resolve(includeConsole
      ? { pids: new Set([50, 40]), exitedParent: true, rows: youngerShellRows, consolePids: new Set([50, 20]) }
      : { pids: new Set([50, 40]), exitedParent: true }),
  });
  assert.deepEqual(await youngerShell(PANE), { refusal: "not-in-pane" }, "shell started after self is refused");

  const missingStartRows = [
    { pid: 50, parent: 40, started: latest },
    { pid: 40, parent: 35, started: later },
    { pid: 20, parent: 10, started: "" },
  ];
  const missingStart = createPaneCheck(environment, {
    selfPid: 50,
    read: (_signal, includeConsole = false) => Promise.resolve(includeConsole
      ? { pids: new Set([50, 40]), exitedParent: true, rows: missingStartRows, consolePids: new Set([50, 20]) }
      : { pids: new Set([50, 40]), exitedParent: true }),
  });
  assert.deepEqual(await missingStart(PANE), { refusal: "pane-unchecked", cause: "parents-unread" }, "missing shell start time is unchecked");

  // Spoofed pane on another console or unattached selfPid is refused.
  const spoofedPane = createPaneCheck(environment, {
    selfPid: 50,
    read: (_signal, includeConsole = false) => Promise.resolve(includeConsole
      ? { pids: new Set([50, 40]), exitedParent: true, rows, consolePids: new Set([50, 40, 999]) }
      : { pids: new Set([50, 40]), exitedParent: true }),
  });
  assert.deepEqual(await spoofedPane(PANE), { refusal: "not-in-pane" }, "broken chain without shared console is refused");

  const detached = createPaneCheck(environment, {
    selfPid: 50,
    read: (_signal, includeConsole = false) => Promise.resolve(includeConsole
      ? { pids: new Set([50, 40]), exitedParent: true, rows, consolePids: new Set([20]) }
      : { pids: new Set([50, 40]), exitedParent: true }),
  });
  assert.deepEqual(await detached(PANE), { refusal: "not-in-pane" }, "console list without selfPid is refused");

  // Non-exited stop (e.g., reached root) does not trigger console fallback.
  let rootFallback = 0;
  const rootStop = createPaneCheck(environment, {
    selfPid: 50,
    read: (_signal, includeConsole = false) => {
      if (includeConsole) rootFallback += 1;
      return Promise.resolve({ pids: new Set([50, 40]), exitedParent: false });
    },
  });
  assert.deepEqual(await rootStop(PANE), { refusal: "not-in-pane" }, "root stop does not use console fallback");
  assert.equal(rootFallback, 0);

  // Console read failure returns pane-unchecked, keeps the cached intact parent read, and reads console fresh on retry.
  let parentReads = 0;
  let consoleReads = 0;
  const retryable = createPaneCheck(environment, {
    selfPid: 50,
    read: (_signal, includeConsole = false) => {
      if (!includeConsole) {
        parentReads += 1;
        return Promise.resolve({ pids: new Set([50, 40]), exitedParent: true });
      }
      consoleReads += 1;
      return Promise.resolve(consoleReads === 1
        ? { pids: new Set([50, 40]), exitedParent: true, rows, consoleCut: new Error("attach-console (6)") }
        : { pids: new Set([50, 40]), exitedParent: true, rows, consolePids: new Set([50, 20]) });
    },
  });
  assert.deepEqual(await retryable(PANE), { refusal: "pane-unchecked", cause: "parents-unread" });
  assert.equal(await retryable(PANE), undefined);
  assert.deepEqual([parentReads, consoleReads], [1, 2], "intact parent read stays cached while console evidence is read fresh");

  // Parser & native error handling, plus PID reuse on an intermediate parent setting exitedParent: true.
  const reusedParentRows = [
    { pid: 50, parent: 40, started: later },
    { pid: 40, parent: 35, started: latest }, // younger process reused parent PID 40
  ];
  assert.equal(parseWindowsParents({ rows: reusedParentRows }, 50, false).exitedParent, true, "intermediate PID reuse sets exitedParent");
  const cycleRows = [
    { pid: 50, parent: 40, started: later },
    { pid: 40, parent: 50, started: early },
  ];
  assert.equal(parseWindowsParents({ rows: cycleRows }, 50, false).exitedParent, true, "cycle in parent walk sets exitedParent");
  assert.deepEqual(parseWindowsParents({ rows, consolePids: 50, consoleError: "" }, 50, true).consolePids, new Set([50]), "bare scalar consolePids from PS 5.1 is accepted");
  for (const [label, answer] of [
    ["attach-console error", { rows, consolePids: [], consoleError: "attach-console (6)" }],
    ["get-console-process-list 0", { rows, consolePids: [], consoleError: "get-console-process-list (5)" }],
    ["overflow error", { rows, consolePids: [], consoleError: "console-process-list-overflow (70000)" }],
    ["non-array consolePids", { rows, consolePids: "bad", consoleError: "" }],
    ["invalid PID entry", { rows, consolePids: [50, 0], consoleError: "" }],
    ["empty consolePids", { rows, consolePids: [], consoleError: "" }],
  ] as const) {
    const parsed = parseWindowsParents(answer, 50, true);
    assert.ok(parsed.consoleCut instanceof Error, `consoleCut set for ${label}`);
  }
  assert.ok(parseWindowsParents({ rows: "not-array" }, 50, false).cut instanceof Error, "non-array rows sets cut");
  assert.ok(parseWindowsParents({ rows: [{ pid: "x", parent: 1, started: early }] }, 50, false).cut instanceof Error, "malformed row sets cut");
});

void test("CAI-8395: pane checks walk per-call targetPid, key cache by (pid, startTime) with eviction, serialize reads, and cancel per request", { timeout }, async context => {
  const { environment } = await herdr(context, pane({ shell_pid: 20 }));
  const calls: [number, boolean][] = [], startTimes = new Map([[101, "t1"], [102, "t1"], [103, "t1"]]);
  const check = createPaneCheck(environment, {
    maxCacheEntries: 2, readStartTime: pid => Promise.resolve(startTimes.get(pid)),
    read: (_signal, includeConsole = false, targetPid = process.pid) => { calls.push([targetPid, includeConsole]); return Promise.resolve({ pids: new Set([targetPid, 20]) }); },
  });
  assert.deepEqual([await check(PANE, { targetPid: 101 }), await check(PANE, { targetPid: 101 })], [undefined, undefined]);
  startTimes.set(101, "t2"); // PID reuse changes startTime, forcing a fresh read.
  for (const pid of [101, 102, 103, 101]) assert.equal(await check(PANE, { targetPid: pid }), undefined);
  assert.deepEqual(calls, [[101, false], [101, false], [102, false], [103, false], [101, false]]);
  let active = 0, maxActive = 0, markEntered!: () => void, releaseFirst!: () => void;
  const firstEntered = new Promise<void>(resolve => { markEntered = resolve; });
  const serial = createPaneCheck(environment, {
    serializeReads: true, readStartTime: () => Promise.resolve(undefined),
    read: async (_signal, _includeConsole, targetPid = process.pid) => {
      active += 1; maxActive = Math.max(maxActive, active);
      try { if (targetPid === 201) { markEntered(); await new Promise<void>(done => { releaseFirst = done; }); } return { pids: new Set([targetPid, 20]) }; }
      finally { active -= 1; }
    },
  });
  const cancelSecond = new AbortController(), first = serial(PANE, { targetPid: 201 });
  await firstEntered;
  const second = serial(PANE, { targetPid: 202, signal: cancelSecond.signal }), third = serial(PANE, { targetPid: 203 });
  cancelSecond.abort();
  assert.deepEqual(await second, { refusal: "pane-unchecked", cause: "cancelled" });
  releaseFirst();
  assert.deepEqual(await Promise.all([first, third]), [undefined, undefined]);
  assert.equal(maxActive, 1);
  assert.deepEqual(await createPaneCheck(environment, { limit: () => AbortSignal.timeout(timeout) })(PANE, { targetPid: process.pid }), { refusal: "not-in-pane" });
});
