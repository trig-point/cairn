import assert from "node:assert/strict";
import { once } from "node:events";
import fs, { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { CONNECT_RETRY_BUDGET_MILLISECONDS, type RetryClock } from "@cairn/contract/connect-retry";
import { MOVE_PIPE_MESSAGE_BYTES, MOVE_SEAL_CHUNK_BYTES, MOVE_SEAL_FRAME_BYTES, preOpenImageItem } from "@cairn/contract/host-move";
import { WebSocketServer, type WebSocket } from "ws";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { MovePipeCut, MovePipeRefused, movePipeConnectError, openMovePipe, type DialMovePipe, type MovePipeEnd } from "../src/move-pipe-client.ts";
import { makeMoveReceiver, moveSealInfo, openMoveSender } from "../src/move-seal.ts";
import { createMoveReceiver, sendMoveItems, type MoveItemProgress, type MoveTransferOptions } from "../src/move-transfer.ts";
import { tryTakeRunLock } from "../src/run-lock.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const ceiling = { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS };
const FIRST = Buffer.alloc(MOVE_SEAL_CHUNK_BYTES, 7);
const SECRET = Buffer.from("synthetic-sign-in-kept-private");
const ITEM = "gateway-pack";
const damaged = /damaged or out of order/;
type Part = "sender" | "receiver";
type Packet = Readonly<{ side: Part; connection: number; index: number; bytes: Buffer }>;
type Route = (packet: Packet, cut: () => void) => Buffer | MovePipeCut | undefined;

function transport(route: Route = ({ bytes }) => bytes) {
  const connections: Array<Record<Part, MovePipeEnd> & { finishSending(): void }> = [];
  const attempts = { sender: 0, receiver: 0 };
  const dial = (side: Part): DialMovePipe => (_fingerprint, signal) => {
    signal.throwIfAborted();
    const connection = attempts[side]++;
    if (connection > 1) return Promise.reject(new MovePipeCut());
    const pair = connections[connection] ??= createPair(connection);
    return Promise.resolve(pair[side]);
  };
  function createPair(connection: number) {
    const sender = new PassThrough(), receiver = new PassThrough();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      sender.end();
      receiver.end();
    };
    const endpoint = (side: Part, source: PassThrough, target: PassThrough): MovePipeEnd => {
      let index = 0;
      return {
        close,
        received: source,
        send: bytes => {
          if (closed) return Promise.reject(new MovePipeCut());
          const forwarded = route({ side, connection, index: index++, bytes }, close);
          if (forwarded instanceof MovePipeCut) return Promise.reject(forwarded);
          if (forwarded !== undefined) target.write(forwarded);
          return Promise.resolve();
        },
      };
    };
    return { sender: endpoint("sender", sender, receiver), receiver: endpoint("receiver", receiver, sender),
      finishSending: () => { receiver.end(); } };
  }
  return { dial, finishSending: () => connections[0]!.finishSending(),
    close: () => { for (const pair of connections) pair.sender.close(); } };
}

async function fixture(context: TestContext, route?: Route, elapsed: () => number = () => 0,
  receiptWait?: RetryClock["wait"]) {
  const root = await mkdtemp(join(tmpdir(), "cairn-sealed-move-"));
  const receiver = await createMoveReceiver();
  const network = transport(route);
  context.after(async () => { network.close(); await rm(root, { recursive: true, force: true }); });
  const record = { role: "gateways", number: 7, outcome: "open", receiverKey: receiver.fingerprint } as const;
  const options = (side: Part): MoveTransferOptions => {
    let now = 0;
    return { record, dial: network.dial(side), signal: context.signal,
      clock: { now: () => elapsed() + now, wait: (milliseconds, signal) => {
        if (milliseconds === CONNECT_RETRY_BUDGET_MILLISECONDS) {
          return receiptWait?.(milliseconds, signal) ?? once(signal, "abort").then(() => undefined);
        }
        now += CONNECT_RETRY_BUDGET_MILLISECONDS;
        return Promise.resolve();
      } } };
  };
  const reports: MoveItemProgress[] = [];
  let handoffs = 0;
  const receive = (changes: Partial<MoveTransferOptions> = {}, progress: (item: MoveItemProgress) => void = item => { reports.push(item); }) =>
    receiver.receive({ ...options("receiver"), ...changes }, [ITEM], root, ([item]) => {
    handoffs++;
    return buffer(item!.open());
  }, progress);
  const send = (items = [FIRST, SECRET], changes: Partial<MoveTransferOptions> = {}) => sendMoveItems({ ...options("sender"), ...changes }, [{
    name: ITEM,
    chunks: Readable.from(items),
  }]);
  return { root, record, receive, send, reports, network, options, handoffs: () => handoffs, open: () => network.dial("sender")(receiver.fingerprint, context.signal) };
}

