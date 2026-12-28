import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseCorpusRelayLocalReply,
  parseCorpusReadLocalReply,
  type CorpusRelayLocalReply,
  type CorpusRelayLocalRequest,
} from "@cairn/contract/fleet";
import { startCorpusRelayListener } from "../src/corpus-relay/listener.ts";
import { awaitWithDeadline } from "./support/await-with-deadline.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";

const REQUEST_DEADLINE_MS = 10_000;
const REPLY_FLUSH_DEADLINE_MS = 5_000;

const OPERATION_ID = "caller:listener-1";
const WRITE = { kind: "write", relativePath: "_global/personal/cairn/2026-10-12-listener.md", content: "# L\n" } as const;

function line(payload: Readonly<Record<string, unknown>>): string {
  return `${JSON.stringify({ relay: 1, operationId: OPERATION_ID, canonicalNodeId: "host-a", payload })}\n`;
}

const ACCEPTED: CorpusRelayLocalReply = {
  relay: 1,
  operationId: OPERATION_ID,
  sent: true,
  result: { outcome: "error", code: "canonical-unreachable", message: "stand-in answer" },
};

/** Sends raw bytes, then reads the one reply line the listener ends the connection with. */
async function ask(socketPath: string, text: string, endAfterWrite = false): Promise<string> {
  return await awaitWithDeadline(new Promise<string>((resolveReply, rejectReply) => {
    const client = connect(socketPath);
    let received = "";
    client.on("data", (chunk: Buffer) => {
      received += chunk.toString("utf8");
    });
    client.on("end", () => resolveReply(received));
    client.on("error", rejectReply);
    client.on("connect", () => {
      client.write(text);
      if (endAfterWrite) client.end();
    });
  }), "relay listener reply", CONNECTOR_TEST_HANG_CEILING_MS);
}

