import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { MOVE_PIPE_KEY_HEADER, MOVE_PIPE_PATH, movePlanDigest, preOpenImageItem, preOpenImagePipeKey,
  saveMoveView, saveMoveYes, writeHostMove } from "@cairn/contract/host-move";
import { resolveHostRecordPaths, type HostRecordEntry } from "@cairn/contract/host-record";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { openProgramRun, readProgramRun, removeRoleMoveDecision, resolveProgramRunPath, saveProgramRun, saveRoleMoveDecision } from "@cairn/contract/program-run";
import { createMoveReceiver, sendMoveItems } from "@cairn/host-service/move-transfer";
import { loadMovePipeEndpoint, MovePipeRefused, openMovePipe, type MovePipeEnd } from "@cairn/host-service/move-pipe-client";
import WebSocket from "ws";
import type { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { type MachineCredentialVerifier, StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { createMovePipe, MOVE_PIPE_CHECK_MILLISECONDS, MOVE_PIPE_WAIT_MILLISECONDS } from "../src/move-pipe.ts";
import { startUplink } from "./connector-uplink-harness.mts";
import { awaitUplinkOperation, waitForUplinkCondition, withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";

const KEY = "a".repeat(64), OTHER_KEY = "b".repeat(64);
const ENTRY: HostRecordEntry = { role: "gateways", number: 7, machine: "new", previousMachine: "old", at: "2027-01-15T18:30:00.000Z", by: "operator", how: "button", outcome: "open", receiverKey: KEY };
const secretOf = (machine: string) => `${machine}-machine-secret-value`;

/** A clock whose waits end only when the test says so. */
function steppedClock() {
  const waits = new Set<Readonly<{ milliseconds: number; finish: () => void }>>();
  const clock: RetryClock = { now: () => 0, wait: (milliseconds, signal) => new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const one = { milliseconds, finish: () => { waits.delete(one); resolve(); } };
    waits.add(one);
    signal.addEventListener("abort", one.finish, { once: true });
  }) };
  /** Lets the wait of this length pass, as soon as there is one. */
  const pass = async (milliseconds: number) => {
    const found = () => [...waits].find((one) => one.milliseconds === milliseconds);
    await waitForUplinkCondition(() => found() !== undefined, `a wait of ${String(milliseconds)} ms`);
    found()!.finish();
  };
  return { clock, pass };
}

/** The config and credential of a machine's connector, as its setup writes them. */
async function configured(root: string, machine: string, port: number): Promise<NodeJS.ProcessEnv> {
  const home = join(root, `home-${machine}`);
  const environment = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
  const config = buildInstallConfig({ role: "member", nodeId: machine, environment, uplinkUrl: `ws://127.0.0.1:${String(port)}/connector` });
  for (const [path, value] of [[resolveConfigFilePath(environment), config], [config.connector!.uplink.credentialPath, { nodeId: machine, secret: secretOf(machine) }]] as const) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  }
  return environment;
}

type Fixture = Readonly<{
  server: ConnectorUplinkServer; lines: string[]; environment: { HOME: string };
  /** The next look at the move finds no readable file, as happens while the program touches its journal. */
  failNextRead(): void;
  /** Admits no machine any more and tells no connection, as after a revocation that couldn't be confirmed. */
  seal(): void;
  diagnostics: string[];
  record(entries: readonly HostRecordEntry[] | "damaged"): Promise<void>;
  pass(milliseconds: number): Promise<void>;
  delayUpgrade(): Readonly<{ ready: Promise<void>; resume(): void }>;
  dial(machine: string, key?: string): Promise<MovePipeEnd>;
  /** Both sides, once the host has joined them. */
  both(): Promise<Readonly<{ sender: MovePipeEnd; receiver: MovePipeEnd }>>;
  logged(pattern: RegExp): Promise<void>;
}>;