async function reordered(context: TestContext, order: readonly number[]) {
  const move = await fixture(context);
  const received = move.receive();
  const rejected = assert.rejects(received, damaged);
  const pipe = await move.open();
  try {
    const incoming = pipe.received[Symbol.asyncIterator]();
    const key = (await incoming.next()).value as Buffer;
    const sender = await openMoveSender(key, moveSealInfo(move.record, [ITEM]).info);
    const first = await sender.seal({ bytes: FIRST, end: false }, ITEM, 0);
    const second = await sender.seal({ bytes: SECRET, end: false }, ITEM, 1);
    const end = await sender.seal({ bytes: Buffer.alloc(0), end: true }, ITEM, 2);
    await pipe.send(sender.enc);
    for (const index of order) await pipe.send([first, second, end][index]!);
    move.network.finishSending();
    (await move.open()).close();
    await rejected;
    assert.equal(move.handoffs(), 0);
  } finally { pipe.close(); }
}

void test("swapped sealed chunks are rejected", ceiling, context => reordered(context, [1, 0, 2]));
void test("a repeated sealed chunk is rejected", ceiling, context => reordered(context, [0, 0, 2]));
void test("a missing sealed chunk is rejected", ceiling, context => reordered(context, [0, 2]));

void test("chunks for a different move or item fail authentication", ceiling, async context => {
  for (const changed of [{ number: 8, name: ITEM }, { number: 7, name: "host-key" }]) {
    const move = await fixture(context);
    const rejected = assert.rejects(move.receive(), damaged);
    const pipe = await move.open();
    const publicKey = (await pipe.received[Symbol.asyncIterator]().next()).value as Buffer;
    const { info } = moveSealInfo({ ...move.record, number: changed.number }, [ITEM]);
    const sender = await openMoveSender(publicKey, info);
    await pipe.send(sender.enc);
    await pipe.send(await sender.seal({ bytes: SECRET, end: false }, changed.name, 0));
    move.network.finishSending();
    (await move.open()).close();
    await rejected;
    assert.equal(move.handoffs(), 0);
  }
});

void test("a cut inside a sealed chunk never hands off an incomplete item", ceiling, async context => {
  const move = await fixture(context);
  const received = move.receive();
  const pipe = await move.open();
  const incoming = pipe.received[Symbol.asyncIterator]();
  const key = (await incoming.next()).value as Buffer;
  const sender = await openMoveSender(key, moveSealInfo(move.record, [ITEM]).info);
  await pipe.send(sender.enc);
  const saved = await incoming.next();
  assert.ok(!saved.done);
  await pipe.send(await sender.seal({ bytes: FIRST, end: false }, ITEM, 0));
  assert.ok(!(await incoming.next()).done);
  const frame = await sender.seal({ bytes: SECRET, end: false }, ITEM, 1);
  await pipe.send(frame.subarray(0, frame.length - 1));
  pipe.close();
  const again = await move.open();
  again.close();
  await assert.rejects(received, /move pipe was cut/);
  assert.equal(move.handoffs(), 0);
  assert.deepEqual((await readdir(move.root, { withFileTypes: true })).filter(entry => entry.isDirectory()), []);
});

void test("the sender refuses a public key outside the open record", ceiling, async context => {
  const different = await makeMoveReceiver();
  let sent = 0;
  const move = await fixture(context, packet => {
    if (packet.side === "sender") sent++;
    return packet.side === "receiver" && packet.index === 0 ? different.publicKey : packet.bytes;
  });
  const received = move.receive();
  await assert.rejects(move.send(), /receiver fingerprint does not match/);
  move.network.close();
  const again = await move.open();
  again.close();
  await assert.rejects(received, /move pipe was cut/);
  assert.equal(sent, 0);
  assert.equal(move.handoffs(), 0);
});