async function listening(options: Readonly<{ maxRequestBytes?: number; maxConnections?: number; hold?: Promise<void>; timer?: ManualTimer; answer?: CorpusRelayLocalReply }> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "crl-"));
  const socketPath = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, join(directory, "state")).socketPath;
  const relayed: CorpusRelayLocalRequest[] = [];
  const listener = await startCorpusRelayListener({
    socketPath,
    relay: async (request) => {
      relayed.push(request);
      await options.hold;
      return options.answer ?? ACCEPTED;
    },
    ...(options.maxRequestBytes === undefined ? {} : { maxRequestBytes: options.maxRequestBytes }),
    ...(options.maxConnections === undefined ? {} : { maxConnections: options.maxConnections }),
    ...(options.timer === undefined ? {} : { timer: options.timer, requestDeadlineMs: REQUEST_DEADLINE_MS, replyFlushDeadlineMs: REPLY_FLUSH_DEADLINE_MS }),
  });
  return {
    socketPath,
    relayed,
    cleanup: async () => {
      await listener.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function code(reply: CorpusRelayLocalReply): string {
  return reply.result.outcome === "error" ? reply.result.code : reply.result.outcome;
}

void test("one request line is relayed and the relay's answer is the reply line", async () => {
  const world = await listening();
  try {
    const reply = parseCorpusRelayLocalReply(await ask(world.socketPath, line(WRITE)));
    assert.deepEqual(reply, ACCEPTED);
    assert.deepEqual(world.relayed, [{ relay: 1, operationId: OPERATION_ID, canonicalNodeId: "host-a", payload: WRITE }]);
  } finally {
    await world.cleanup();
  }
});

void test("the local read leg preserves errors, caps UTF-8 replies and rejects write tools", async () => {
  const directory = await mkdtemp(join(tmpdir(), "read-relay-"));
  const socketPath = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, join(directory, "state")).socketPath;
  let text = "host error\nread root: canonical-authoring";
  const listener = await startCorpusRelayListener({ socketPath, relay: () => { throw new Error("read reached writer"); }, readRelay: (request) => Promise.resolve({ relay: 1,
    type: "connector.corpus.read.reply", requestId: request.requestId, result: { outcome: "answered", isError: true, text } }) });
  const request = { relay: 1,
    type: "connector.corpus.read", requestId: "read-1", canonicalNodeId: "canonical-node", tool: "aidb_get", arguments: { relative_path: "note.md" } };
  try {
    assert.deepEqual(parseCorpusReadLocalReply(await ask(socketPath, `${JSON.stringify(request)}\n`)).result, { outcome: "answered", isError: true, text });
    text = "界".repeat(350_000);
    const capped = parseCorpusReadLocalReply(await ask(socketPath, `${JSON.stringify(request)}\n`));
    assert.equal(capped.result.outcome === "refused" && capped.result.refusal, "reply-too-large");
    assert.equal(code(parseCorpusRelayLocalReply(await ask(socketPath, `${JSON.stringify({ ...request, tool: "aidb_write" })}\n`))), "validation-failed");
  } finally { await listener.close(); await rm(directory, { recursive: true }); }
});

void test("the socket is owner-only and so is its directory", { skip: process.platform === "win32" ? "Named pipes do not expose POSIX socket modes" : false }, async () => {
  const world = await listening();
  try {
    assert.equal((await stat(world.socketPath)).mode & 0o777, 0o600);
    assert.equal((await stat(join(world.socketPath, ".."))).mode & 0o777, 0o700);
  } finally {
    await world.cleanup();
  }
});

const REFUSED: ReadonlyArray<readonly [string, string, boolean]> = [
  ["text that is not JSON", "{not json\n", false],
  ["a fifth kind", line({ kind: "promote", relativePath: "a.md" }), false],
  ["a source the host alone stamps", line({ ...WRITE, source: "someone" }), false],
  ["a second request on the same connection", `${line(WRITE)}${line(WRITE)}`, false],
  ["a request that ends without a newline", line(WRITE).trimEnd(), true],
];

for (const [name, text, endAfterWrite] of REFUSED) {
  void test(`${name} is refused as nothing sent and never relayed`, {
    skip: endAfterWrite && process.platform === "win32" ? "Windows named pipes close both directions when the client ends" : false,
  }, async () => {
    const world = await listening();
    try {
      const reply = parseCorpusRelayLocalReply(await ask(world.socketPath, text, endAfterWrite));
      assert.equal(reply.sent, false);
      assert.equal(code(reply), "validation-failed");
      assert.match(reply.result.outcome === "error" ? reply.result.message : "", /Nothing was sent\.$/u);
      assert.equal(world.relayed.length, 0);
    } finally {
      await world.cleanup();
    }
  });
}

void test("a request over the size cap is refused before it is parsed", async () => {
  const world = await listening({ maxRequestBytes: 64 });
  try {
    const reply = parseCorpusRelayLocalReply(await ask(world.socketPath, line(WRITE)));
    assert.equal(code(reply), "validation-failed");
    assert.match(reply.result.outcome === "error" ? reply.result.message : "", /over 64 bytes/u);
    assert.equal(world.relayed.length, 0);
  } finally {
    await world.cleanup();
  }
});

void test("a file that is not a socket at the path is never removed, and the listener does not start", { skip: process.platform === "win32" ? "Named pipes do not occupy filesystem socket paths" : false }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "crl-"));
  const socketPath = join(directory, "corpus-relay.sock");
  try {
    await writeFile(socketPath, "keep me");
    await assert.rejects(
      startCorpusRelayListener({ socketPath, relay: () => Promise.resolve(ACCEPTED) }),
      /corpus-relay-socket-exists/u,
    );
    assert.equal((await stat(socketPath)).isFile(), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function nextTurn(): Promise<void> {
  await new Promise((resolveTurn) => setImmediate(resolveTurn));
}

/** Polls a condition each turn, and stops polling once the hang ceiling passes so the process can exit. */
async function waitUntil(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  let expired = false;
  const ceiling = setTimeout(() => {
    expired = true;
  }, CONNECTOR_TEST_HANG_CEILING_MS);
  try {
    while (!(await check())) {
      if (expired) throw new Error(`${label} did not happen within ${String(CONNECTOR_TEST_HANG_CEILING_MS)} ms`);
      await nextTurn();
    }
  } finally {
    clearTimeout(ceiling);
  }
}

/** Asks until the listener has a free slot; a slot that is never freed hits the hang ceiling. */
async function askOnceFree(socketPath: string): Promise<CorpusRelayLocalReply> {
  let reply: CorpusRelayLocalReply | undefined;
  await waitUntil(async () => {
    reply = parseCorpusRelayLocalReply(await ask(socketPath, line(WRITE)));
    return code(reply) !== "input-overloaded";
  }, "a free relay slot");
  assert.ok(reply);
  return reply;
}

/** A client that keeps its side open: it reads one reply line and never ends or closes. */
async function lingeringClient(socketPath: string, text: string): Promise<{ reply: Promise<string>; socket: Socket }> {
  const socket = connect({ path: socketPath, allowHalfOpen: true });
  socket.on("error", () => undefined);
  const reply = new Promise<string>((resolveReply) => {
    let received = "";
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("utf8");
      if (received.includes("\n")) resolveReply(received);
    });
  });
  await new Promise<void>((connected) => socket.once("connect", () => connected()));
  if (text !== "") socket.write(text);
  return { reply, socket };
}