async function withPipe(context: TestContext, work: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-pipe-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const { recordPath } = resolveHostRecordPaths(environment);
  await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
  await openProgramRun({ run: "role-move", id: "gateways-7", steps: ["open"] }, environment);
  const record: Fixture["record"] = (entries) => writeFile(recordPath, entries === "damaged" ? "{" : JSON.stringify({ version: 1, entries }), { mode: 0o600 });
  await record([ENTRY]);
  const lines: string[] = [];
  const { clock, pass } = steppedClock();
  const damagedHome = join(root, "damaged-home");
  const damagedJournal = resolveProgramRunPath("role-move", { HOME: damagedHome });
  await mkdir(dirname(damagedJournal), { recursive: true, mode: 0o700 });
  await writeFile(damagedJournal, "{", { mode: 0o600 });
  let failing = false;
  const seenByHost = { get HOME() { const home = failing ? damagedHome : root; failing = false; return home; } };
  const registry = new StaticMachineRegistry(["old", "new", "third"].map((nodeId) => ({ nodeId, secret: secretOf(nodeId) })));
  const movePipe = createMovePipe(seenByHost, (line) => lines.push(line), clock);
  let pendingUpgrade: Readonly<{ ready(): void; resumed: Promise<void> }> | undefined;
  const delayUpgrade = () => {
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    pendingUpgrade = { ready: () => ready.resolve(), resumed: resume.promise };
    return { ready: ready.promise, resume: () => resume.resolve() };
  };
  let sealed = false;
  const verifier: MachineCredentialVerifier = { availability: () => sealed ? "unavailable" : registry.availability(), resolve: (secret) => registry.resolve(secret), resolveHash: (hash) => registry.resolveHash(hash) };
  const diagnostics: string[] = [];
  const seenLines = () => (lines.length === 0 ? "(none)" : lines.join("\n"));
  let waitingForLog: RegExp | undefined;
  try {
    await withBoundedUplinkFixture(
      async (register) => await startUplink(register, { bindHost: "127.0.0.1", port: 0, helloTimeoutMs: 2_000, verifier, onDiagnostic: (message) => { diagnostics.push(message); },
        movePipe: async (nodeId, key) => {
          const heldUpgrade = pendingUpgrade;
          pendingUpgrade = undefined;
          const join = await movePipe(nodeId, key);
          if (heldUpgrade !== undefined) {
            heldUpgrade.ready();
            await heldUpgrade.resumed;
          }
          return join;
        } }),
      async (server) => {
        const hungUp = new AbortController();
        const dial = async (machine: string, key = KEY) => openMovePipe(await loadMovePipeEndpoint(await configured(root, machine, server.address().port), key, hungUp.signal), hungUp.signal);
        const logged = async (pattern: RegExp) => {
          waitingForLog = pattern;
          try {
            await waitForUplinkCondition(() => lines.some((line) => pattern.test(line)), String(pattern));
          } catch (error) {
            throw new Error(`Expected log ${String(pattern)} did not arrive. Lines seen:\n${seenLines()}`, { cause: error });
          } finally {
            waitingForLog = undefined;
          }
        };
        const both = async () => {
          const sender = await dial("old"), receiver = await dial("new");
          await logged(/are connected/u);
          return { sender, receiver };
        };
        try { await work({ server, lines, environment, failNextRead: () => { failing = true; }, seal: () => { sealed = true; }, diagnostics, record, pass, dial, both, logged, delayUpgrade }); } finally { hungUp.abort(); }
      },
    );
  } catch (error) {
    // Attach arrived log lines when a wait or outer fixture deadline rejects before `logged` throws its own error.
    if (error instanceof Error && !(error instanceof assert.AssertionError) && !error.message.includes("Lines seen:")) {
      const detail = waitingForLog === undefined
        ? `${error.message}. Lines seen:\n${seenLines()}`
        : `Expected log ${String(waitingForLog)} did not arrive (${error.message}). Lines seen:\n${seenLines()}`;
      throw new Error(detail, { cause: error });
    }
    throw error;
  }
}