void test("a mid-chunk break resends the exact sealed bytes and completes the item", ceiling, async context => {
  const sent: Buffer[] = [];
  const move = await fixture(context, ({ side, connection, index, bytes }, cut) => {
    if (side === "sender" && bytes.length === MOVE_SEAL_FRAME_BYTES) {
      sent.push(bytes);
      if (connection === 0 && index === 2) {
        cut();
        return undefined;
      }
    }
    return bytes;
  });
  const [received] = await Promise.all([move.receive(), move.send()]);
  assert.equal(sent.length, 4);
  assert.ok(sent[1]!.equals(sent[2]!));
  assert.ok(received.equals(Buffer.concat([FIRST, SECRET])));
  assert.equal(move.handoffs(), 1);
});

void test("a slow first pairing still allows replay after the first chunk is cut", ceiling, async context => {
  let elapsed = 0;
  const sent: Buffer[] = [];
  const move = await fixture(context, ({ side, connection, index, bytes }, cut) => {
    if (side === "sender" && bytes.length === MOVE_SEAL_FRAME_BYTES) {
      sent.push(bytes);
      if (connection === 0 && index === 1) {
        elapsed = CONNECT_RETRY_BUDGET_MILLISECONDS + 1;
        cut();
        return undefined;
      }
    }
    return bytes;
  }, () => elapsed);
  const [received] = await Promise.all([move.receive(), move.send()]);
  assert.ok(sent[0]!.equals(sent[1]!));
  assert.ok(received.equals(Buffer.concat([FIRST, SECRET])));
});

void test("resume skips a committed chunk when its acknowledgement was lost", ceiling, async context => {
  const frames: Buffer[] = [];
  const move = await fixture(context, ({ side, connection, index, bytes }, cut) => {
    if (side === "sender" && bytes.length === MOVE_SEAL_FRAME_BYTES) frames.push(bytes);
    if (side === "receiver" && connection === 0 && index === 2) {
      cut();
      return undefined;
    }
    return bytes;
  });
  const [received] = await Promise.all([move.receive(), move.send()]);
  assert.equal(frames.length, 3);
  assert.ok(received.equals(Buffer.concat([FIRST, SECRET])));
});

void test("a cut after the final end followed by refusal never hands off", ceiling, async context => {
  const move = await fixture(context, ({ side, connection, index, bytes }, cut) => {
    if (side === "sender" && connection === 0 && index === 4) {
      cut();
      return undefined;
    }
    return bytes;
  }, () => 0, (_milliseconds, signal) => once(signal, "abort").then(() => undefined));
  const refuseReconnect = (side: Part): DialMovePipe => {
    let dials = 0;
    return (fingerprint, signal) => {
      if (dials++ > 0) return Promise.reject(new MovePipeRefused("The host refused the pipe."));
      return move.network.dial(side)(fingerprint, signal);
    };
  };
  await Promise.all([
    assert.rejects(move.receive({ dial: refuseReconnect("receiver") }), MovePipeRefused),
    assert.rejects(move.send(undefined, { dial: refuseReconnect("sender") }), MovePipeRefused),
  ]);
  assert.equal(move.handoffs(), 0);
});

void test("a dropped final receipt is resent and the sender waits for authenticated acceptance", ceiling, async context => {
  for (const drop of ["receipt", "acceptance"]) {
    let reconnected = false;
    let replyOnReconnect = false;
    const move = await fixture(context, ({ side, connection, index, bytes }, cut) => {
      if (connection === 0 && ((drop === "receipt" && side === "sender" && index === 4) ||
          (drop === "acceptance" && side === "receiver" && index === 5))) {
        cut();
        return undefined;
      }
      if (connection === 1 && side === "sender" && index === 1) reconnected = true;
      if (connection === 1 && side === "receiver" && index === 2) replyOnReconnect = true;
      return bytes;
    }, () => 0, (_milliseconds, signal) => once(signal, "abort").then(() => undefined));
    const stop = new AbortController();
    const receiving = move.receive({ signal: AbortSignal.any([context.signal, stop.signal]) });
    const received = receiving.then(result => ({ result }), (error: unknown) => ({ error }));
    try {
      await move.send();
      assert.ok(reconnected && replyOnReconnect, "Sender must retry and receive authenticated acceptance.");
      const outcome = await received;
      if ("error" in outcome) throw outcome.error;
      assert.ok(outcome.result.equals(Buffer.concat([FIRST, SECRET])));
      assert.equal(move.handoffs(), 1);
    } finally { stop.abort(); move.network.close(); await received; }
  }
});

