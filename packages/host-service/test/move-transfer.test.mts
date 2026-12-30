import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { CONNECT_RETRY_BUDGET_MILLISECONDS, type RetryClock } from "@cairn/contract/connect-retry";
import { MOVE_PIPE_MESSAGE_BYTES, MOVE_SEAL_CHUNK_BYTES, MOVE_SEAL_FRAME_BYTES } from "@cairn/contract/host-move";
import { WebSocketServer, type WebSocket } from "ws";
import { MovePipeCut, openMovePipe, type DialMovePipe, type MovePipeEnd } from "../src/move-pipe-client.ts";
import { makeMoveReceiver, moveSealInfo, openMoveSender } from "../src/move-seal.ts";
import { createMoveReceiver, sendMoveItems, type MoveItemProgress, type MoveTransferOptions } from "../src/move-transfer.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const ceiling = { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS };
const FIRST = Buffer.alloc(MOVE_SEAL_CHUNK_BYTES, 7);
const SECRET = Buffer.from("synthetic-sign-in-kept-private");
const ITEM = "gateway-pack";
const damaged = /damaged or out of order/;
type Part = "sender" | "receiver";
type Packet = Readonly<{ side: Part; connection: number; index: number; bytes: Buffer }>;
type Route = (packet: Packet, cut: () => void) => Buffer | undefined;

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
        if (milliseconds === CONNECT_RETRY_BUDGET_MILLISECONDS && receiptWait !== undefined) return receiptWait(milliseconds, signal);
        now += CONNECT_RETRY_BUDGET_MILLISECONDS;
        return Promise.resolve();
      } } };
  };
  const reports: MoveItemProgress[] = [];
  let handoffs = 0;
  const receive = () => receiver.receive(options("receiver"), [ITEM], root, ([item]) => {
    handoffs++;
    return buffer(item!.open());
  }, item => reports.push(item));
  const send = (items = [FIRST, SECRET]) => sendMoveItems(options("sender"), [{
    name: ITEM,
    chunks: (async function* () { yield* items; })(),
  }]);
  return { root, record, receive, send, reports, network, handoffs: () => handoffs, open: () => network.dial("sender")(receiver.fingerprint, context.signal) };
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
  assert.deepEqual(await readdir(move.root), []);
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

void test("a lost final receipt still hands off the item proved complete by its sealed end", ceiling, async context => {
  const { promise: receiptExpired, resolve: expire } = Promise.withResolvers<void>();
  const move = await fixture(context, ({ side, connection, index, bytes }, cut) => {
    if (side === "sender" && connection === 0 && index === 4) {
      cut();
      return undefined;
    }
    return bytes;
  }, () => 0, () => receiptExpired);
  const received = move.receive();
  const sending = move.send();
  await sending;
  const { promise: checked, resolve } = Promise.withResolvers<number>();
  setImmediate(() => {
    resolve(move.handoffs());
    expire();
    move.network.close();
  });
  const [saved, deliveredBeforeExpiry] = await Promise.all([received, checked]);
  assert.equal(deliveredBeforeExpiry, 1);
  assert.ok(saved.equals(Buffer.concat([FIRST, SECRET])));
  assert.equal(move.handoffs(), 1);
});

void test("a lost final acknowledgement does not delay the verified handoff", ceiling, async context => {
  let handedOffOnReconnect = -1;
  const move = await fixture(context, ({ side, connection, index, bytes }, cut) => {
    if (side === "receiver" && connection === 0 && index === 4) {
      cut();
      return undefined;
    }
    if (side === "receiver" && connection === 1 && index === 1) handedOffOnReconnect = move.handoffs();
    return bytes;
  }, () => 0, (_milliseconds, signal) => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  }));
  const [saved] = await Promise.all([move.receive(), move.send()]);
  assert.ok(saved.equals(Buffer.concat([FIRST, SECRET])));
  assert.equal(handedOffOnReconnect, 1);
  assert.equal(move.handoffs(), 1);
});

void test("a synced staging file contains no plaintext before the transfer completes", ceiling, async context => {
  const { promise: synced, resolve } = Promise.withResolvers<void>();
  const { promise: continueSend, resolve: release } = Promise.withResolvers<void>();
  const move = await fixture(context, packet => {
    if (packet.side === "receiver" && packet.index === 2) resolve();
    return packet.bytes;
  });
  const received = move.receive();
  const sending = sendMoveItems({
    record: move.record, signal: context.signal, dial: move.network.dial("sender"),
  }, [{ name: ITEM, chunks: (async function* () { yield SECRET; yield FIRST.subarray(SECRET.length); await continueSend; })() }]);
  try {
    await synced;
    const [directory] = await readdir(move.root);
    assert.ok(directory);
    const file = await readFile(join(move.root, directory, "0"));
    assert.ok(file.length >= FIRST.length);
    assert.ok(!file.includes(SECRET), "Synced staging would leave readable sign-in bytes after a kill.");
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

void test("plaintext and key material stay out of progress and plaintext stays off a real WebSocket relay", ceiling, async context => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, maxPayload: MOVE_PIPE_MESSAGE_BYTES });
  const wire: Buffer[] = [], clients: WebSocket[] = [];
  server.on("connection", socket => {
    clients.push(socket);
    socket.on("message", (bytes: Buffer) => {
      wire.push(bytes);
      const peer = clients.find(client => client !== socket)!;
      peer.send(bytes);
    });
    socket.once("close", () => { for (const client of clients) client.terminate(); });
  });
  context.after(async () => {
    for (const client of clients) client.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const dial: DialMovePipe = async (_fingerprint, signal) => openMovePipe({
    url: `ws://127.0.0.1:${String(address.port)}`, origin: "", protocols: [], headers: {}, credentialFiles: [],
    maxPayload: MOVE_PIPE_MESSAGE_BYTES,
  }, signal);
  const move = await fixture(context);
  const receiver = await createMoveReceiver();
  const reports: MoveItemProgress[] = [];
  const options = { record: { ...move.record, receiverKey: receiver.fingerprint }, dial, signal: context.signal };
  const [saved] = await Promise.all([
    receiver.receive(options, [ITEM], move.root, ([item]) => buffer(item!.open()), event => reports.push(event)),
    sendMoveItems(options, [{ name: ITEM, chunks: (async function* () { yield SECRET; })() }]),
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