/** Everything until the pipe ends, and how it ended. */
const drain = (end: MovePipeEnd) => awaitUplinkOperation((async () => {
  const pieces: Buffer[] = [];
  try { for await (const piece of end.received) pieces.push(piece); } catch (error) { return { bytes: Buffer.concat(pieces), error: (error as Error).message }; }
  return { bytes: Buffer.concat(pieces), error: "none" };
})(), "the pipe's end");

const take = (end: MovePipeEnd, length: number) => awaitUplinkOperation(takeBytes(end, length), `${String(length)} bytes`);
async function takeBytes(end: MovePipeEnd, length: number): Promise<Buffer> {
  const pieces: Buffer[] = [];
  const source = end.received[Symbol.asyncIterator]();
  for (let size = 0; size < length;) {
    const next = await source.next();
    assert.ok(next.done !== true);
    pieces.push(next.value);
    size += next.value.length;
  }
  return Buffer.concat(pieces);
}

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

void test("the two machines of the open move send each other bytes through the host, which keeps none of them", async (context) => {
  await withPipe(context, async ({ both, environment, lines }) => {
    const folder = dirname(resolveHostRecordPaths(environment).recordPath);
    const before = await readdir(folder, { recursive: true });
    const { sender, receiver } = await both();
    const content = Buffer.concat([Buffer.from("made-up-content-marker"), randomBytes(3 * 1024 * 1024)]);
    const arrived = take(receiver, content.length);
    await sender.send(content);
    assert.equal(digest(await arrived), digest(content));
    const answer = take(sender, 7);
    await receiver.send(Buffer.from("written"));
    assert.equal((await answer).toString(), "written");
    assert.deepEqual(await readdir(folder, { recursive: true }), before);
    assert.ok(!lines.join("\n").includes("made-up-content-marker") && !lines.join("\n").includes(KEY), lines.join("\n"));
  });
});