void test("a forged final acceptance never counts as success", ceiling, async context => {
  const move = await fixture(context, ({ side, connection, index, bytes }) => {
    if (side !== "receiver" || connection !== 0 || index !== 5) return bytes;
    const changed = Buffer.from(bytes);
    changed[0] = changed[0]! ^ 1;
    return changed;
  }, () => 0, (_milliseconds, signal) => once(signal, "abort").then(() => undefined));
  let dials = 0;
  const received = move.receive({ dial: (fingerprint, signal) => {
    if (dials++ > 0) return Promise.reject(new MovePipeRefused("The host refused the pipe."));
    return move.network.dial("receiver")(fingerprint, signal);
  } });
  const outcome = received.then(() => undefined, (error: unknown) => error);
  await assert.rejects(move.send(), damaged);
  assert.ok(await outcome instanceof MovePipeRefused);
  assert.equal(move.handoffs(), 0);
});

void test("a missing final acceptance fails when the receipt deadline expires", ceiling, async context => {
  const { promise: expired, resolve: expire } = Promise.withResolvers<void>();
  const move = await fixture(context, ({ side, connection, index, bytes }, cut) => {
    if (side === "sender" && connection === 0 && index === 4) {
      expire();
      cut();
      return undefined;
    }
    return bytes;
  }, () => 0, () => expired);
  await Promise.all([
    assert.rejects(move.receive(), MovePipeCut),
    assert.rejects(move.send(), /did not confirm the final receipt/u),
  ]);
  assert.equal(move.handoffs(), 0);
});

void test("a lost confirmation preserves a receipt the receiver already authenticated", ceiling, async context => {
  let dropped = false;
  const { promise: expired, resolve: expire } = Promise.withResolvers<void>();
  const move = await fixture(context, ({ side, connection, index, bytes }, cut) => {
    if (side === "sender" && connection === 0 && index === 5) {
      dropped = true;
      cut();
      return undefined;
    }
    return bytes;
  }, () => 0, () => expired);
  let dials = 0;
  const [saved] = await Promise.all([move.receive({ dial: (fingerprint, signal) => {
    if (dials++ === 0) return move.network.dial("receiver")(fingerprint, signal);
    expire();
    return Promise.reject(new MovePipeCut());
  } }), move.send()]);
  assert.ok(dropped && saved.equals(Buffer.concat([FIRST, SECRET])));
  assert.equal(move.handoffs(), 1);
});

void test("a cut on the confirmation write after acceptance completes without redialing", ceiling, async context => {
  let senderDials = 0;
  let deadlineStoppedAtWrite = false;
  let senderDeadline: AbortSignal | undefined;
  const move = await fixture(context, ({ side, connection, index, bytes }, cut) => {
    if (side !== "sender" || connection !== 0 || index !== 5) return bytes;
    deadlineStoppedAtWrite = senderDeadline?.aborted === true;
    cut();
    return new MovePipeCut();
  });
  let receiverDials = 0;
  const [saved] = await Promise.all([move.receive({ dial: (fingerprint, signal) => {
    if (receiverDials++ > 0) return Promise.reject(new MovePipeCut());
    return move.network.dial("receiver")(fingerprint, signal);
  } }), move.send(undefined, {
    clock: { ...move.options("sender").clock!, wait: (_milliseconds, signal) => {
      senderDeadline = signal;
      return once(signal, "abort").then(() => undefined);
    } },
    dial: (fingerprint, signal) => {
      assert.equal(++senderDials, 1, "The sender already verified acceptance.");
      return move.network.dial("sender")(fingerprint, signal);
    },
  })]);
  assert.ok(deadlineStoppedAtWrite);
  assert.ok(saved.equals(Buffer.concat([FIRST, SECRET])));
  assert.equal(move.handoffs(), 1);
});