void test("a connection that never sends a full line is refused at the request deadline and frees its slot", async () => {
  const timer = new ManualTimer();
  const world = await listening({ maxConnections: 1, timer });
  const silent = await lingeringClient(world.socketPath, "{\"relay\":1");
  try {
    await waitUntil(() => timer.countDelay(REQUEST_DEADLINE_MS) > 0, "the request deadline");
    timer.runDelay(REQUEST_DEADLINE_MS);
    const refused = parseCorpusRelayLocalReply(await awaitWithDeadline(silent.reply, "deadline refusal", CONNECTOR_TEST_HANG_CEILING_MS));
    assert.equal(code(refused), "validation-failed");
    assert.match(refused.result.outcome === "error" ? refused.result.message : "", /No full request arrived/u);
    assert.deepEqual(await askOnceFree(world.socketPath), ACCEPTED);
  } finally {
    silent.socket.destroy();
    await world.cleanup();
  }
});

void test("a full request stops the deadline, so a slow relay is answered rather than cut off", async () => {
  const timer = new ManualTimer();
  const held = Promise.withResolvers<void>();
  const world = await listening({ timer, hold: held.promise });
  try {
    const pending = ask(world.socketPath, line(WRITE));
    await waitUntil(() => world.relayed.length > 0, "the relay");
    assert.equal(timer.countDelay(REQUEST_DEADLINE_MS), 0, "the deadline is still armed after a full request");
    held.resolve();
    assert.deepEqual(parseCorpusRelayLocalReply(await pending), ACCEPTED);
  } finally {
    held.resolve();
    await world.cleanup();
  }
});

void test("a refused client still writing a large request reads the refusal", async () => {
  const held = Promise.withResolvers<void>();
  const world = await listening({ maxConnections: 1, hold: held.promise });
  try {
    const taken = ask(world.socketPath, line(WRITE));
    await waitUntil(() => world.relayed.length === 1, "the taken slot");
    // Far over one socket buffer, so the client is still writing when the refusal is sent.
    const refused = parseCorpusRelayLocalReply(await ask(world.socketPath, line({ ...WRITE, content: "x".repeat(4_000_000) })));
    assert.equal(code(refused), "input-overloaded");
    held.resolve();
    await taken;
  } finally {
    held.resolve();
    await world.cleanup();
  }
});

void test("32 connections are served at once and the next one, read or write, is told nothing was sent", async () => {
  const held = Promise.withResolvers<void>();
  const world = await listening({ hold: held.promise });
  try {
    const taken = Array.from({ length: 32 }, () => ask(world.socketPath, line(WRITE)));
    await waitUntil(() => world.relayed.length === 32, "32 relays at once");
    const read = { relay: 1,
      type: "connector.corpus.read", requestId: "read-33", canonicalNodeId: "canonical-node", tool: "aidb_get", arguments: {} };
    for (const next of [line(WRITE), `${JSON.stringify(read)}\n`]) {
      const refused = parseCorpusRelayLocalReply(await ask(world.socketPath, next));
      assert.deepEqual(refused, { relay: 1, sent: false, result: { outcome: "error", code: "input-overloaded",
        message: "Too many corpus requests are waiting on this machine. Nothing was sent." } });
    }
    assert.equal(world.relayed.length, 32);
    held.resolve();
    assert.deepEqual((await Promise.all(taken)).map((reply) => parseCorpusRelayLocalReply(reply)), Array.from({ length: 32 }, () => ACCEPTED));
  } finally {
    held.resolve();
    await world.cleanup();
  }
});