void test("only the approved image attempt can use the pipe before open", async (context) => {
  await withPipe(context, async ({ dial, environment, record, pass, logged, delayUpgrade }) => {
    await record([{ ...ENTRY, number: 6, outcome: "went-back" }]);
    const reading = await readProgramRun("role-move", environment);
    assert.equal(reading.kind, "run");
    const at = reading.run.startedAt;
    const plan = {
      role: "gateways", from: { nodeId: "old", name: "old" }, to: { nodeId: "new", name: "new" }, moves: ["codex-lb"],
      away: { minutes: 1, measuredAt: at }, copyCheckedAt: at, modelCalls: "stop", agents: [], leftovers: [], notReported: [],
      wayBack: "Keep the old gateway.", waitsForWindowsSignIn: false, madeAt: at, customCodexImage: `sha256:${OTHER_KEY}`,
    } satisfies Parameters<typeof movePlanDigest>[0];
    const receiver = await createMoveReceiver();
    const attempt = { role: "gateways", number: 7, outcome: "pre-open", receiverKey: receiver.fingerprint,
      planDigest: movePlanDigest(plan), imageId: plan.customCodexImage } as const;
    const view = { plan, runId: reading.run.id, at, imageReceiverKey: receiver.fingerprint } as const;
    const key = preOpenImagePipeKey(attempt);
    await writeHostMove({ plan: view.plan, seenAt: at }, environment);
    await saveMoveYes({ digest: attempt.planDigest, at, by: "operator", how: "button" }, environment);
    await saveMoveView(view, environment);
    await assert.rejects(dial("new", key), MovePipeRefused);
    await saveMoveView({ ...view, accepted: true, runId: "gateways-6" }, environment);
    await assert.rejects(dial("new", key), MovePipeRefused);
    await saveMoveView({ ...view, accepted: true }, environment);
    await assert.rejects(dial("third", key), MovePipeRefused);
    await assert.rejects(dial("new", receiver.fingerprint), MovePipeRefused);
    await assert.rejects(dial("old", preOpenImagePipeKey({ ...attempt, planDigest: KEY })), MovePipeRefused);
    await assert.rejects(dial("new", preOpenImagePipeKey({ ...attempt, receiverKey: KEY })), MovePipeRefused);
    await writeHostMove({ plan: { ...view.plan, customCodexImage: `sha256:${KEY}` }, seenAt: at }, environment);
    await assert.rejects(dial("old", key), MovePipeRefused);
    await writeHostMove({ plan: view.plan, seenAt: at }, environment);

    const options = (machine: string) => ({ record: attempt, maxStagingBytes: 1024, signal: context.signal, dial: (pipeKey: string) => dial(machine, pipeKey) });
    const payload = Buffer.from("synthetic codex image");
    await assert.rejects(sendMoveItems(options("old"), [{ name: "gateway-pack", chunks: Readable.from([payload]) }]), /Only the approved image/u);
    const name = preOpenImageItem(attempt);
    await assert.rejects(receiver.receive({ ...options("new"), maxStagingBytes: undefined }, [name],
      dirname(resolveHostRecordPaths(environment).recordPath), () => assert.fail("Unbounded image was staged.")), /needs a staging space limit/u);
    const receiving = receiver.receive(options("new"), [name], dirname(resolveHostRecordPaths(environment).recordPath),
      ([item]) => buffer(item!.open()));
    const sending = sendMoveItems(options("old"), [{ name, chunks: Readable.from([payload]) }]);
    const [received] = await awaitUplinkOperation(Promise.all([receiving, sending]), "sealed image delivery");
    assert.deepEqual(received, payload);

    const journalPath = resolveProgramRunPath("role-move", environment);
    await utimes(journalPath, 1, 1);
    await assert.rejects(dial("new", key), MovePipeRefused);
    await logged(/move program is silent/u);
    await saveProgramRun(reading.run, environment);

    const pair = async () => {
      const sender = await dial("old", key), receiver = await dial("new", key);
      await sender.send(payload);
      assert.deepEqual(await take(receiver, payload.length), payload);
      return { sender, receiver };
    };
    const stopped = await pair();
    await saveRoleMoveDecision(reading.run, "go-back", environment);
    await assert.rejects(dial("new", key), MovePipeRefused);
    await pass(MOVE_PIPE_CHECK_MILLISECONDS);
    await logged(/closed for old: stop was requested/u);
    assert.equal((await drain(stopped.sender)).error, "The pipe was cut.");
    await removeRoleMoveDecision(environment);

    const replaced = await pair();
    await saveProgramRun({ ...reading.run, startedAt: new Date(Date.parse(at) - 1_000).toISOString() }, environment);
    await pass(MOVE_PIPE_CHECK_MILLISECONDS);
    await logged(/closed for old: its move changed/u);
    assert.equal((await drain(replaced.receiver)).error, "The pipe was cut.");

    const delayed = delayUpgrade();
    const oldDial = dial("old", key);
    const oldResult = oldDial.then(end => drain(end));
    void oldResult.catch((error: unknown) => context.diagnostic(String(error)));
    try {
      await awaitUplinkOperation(delayed.ready, "pre-open admission");
      await record([{ ...ENTRY, receiverKey: receiver.fingerprint }]);
      const opened = await dial("old", receiver.fingerprint);
      const destination = await dial("new", receiver.fingerprint);
      await opened.send(payload);
      assert.deepEqual(await take(destination, payload.length), payload);
      const openEnded = opened.received[Symbol.asyncIterator]().next().then(
        () => assert.fail("The active sender received no reply before the delayed upgrade was closed."),
        (error: unknown) => { throw new Error("The delayed upgrade cut the active pipe.", { cause: error }); },
      );
      delayed.resume();
      assert.equal((await Promise.race([oldResult, openEnded])).error, "The pipe was cut.");
      await opened.send(payload);
      assert.deepEqual(await take(destination, payload.length), payload);
      await assert.rejects(dial("new", key), MovePipeRefused);
    } finally { delayed.resume(); }
  });
});