void test("a cut keeps the underlying read failure when retries run out", ceiling, async context => {
  const move = await fixture(context);
  const cause = new Error("Fixture read failure.");
  const received = { [Symbol.asyncIterator]: () => ({ next: (): Promise<IteratorResult<Buffer>> => Promise.reject(cause) }) };
  await assert.rejects(move.send(undefined, { dial: () => Promise.resolve({
    received, close: () => {}, send: () => Promise.resolve(),
  }) }), (error: unknown) => error instanceof MovePipeCut && error.cause instanceof MovePipeCut && error.cause.cause === cause);
});

void test("a lost final acknowledgement waits for a fresh receipt before handing off", ceiling, async context => {
  let handedOffOnReconnect = -1;
  const move = await fixture(context, ({ side, connection, index, bytes }, cut) => {
    if (side === "receiver" && connection === 0 && index === 4) {
      cut();
      return undefined;
    }
    if (side === "receiver" && connection === 1 && index === 1) handedOffOnReconnect = move.handoffs();
    return bytes;
  }, () => 0, (_milliseconds, signal) => once(signal, "abort").then(() => undefined));
  const [saved] = await Promise.all([move.receive(), move.send()]);
  assert.ok(saved.equals(Buffer.concat([FIRST, SECRET])));
  assert.equal(handedOffOnReconnect, 0);
  assert.equal(move.handoffs(), 1);
});

void test("a receiver sweeps abandoned move staging before opening a new pipe", ceiling, async context => {
  const move = await fixture(context);
  const orphan = await mkdtemp(join(move.root, ".move-"));
  await writeFile(join(orphan, "0"), Buffer.alloc(1));
  const unrelated = join(move.root, ".move-other-state");
  await mkdir(unrelated);
  const stagingNamedFile = join(move.root, ".move-123456");
  await writeFile(stagingNamedFile, "Keep this file.");
  const [saved] = await Promise.all([move.receive(), move.send()]);
  assert.ok(saved.equals(Buffer.concat([FIRST, SECRET])));
  const entries = await readdir(move.root);
  assert.ok(!entries.includes(basename(orphan)));
  assert.ok(entries.includes(basename(unrelated)));
  assert.equal(await readFile(stagingNamedFile, "utf8"), "Keep this file.");
});

void test("the staging cap counts encrypted bytes across items", ceiling, async context => {
  const move = await fixture(context);
  const receiver = await createMoveReceiver();
  const shared = { ...move.options("sender"), record: { ...move.record, receiverKey: receiver.fingerprint } };
  const sending = sendMoveItems(shared, [
    { name: ITEM, chunks: Readable.from([SECRET]) },
    { name: "host-key", chunks: Readable.from([SECRET]) },
  ]);
  const sent = sending.then(() => undefined, (error: unknown) => error);
  const received = receiver.receive({ ...move.options("receiver"), record: shared.record, maxStagingBytes: SECRET.length * 2 },
    [ITEM, "host-key"], move.root, () => assert.fail("Unexpected handoff"));
  await assert.rejects(received, /staging.*limit/u);
  move.network.close();
  assert.ok(await sent instanceof MovePipeCut);
});

void test("pre-open image staging refuses bytes beyond the supplied limit", ceiling, async context => {
  const move = await fixture(context);
  const receiver = await createMoveReceiver();
  const record = { ...move.record, outcome: "pre-open", receiverKey: receiver.fingerprint,
    planDigest: "a".repeat(64), imageId: `sha256:${"b".repeat(64)}` } as const;
  const name = preOpenImageItem(record);
  const sent = sendMoveItems({ ...move.options("sender"), record }, [{ name, chunks: Readable.from([SECRET]) }])
    .then(() => undefined, (error: unknown) => error);
  await assert.rejects(receiver.receive({ ...move.options("receiver"), record, maxStagingBytes: SECRET.length },
    [name], move.root, () => assert.fail("An oversized image was handed off.")), /staging.*limit/u);
  move.network.close();
  assert.ok(await sent instanceof MovePipeCut);
});