void test("the pipe refuses everyone but the two machines of the open move with its key, and the log says why", async (context) => {
  const cases: readonly (readonly [string, (fixture: Fixture) => Promise<unknown>, string, string, RegExp])[] = [
    ["a third machine", () => Promise.resolve(), "third", KEY, /refused third: it takes no part/u],
    ["another key", () => Promise.resolve(), "new", OTHER_KEY, /refused new: its key isn't/u],
    ["no key recorded yet", ({ record }) => { const { receiverKey, ...rest } = ENTRY; void receiverKey; return record([rest]); }, "new", KEY, /refused new: its key isn't/u],
    ["a started move", ({ record }) => record([{ ...ENTRY, outcome: "started" }]), "old", KEY, /refused old: gateways-7 is started/u],
    ["a move that went back", ({ record }) => record([{ ...ENTRY, outcome: "went-back" }]), "old", KEY, /refused old: the record has no open entry/u],
    ["an ended journal", async ({ environment }) => {
      const reading = await readProgramRun("role-move", environment);
      assert.ok(reading.kind === "run");
      await saveProgramRun({ ...reading.run, end: "completed" }, environment);
    }, "new", KEY, /refused new: no move is open/u],
  ];
  for (const [name, prepare, machine, key, reason] of cases) {
    await withPipe(context, async (fixture) => {
      await prepare(fixture);
      await assert.rejects(fixture.dial(machine, key), MovePipeRefused, name);
      assert.match(fixture.lines.join("\n"), reason, name);
    });
  }
});

void test("a machine without a credential is refused, and a record that can't be read is a fault and not a closed move", async (context) => {
  await withPipe(context, async ({ dial, record, environment, diagnostics }) => {
    await assert.rejects(dial("unknown"), MovePipeRefused);
    assert.deepEqual(diagnostics, ["move pipe: refused a machine: its credential is unknown"]);
    await record("damaged");
    await assert.rejects(dial("new"), /HTTP 503/u);
    await record([ENTRY]);
    await writeFile(resolveProgramRunPath("role-move", environment), "{");
    await assert.rejects(dial("new"), /HTTP 503/u);
  });
});

void test("a running pipe ends for both at the next check once the entry no longer allows it, and the log tells closed from unreadable", async (context) => {
  const cases: readonly (readonly [HostRecordEntry | "damaged", RegExp])[] = [
    [{ ...ENTRY, outcome: "started" }, /closed for old: gateways-7 is started/u],
    [{ ...ENTRY, receiverKey: OTHER_KEY }, /closed for old: its key isn't/u],
    [{ ...ENTRY, machine: "third" }, /closed for new: it takes no part/u],
    ["damaged", /couldn't read the move/u],
  ];
  for (const [change, reason] of cases) {
    await withPipe(context, async ({ both, record, pass, logged }) => {
      const { sender, receiver } = await both();
      await sender.send(Buffer.from("first part"));
      assert.equal((await take(receiver, 10)).toString(), "first part");
      await record(change === "damaged" ? change : [change]);
      await pass(MOVE_PIPE_CHECK_MILLISECONDS);
      assert.equal((await drain(sender)).error, "The pipe was cut.");
      await logged(reason);
    });
  }
});

void test("a sender that is gone reaches the receiver as a cut, whether it broke off or closed", async (context) => {
  await withPipe(context, async ({ both, logged }) => {
    const { sender, receiver } = await both();
    await sender.send(Buffer.from("half"));
    // Wait until the bytes pass through the host: close terminates immediately, and Windows can drop unread bytes.
    assert.equal((await take(receiver, 4)).toString(), "half");
    const got = drain(receiver);
    sender.close();
    assert.equal((await got).error, "The pipe was cut.");
    await logged(/the connection of old ended; .*old sent 4 bytes/u);
  });
});

void test("a receiver that dials again never gets bytes of the old pair: the sender's pipe ends too", async (context) => {
  await withPipe(context, async ({ both, dial, logged, lines }) => {
    const { sender, receiver } = await both();
    await sender.send(Buffer.from("old bytes"));
    await take(receiver, 9);
    const again = await dial("new");
    await logged(/new dialed again/u);
    assert.equal((await drain(sender)).error, "The pipe was cut.");
    const newSender = await dial("old");
    await waitForUplinkCondition(() => lines.filter((line) => line.includes("are connected")).length === 2, "the second pair");
    const arrived = take(again, 9);
    await newSender.send(Buffer.from("new bytes"));
    assert.equal((await arrived).toString(), "new bytes");
  });
});

void test("a side that waits is not read, and is dropped when the other one doesn't come", async (context) => {
  await withPipe(context, async ({ dial, pass, logged }) => {
    const alone = await dial("old");
    await alone.send(randomBytes(1_000));
    // A whole refused dial later, bytes that the host wanted would have been read.
    await assert.rejects(dial("third"), MovePipeRefused);
    await pass(MOVE_PIPE_WAIT_MILLISECONDS);
    assert.equal((await drain(alone)).error, "The pipe was cut.");
    await logged(/old stopped waiting: the other machine didn't come; 0 bytes read/u);
  });
});

void test("a revoked machine loses the pipe at once, and with it the other one", async (context) => {
  await withPipe(context, async ({ both, server, lines }) => {
    const { sender, receiver } = await both();
    server.closeRevokedLegs(new Map([["old", 0]]));
    assert.match(lines.join("\n"), /the connection of new ended/u);
    assert.deepEqual((await Promise.all([drain(sender), drain(receiver)])).map(({ error }) => error), ["The pipe was cut.", "The pipe was cut."]);
  });
});

/** A machine that the test holds by its socket: one that stops reading, or gives no sign of life. */
async function rawDial(context: TestContext, server: ConnectorUplinkServer, machine: string, options: WebSocket.ClientOptions = {}): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${String(server.address().port)}${MOVE_PIPE_PATH}`, [...machineSubprotocols(secretOf(machine))], { headers: { [MOVE_PIPE_KEY_HEADER]: KEY }, ...options });
  context.after(() => { socket.terminate(); });
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  return socket;
}

const MEGABYTE = 1024 * 1024;
/** Sends far more than all buffers on the way hold; `standsStill` resolves once no more of it leaves. */
function sendMuch(sender: MovePipeEnd) {
  const block = randomBytes(MEGABYTE), blocks = 64, whole = createHash("sha256");
  for (let index = 0; index < blocks; index += 1) whole.update(block);
  let sent = 0;
  const done = (async () => { for (; sent < blocks; sent += 1) await sender.send(block); })();
  done.catch(() => undefined);
  const standsStill = async () => {
    await waitForUplinkCondition(async () => {
      const seen = sent;
      for (let turn = 0; turn < 500; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      return seen === sent;
    }, "the sender to stand still");
    assert.ok(sent < blocks / 2, `the sender got ${String(sent)} MB away`);
  };
  return { done, standsStill, bytes: blocks * MEGABYTE, digest: whole.digest("hex") };
}

void test("nothing is read from a side that waits or whose peer stopped reading, and everything arrives once the peer reads", async (context) => {
  await withPipe(context, async ({ server, dial, logged, pass }) => {
    const much = sendMuch(await dial("old"));
    await much.standsStill();
    const receiver = await rawDial(context, server, "new");
    receiver.pause();
    await logged(/are connected/u);
    await much.standsStill();
    // A side that is only held up by the other one is not silent.
    for (let check = 0; check < 13; check += 1) await pass(MOVE_PIPE_CHECK_MILLISECONDS);
    const hash = createHash("sha256");
    let got = 0;
    receiver.on("message", (data: Buffer) => { hash.update(data); got += data.length; });
    receiver.resume();
    await much.done;
    await waitForUplinkCondition(() => got === much.bytes, "all bytes");
    assert.equal(hash.digest("hex"), much.digest);
  });
});

void test("a side that answers no ping ends the pipe for both", async (context) => {
  await withPipe(context, async ({ server, dial, logged, pass }) => {
    const sender = await dial("old");
    await rawDial(context, server, "new", { autoPong: false });
    await logged(/are connected/u);
    for (let check = 0; check < 6; check += 1) await pass(MOVE_PIPE_CHECK_MILLISECONDS);
    assert.equal((await drain(sender)).error, "The pipe was cut.");
    await logged(/new gives no sign of life/u);
  });
});

void test("a side that waits is dropped at the next check once the move no longer allows it", async (context) => {
  await withPipe(context, async ({ dial, record, pass, logged }) => {
    const alone = await dial("old");
    await record([{ ...ENTRY, outcome: "went-back" }]);
    await pass(MOVE_PIPE_CHECK_MILLISECONDS);
    await logged(/old stopped waiting: closed for old: /u);
    assert.equal((await drain(alone)).error, "The pipe was cut.");
  });
});

void test("one failed look at the move neither refuses a machine nor ends a running pipe", async (context) => {
  await withPipe(context, async ({ dial, failNextRead, pass, logged, lines }) => {
    failNextRead();
    const sender = await dial("old"), receiver = await dial("new");
    await logged(/are connected/u);
    failNextRead();
    await pass(MOVE_PIPE_CHECK_MILLISECONDS);
    await pass(MOVE_PIPE_CHECK_MILLISECONDS);
    const arrived = take(receiver, 5);
    await sender.send(Buffer.from("still"));
    assert.equal((await arrived).toString(), "still");
    assert.equal(lines.length, 1);
  });
});

void test("a receiver that stops reading has five minutes while bytes wait for it, and then the pipe ends", async (context) => {
  await withPipe(context, async ({ server, dial, logged, pass }) => {
    const receiver = await rawDial(context, server, "new");
    const pinged = new Promise<void>((resolve) => { receiver.once("ping", () => { resolve(); }); });
    const sender = await dial("old");
    await awaitUplinkOperation(pinged, "the first ping");
    // It arrives behind the answer to the first ping, so the host has seen that answer.
    const word = take(sender, 1);
    receiver.send(Buffer.from("x"));
    await word;
    receiver.pause();
    await sender.send(randomBytes(400_000));
    for (let check = 0; check < 66; check += 1) await pass(MOVE_PIPE_CHECK_MILLISECONDS);
    await logged(/new gives no sign of life/u);
    assert.equal((await drain(sender)).error, "The pipe was cut.");
  });
});

void test("a receiver that leaves the loop once it has everything can still answer", async (context) => {
  await withPipe(context, async ({ both }) => {
    const { sender, receiver } = await both();
    await sender.send(Buffer.from("all"));
    for await (const bytes of receiver.received) { assert.equal(bytes.toString(), "all"); break; }
    const answer = take(sender, 7);
    await receiver.send(Buffer.from("written"));
    assert.equal((await answer).toString(), "written");
  });
});

void test("no machine dials while Node prints its network traffic", async (context) => {
  const before = process.env.NODE_DEBUG;
  context.after(() => { if (before === undefined) delete process.env.NODE_DEBUG; else process.env.NODE_DEBUG = before; });
  await withPipe(context, async ({ dial, lines }) => {
    process.env.NODE_DEBUG = "http";
    await assert.rejects(dial("third"), /^Error: Disable NODE_DEBUG for the pipe\.$/u);
    assert.deepEqual(lines, []);
  });
});

void test("a machine that the host no longer admits loses the pipe at the next check, though no revocation closed it", async (context) => {
  for (const alone of [false, true]) {
    await withPipe(context, async ({ both, dial, seal, pass, logged }) => {
      const ends = alone ? [await dial("old")] : Object.values(await both());
      seal();
      await pass(MOVE_PIPE_CHECK_MILLISECONDS);
      for (const end of ends) assert.equal((await drain(end)).error, "The pipe was cut.");
      await logged(/closed for old: its credential is no longer accepted/u);
    });
  }
});

void test("the address of the pipe names no key, because the tunnel writes addresses into its log", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-pipe-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const { url, headers } = await loadMovePipeEndpoint(await configured(root, "new", 1), KEY, new AbortController().signal);
  assert.equal(url, `ws://127.0.0.1:1${MOVE_PIPE_PATH}`);
  assert.deepEqual(headers, { "x-cairn-move-key": KEY });
});