void test("a staging cleanup error preserves the successful handoff and releases the lock", ceiling, async context => {
  const remove = fs.rm;
  const warning = context.mock.method(process, "emitWarning", () => undefined);
  for (const code of ["EBUSY", "EACCES"]) {
    const move = await fixture(context);
    let removed = false;
    const mocked = context.mock.method(fs, "rm", (path: Parameters<typeof remove>[0], options?: Parameters<typeof remove>[1]) => {
      if (typeof path === "string" && basename(path).startsWith(".move-")) {
        removed = true;
        return Promise.reject(Object.assign(new Error("Cannot remove fixture."), { code }));
      }
      return remove(path, options);
    });
    syncBuiltinESMExports();
    try {
      const [saved] = await Promise.all([move.receive(), move.send()]);
      assert.ok(saved.equals(Buffer.concat([FIRST, SECRET])));
      assert.ok(removed);
      const attempt = await tryTakeRunLock(join(move.root, ".move-staging.db"));
      assert.equal(attempt.kind, "held");
      attempt.lock.release();
      if (code === "EACCES") assert.match(String(warning.mock.calls.at(-1)?.arguments[0]), /Check the private state directory/u);
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

void test("a failed end acknowledgement still reports item progress once", ceiling, async context => {
  const move = await fixture(context, ({ side, connection, index, bytes }, cut) => {
    if (side === "receiver" && connection === 0 && index === 4) {
      cut();
      return new MovePipeCut();
    }
    return bytes;
  }, () => 0, (_milliseconds, signal) => once(signal, "abort").then(() => undefined));
  await Promise.all([move.receive(), move.send()]);
  assert.deepEqual(move.reports.map(({ name, bytes }) => ({ name, bytes })), [{ name: ITEM, bytes: FIRST.length + SECRET.length }]);
});

void test("a progress callback that throws does not interrupt the verified handoff", ceiling, async context => {
  const move = await fixture(context);
  const [saved] = await Promise.all([
    move.receive({}, () => { throw new Error("Reporter quit."); }), move.send(),
  ]);
  assert.ok(saved.equals(Buffer.concat([FIRST, SECRET])));
  assert.equal(move.handoffs(), 1);
});

void test("a synced staging file contains no plaintext before the transfer completes", ceiling, async context => {
  const { promise: synced, resolve } = Promise.withResolvers<void>();
  const { promise: continueSend, resolve: release } = Promise.withResolvers<void>();
  const move = await fixture(context, packet => {
    if (packet.side === "receiver" && packet.index === 2) resolve();
    return packet.bytes;
  });
  const sqliteSidecar = join(move.root, ".move-staging.db-shm");
  await writeFile(sqliteSidecar, "Keep the SQLite sidecar.");
  const received = move.receive();
  const sending = sendMoveItems({
    record: move.record, signal: context.signal, dial: move.network.dial("sender"),
  }, [{ name: ITEM, chunks: (async function* () { yield SECRET; yield FIRST.subarray(SECRET.length); await continueSend; })() }]);
  try {
    await synced;
    const directory = (await readdir(move.root, { withFileTypes: true })).find(entry => entry.isDirectory() && entry.name.startsWith(".move-"));
    assert.ok(directory);
    const file = await readFile(join(move.root, directory.name, "0"));
    assert.ok(file.length >= FIRST.length);
    assert.ok(!file.includes(SECRET), "Synced staging would leave readable sign-in bytes after a kill.");
    assert.equal(await readFile(sqliteSidecar, "utf8"), "Keep the SQLite sidecar.");
  } finally { release(); await Promise.all([received, sending]); }
});

void test("a fresh receiver starts empty and refuses the prior fingerprint", ceiling, async context => {
  const move = await fixture(context);
  const restarted = await createMoveReceiver();
  assert.notEqual(restarted.fingerprint, move.record.receiverKey);
  await assert.rejects(restarted.receive({
    record: move.record, dial: () => Promise.reject(new Error("Unexpected dial")), signal: context.signal,
  }, [ITEM], move.root, () => assert.fail("Unexpected handoff")), /receiver fingerprint does not match/);
  assert.deepEqual(await readdir(move.root), []);
});

void test("an empty item completes and progress contains only name, size and time", ceiling, async context => {
  const wire: Buffer[] = [];
  const move = await fixture(context, ({ bytes }) => { wire.push(bytes); return bytes; });
  const [nothing] = await Promise.all([move.receive(), move.send([])]);
  assert.equal(nothing.length, 0);
  assert.equal(wire.filter(bytes => bytes.length === MOVE_SEAL_FRAME_BYTES).length, 1);
  assert.equal(move.reports.length, 1);
  const [report] = move.reports;
  assert.deepEqual(Object.keys(report!).sort(), ["bytes", "milliseconds", "name"]);
  assert.equal(report!.name, ITEM);
  assert.equal(report!.bytes, 0);
  assert.ok(report!.milliseconds >= 0);
});

async function relay(context: TestContext, forward: (socket: WebSocket, peer: WebSocket, bytes: Buffer, pair: number) => void) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, maxPayload: MOVE_PIPE_MESSAGE_BYTES });
  const clients = new Set<WebSocket>();
  const { promise: firstFrame, resolve: sawFrame } = Promise.withResolvers<void>();
  let waiting: { socket: WebSocket; frames: Buffer[] } | undefined;
  let pairs = 0;
  server.on("connection", socket => {
    clients.add(socket);
    if (waiting === undefined) {
      const first = { socket, frames: [] as Buffer[] };
      waiting = first;
      const queue = (bytes: Buffer) => { first.frames.push(bytes); sawFrame(); };
      socket.on("message", queue);
      socket.once("close", () => { if (waiting === first) waiting = undefined; });
      socket.once("paired", () => { socket.off("message", queue); });
    } else {
      const first = waiting;
      waiting = undefined;
      const pair = pairs++;
      first.socket.emit("paired");
      first.socket.on("message", (bytes: Buffer) => forward(first.socket, socket, bytes, pair));
      socket.on("message", (bytes: Buffer) => forward(socket, first.socket, bytes, pair));
      first.socket.once("close", () => socket.terminate());
      socket.once("close", () => first.socket.terminate());
      for (const bytes of first.frames) forward(first.socket, socket, bytes, pair);
    }
    socket.once("close", () => { clients.delete(socket); });
  });
  context.after(async () => {
    for (const client of clients) client.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const endpoint = {
    url: `ws://127.0.0.1:${String(address.port)}`, origin: "", protocols: [], headers: {}, credentialFiles: [],
    maxPayload: MOVE_PIPE_MESSAGE_BYTES,
  };
  const dial: DialMovePipe = (_fingerprint, signal) => openMovePipe(endpoint, signal);
  return { endpoint, dial, firstFrame };
}

void test("a TLS error during the pipe upgrade fails without a retryable cut", ceiling, async context => {
  const network = await relay(context, (_socket, peer, bytes) => { peer.send(bytes); });
  const endpoint = { ...network.endpoint, url: network.endpoint.url.replace("ws:", "wss:") };
  await assert.rejects(openMovePipe(endpoint, context.signal), (error: unknown) =>
    error instanceof Error && !(error instanceof MovePipeCut) && /Could not connect to the move pipe/u.test(error.message));
});

void test("move-pipe classifies transient DNS, timeout and route errnos as retryable cuts and keeps TLS cert, pin and auth failures fatal", ceiling, async context => {
  const coded = (code: string) => Object.assign(new Error(code), { code });
  for (const code of ["ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH"]) {
    const error = movePipeConnectError(coded(code), false);
    assert.ok(error instanceof MovePipeCut, `${code}: ${String(error)}`);
    assert.match(error.message, new RegExp(`\\(${code}\\)`, "u"));
  }
  for (const code of ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_TLS_PIN_MISMATCH"]) {
    const error = movePipeConnectError(coded(code), false);
    assert.ok(!(error instanceof MovePipeCut), `${code} must not be retryable`);
  }
  let status = 503;
  const server = createHttpServer();
  server.on("upgrade", (_request, socket) => {
    socket.end(`HTTP/1.1 ${String(status)} Status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  });
  await new Promise<void>(done => { server.listen(0, "127.0.0.1", done); });
  context.after(() => { server.close(); });
  const port = (server.address() as AddressInfo).port;
  const endpoint = { url: `ws://127.0.0.1:${String(port)}`, origin: "", protocols: [], headers: {}, credentialFiles: [], maxPayload: MOVE_PIPE_MESSAGE_BYTES };
  await assert.rejects(openMovePipe(endpoint, context.signal), error => error instanceof MovePipeCut);
  status = 403;
  await assert.rejects(openMovePipe(endpoint, context.signal), error => error instanceof MovePipeRefused && !(error instanceof MovePipeCut));
  status = 401;
  await assert.rejects(openMovePipe(endpoint, context.signal), error => error instanceof Error && !(error instanceof MovePipeCut));
});

void test("a WebSocket send on a cut pipe keeps the write failure", ceiling, async context => {
  const network = await relay(context, (_socket, peer, bytes) => { peer.send(bytes); });
  const pipe = await network.dial("", context.signal);
  pipe.close();
  await assert.rejects(pipe.send(SECRET), (error: unknown) => error instanceof MovePipeCut && error.cause instanceof Error);
});

void test("a real partial frame cut resumes across named items without another seal", ceiling, async context => {
  let outgoing = 0;
  let prefix: Buffer | undefined;
  let replayed = false;
  const network = await relay(context, (socket, peer, bytes, pair) => {
    if (pair === 0 && bytes.length === MOVE_PIPE_MESSAGE_BYTES) {
      outgoing += 1;
      const parts = Math.ceil(MOVE_SEAL_FRAME_BYTES / MOVE_PIPE_MESSAGE_BYTES);
      if (outgoing === 2 * (parts - 1) + 1) {
        prefix = Buffer.from(bytes);
        peer.send(bytes, error => { if (error) peer.terminate(); else { peer.terminate(); socket.terminate(); } });
        return;
      }
      if (prefix !== undefined) return;
    }
    if (pair === 1 && prefix !== undefined && bytes.length === MOVE_PIPE_MESSAGE_BYTES && !replayed) {
      assert.ok(bytes.equals(prefix));
      replayed = true;
    }
    if (socket.readyState === socket.OPEN && peer.readyState === peer.OPEN) peer.send(bytes);
  });
  const move = await fixture(context);
  const receiver = await createMoveReceiver();
  const options = { record: { ...move.record, receiverKey: receiver.fingerprint }, dial: network.dial, signal: context.signal };
  const received = receiver.receive(options, [ITEM, "host-key"], move.root, items =>
    Promise.all(items.map(async item => [item.name, await buffer(item.open())])));
  await network.firstFrame;
  const [saved] = await Promise.all([received, sendMoveItems(options, [
    { name: ITEM, chunks: Readable.from([SECRET]) }, { name: "host-key", chunks: Readable.from([FIRST]) },
  ])]);
  assert.ok(replayed);
  assert.deepEqual(saved.map(([name]) => name), [ITEM, "host-key"]);
  assert.ok((saved[0]![1] as Buffer).equals(SECRET));
  assert.ok((saved[1]![1] as Buffer).equals(FIRST));
});

void test("plaintext and key material stay out of progress and plaintext stays off a real WebSocket relay", ceiling, async context => {
  const wire: Buffer[] = [];
  const network = await relay(context, (_socket, peer, bytes) => { wire.push(bytes); peer.send(bytes); });
  const move = await fixture(context);
  const receiver = await createMoveReceiver();
  const reports: MoveItemProgress[] = [];
  const options = { record: { ...move.record, receiverKey: receiver.fingerprint }, dial: network.dial, signal: context.signal };
  const received = receiver.receive(options, [ITEM], move.root, ([item]) => buffer(item!.open()), event => reports.push(event));
  await network.firstFrame;
  const [saved] = await Promise.all([
    received, sendMoveItems(options, [{ name: ITEM, chunks: Readable.from([SECRET]) }]),
  ]);
  assert.ok(saved.equals(SECRET));
  assert.ok(!Buffer.concat(wire).includes(SECRET));
  const [receiverKey, encapsulation] = wire;
  const logged = JSON.stringify(reports);
  assert.ok(receiverKey !== undefined && encapsulation !== undefined);
  for (const value of [receiverKey.toString("hex"), encapsulation.toString("hex"), receiver.fingerprint, SECRET.toString()]) {
    assert.ok(!logged.includes(value));
  }
  assert.deepEqual(Object.keys(reports[0]!).sort(), ["bytes", "milliseconds", "name"]);
  assert.equal(reports[0]!.bytes, SECRET.length);
});
