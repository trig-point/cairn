import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import * as fileSystemPromises from "node:fs/promises";
import { mkdtemp, readdir, readFile, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import {
  HerdrDaemonClientError,
  HerdrDaemonResponseError,
  type DaemonRequestOptions,
} from "@cairn/herdr-client";
import {
  MAX_PROMPT_ATTACHMENT_BYTES,
  type EncodedPromptAttachment,
} from "@cairn/contract";
import {
  CONNECTOR_PROTOCOL_VERSION,
  parseConnectorFrame,
  serializeFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
  type MachineCredential,
} from "@cairn/contract/fleet";
import {
  ActionExecutor,
  type ActionControlLink,
  type ActionDaemonRequestClient,
} from "../src/actions/executor.ts";
import {
  PROMPT_ATTACHMENT_TTL_MILLISECONDS,
  PromptAttachmentStore,
  type PromptAttachmentFileSystem,
} from "../src/actions/prompt-attachment-store.ts";
import { FleetConnector, type FleetConnectorOptions } from "../src/index.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";
import { settle } from "./support/settle.mts";

const NODE_ID = "node-a";
const PANE_ID = "w1K:p1";
const CREDENTIAL: MachineCredential = { nodeId: NODE_ID, secret: "node-a-secret-value-here" };
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff, 0xe0];
const BUDGET_MILLISECONDS = 30_000;

function pngBytes(fill: number, length = 64): Buffer {
  const bytes = Buffer.alloc(length, fill);
  Buffer.from(PNG_SIGNATURE).copy(bytes);
  return bytes;
}

function jpegBytes(fill: number): Buffer {
  const bytes = Buffer.alloc(48, fill);
  Buffer.from(JPEG_SIGNATURE).copy(bytes);
  return bytes;
}

function encoded(bytes: Buffer): EncodedPromptAttachment {
  return { data: bytes.toString("base64") };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type DaemonScript = Readonly<{
  /** Throws from admission, as a refused pre-write check does. */
  refuseAdmission?: boolean;
  /** Fails after the write, as a daemon error on a sent call does. */
  failAfterWrite?: Error;
  /** Holds the answer until the test releases it. */
  hold?: boolean;
  onWrite?: (params: Readonly<Record<string, unknown>>) => void;
}>;

class ScriptedDaemon implements ActionDaemonRequestClient {
  public readonly calls: Array<Readonly<{ method: string; params: Readonly<Record<string, unknown>> }>> = [];
  public readonly scripts: DaemonScript[] = [];
  public release: (() => void) | undefined;
  public reads = 0;

  public async request(
    _nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    _expectedResultType: string,
    options: DaemonRequestOptions = {},
  ): Promise<Readonly<Record<string, unknown>>> {
    // The pane read an image prompt makes before typing; the scripts belong to the prompt itself.
    if (method === "pane.read") {
      this.reads += 1;
      return { type: "pane_read", read: { text: "", truncated: false } };
    }
    if (method === "agent.get") return { type: "agent_info", agent: { agent: "codex", pane_id: PANE_ID } };
    const script = this.scripts.shift() ?? {};
    if (script.refuseAdmission === true) {
      throw new HerdrDaemonClientError("admission-refused", "refused", undefined, { kind: "stale-leg" });
    }
    const verdict = options.admission?.admit();
    if (verdict !== undefined && verdict.kind !== "ok") {
      throw new HerdrDaemonClientError("admission-refused", verdict.kind, undefined, verdict);
    }
    options.onAdmitted?.(7);
    this.calls.push({ method, params });
    script.onWrite?.(params);
    if (script.failAfterWrite !== undefined) {
      throw script.failAfterWrite;
    }
    if (script.hold === true) {
      await new Promise<void>((resolve) => {
        this.release = resolve;
      });
    }
    return { type: method === "agent.prompt" ? "agent_prompted" : "ok" };
  }
}

type RecordingLink = ActionControlLink & {
  readonly frames: string[];
  nextReply(): Promise<ConnectorActionReplyFrame>;
};

function recordingLink(): RecordingLink {
  const frames: string[] = [];
  const waiters: Array<(frame: ConnectorActionReplyFrame) => void> = [];
  let delivered = 0;
  const deliver = (): void => {
    while (waiters.length > 0 && delivered < frames.length) {
      const frame = JSON.parse(frames[delivered] ?? "{}") as ConnectorActionReplyFrame;
      delivered += 1;
      waiters.shift()?.(frame);
    }
  };
  return {
    frames,
    send: (text) => {
      frames.push(text);
      deliver();
    },
    nextReply: () => new Promise((resolve) => {
      waiters.push(resolve);
      deliver();
    }),
  };
}

type World = Readonly<{
  root: string;
  store: PromptAttachmentStore;
  daemon: ScriptedDaemon;
  link: RecordingLink;
  executor: ActionExecutor;
  clock: { nowMs: number };
}>;

async function world(
  options: Readonly<{ fileSystem?: PromptAttachmentFileSystem; diagnostics?: string[] }> = {},
): Promise<World> {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-attachments-"));
  const root = join(stateRoot, "attachments");
  const store = new PromptAttachmentStore({
    root,
    ...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
    onDiagnostic: (message) => options.diagnostics?.push(message),
  });
  const daemon = new ScriptedDaemon();
  const link = recordingLink();
  const clock = { nowMs: 0 };
  const executor = new ActionExecutor({
    nodeId: NODE_ID,
    client: daemon,
    maxBudgetMilliseconds: 60_000,
    maxOutstandingActions: 4,
    isCurrentLink: (candidate) => candidate === link,
    clock: () => clock.nowMs,
    timer: () => () => undefined,
    promptAttachments: store,
    rosterMutation: {
      setParent: () => Promise.resolve(),
      clearParent: () => Promise.resolve(),
      forgetAgent: () => Promise.resolve(true),
    },
    onDiagnostic: (message) => options.diagnostics?.push(message),
  });
  return { root, store, daemon, link, executor, clock };
}

function promptRequest(
  payload: Readonly<{ text: string; attachments?: readonly EncodedPromptAttachment[] }>,
  requestId = "prompt-1",
): ConnectorActionRequestFrame {
  return {
    type: "connector.action.request",
    requestId,
    nodeId: NODE_ID,
    budgetMs: BUDGET_MILLISECONDS,
    lateReplyGraceMs: 1_000,
    fence: 3,
    daemonGeneration: 7,
    action: "agent.prompt",
    payload: { paneId: PANE_ID, ...payload },
  };
}

async function filesUnder(root: string): Promise<string[]> {
  try {
    const directories = await readdir(root);
    const nested = await Promise.all(directories.map(async (directory) => (
      (await readdir(join(root, directory))).map((name) => join(root, directory, name))
    )));
    return nested.flat().sort();
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

function typedText(daemon: ScriptedDaemon): string | undefined {
  const call = daemon.calls.find((candidate) => candidate.method === "agent.prompt");
  return typeof call?.params.text === "string" ? call.params.text : undefined;
}

void test("each image is written byte for byte before the prompt is typed, and the reply names every path after typing", async () => {
  const { root, daemon, link, executor } = await world();
  const images = [pngBytes(1), jpegBytes(2)];
  const filesSeenAtTyping: string[][] = [];
  daemon.scripts.push({
    hold: true,
    onWrite: () => {
      filesSeenAtTyping.push(readdirSync(root).flatMap((directory) => (
        readdirSync(join(root, directory)).map((name) => join(root, directory, name))
      )).sort());
    },
  });
  executor.receive(promptRequest({ text: "what is this", attachments: images.map(encoded) }), link);
  const replyPromise = link.nextReply();
  while (daemon.release === undefined) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  // Typing has started and not returned: no reply may name the paths yet.
  assert.equal(link.frames.length, 0);
  daemon.release();
  const reply = await replyPromise;
  assert.equal(reply.outcome, "ok");
  const paths = reply.outcome === "ok" && reply.action === "agent.prompt" ? reply.result.attachmentPaths : undefined;
  assert.equal(paths?.length, 2);
  assert.ok(paths?.every((path) => isAbsolute(path) && path.startsWith(root)));
  assert.deepEqual(filesSeenAtTyping[0], [...(paths ?? [])].sort());
  assert.deepEqual(
    await Promise.all((paths ?? []).map(async (path) => sha256(await readFile(path)))),
    images.map((image) => sha256(image)),
  );
  assert.ok(paths?.[0]?.endsWith(".png"));
  assert.ok(paths?.[1]?.endsWith(".jpg"));
  assert.equal(
    typedText(daemon),
    `what is this\n\nAttached image: ${paths?.[0] ?? ""}\nAttached image: ${paths?.[1] ?? ""}`,
  );
  if (process.platform !== "win32") {
    assert.equal((await stat(paths?.[0] ?? "")).mode & 0o777, 0o600);
    assert.equal((await stat(join(paths?.[0] ?? "", ".."))).mode & 0o777, 0o700);
  }
  await rm(join(root, ".."), { recursive: true, force: true });
});

void test("an image-only prompt types the path lines alone", async () => {
  const { root, daemon, link, executor } = await world();
  executor.receive(promptRequest({ text: "", attachments: [encoded(pngBytes(3))] }), link);
  const reply = await link.nextReply();
  const paths = reply.outcome === "ok" && reply.action === "agent.prompt" ? reply.result.attachmentPaths : [];
  assert.equal(typedText(daemon), `Attached image: ${paths?.[0] ?? ""}`);
  await rm(join(root, ".."), { recursive: true, force: true });
});

void test("the connector refuses a batch over any limit before writing or typing", async () => {
  const oversize = Buffer.alloc(MAX_PROMPT_ATTACHMENT_BYTES + 1);
  Buffer.from(PNG_SIGNATURE).copy(oversize);
  const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0]);
  const cases: ReadonlyArray<readonly EncodedPromptAttachment[]> = [
    Array.from({ length: 5 }, () => encoded(pngBytes(4))),
    [encoded(gif)],
    [encoded(oversize)],
    [{ data: "not base64!" }],
  ];
  for (const [index, attachments] of cases.entries()) {
    const { root, daemon, link, executor } = await world();
    executor.receive(promptRequest({ text: "x", attachments }, `limit-${String(index)}`), link);
    const reply = await link.nextReply();
    assert.deepEqual(reply.outcome === "refused" ? reply.reason : undefined, { code: "invalid-payload" }, `case ${String(index)}`);
    assert.deepEqual(daemon.calls, []);
    assert.deepEqual(await filesUnder(root), []);
  }
});

function failingFileSystem(failOn: "write" | "reopen", failingImage: number): PromptAttachmentFileSystem {
  let opens = 0;
  return {
    ...fileSystemPromises,
    open: async (path, flags, mode) => {
      const isRead = flags === "r";
      if (!isRead) {
        opens += 1;
      }
      if (failOn === "write" && !isRead && opens === failingImage) {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }
      if (failOn === "reopen" && isRead && opens === failingImage) {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      }
      return await fileSystemPromises.open(path, flags, mode);
    },
  };
}

void test("a write or reopen failure types nothing, removes the files written for that request, and says so", async () => {
  for (const failOn of ["write", "reopen"] as const) {
    const { root, daemon, link, executor } = await world({ fileSystem: failingFileSystem(failOn, 2) });
    executor.receive(promptRequest({ text: "x", attachments: [encoded(pngBytes(5)), encoded(pngBytes(6))] }), link);
    const reply = await link.nextReply();
    assert.deepEqual(reply.outcome === "refused" ? reply.reason : undefined, { code: "attachment-write-failed" }, failOn);
    assert.deepEqual(daemon.calls, [], failOn);
    assert.deepEqual(await filesUnder(root), [], failOn);
  }
});

void test("a refusal proven before the daemon admitted the prompt removes the files", async () => {
  const { root, daemon, link, executor } = await world();
  daemon.scripts.push({ refuseAdmission: true });
  executor.receive(promptRequest({ text: "x", attachments: [encoded(pngBytes(7))] }), link);
  const reply = await link.nextReply();
  assert.equal(reply.outcome, "refused");
  assert.deepEqual(await filesUnder(root), []);
});

void test("a failure after the daemon took the prompt is unknown and keeps the files", async () => {
  const { root, daemon, link, executor } = await world();
  daemon.scripts.push({ failAfterWrite: new HerdrDaemonResponseError("internal", "handler failed") });
  executor.receive(promptRequest({ text: "x", attachments: [encoded(pngBytes(8))] }), link);
  const reply = await link.nextReply();
  assert.equal(reply.outcome, "unknown");
  assert.equal((await filesUnder(root)).length, 1);
  await rm(join(root, ".."), { recursive: true, force: true });
});

void test("the sweep removes files past the TTL, keeps younger ones, and survives a failed unlink", async () => {
  const diagnostics: string[] = [];
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-attachment-sweep-"));
  const root = join(stateRoot, "attachments");
  const nowMs = Date.UTC(2026, 9, 6, 12);
  let failUnlink = false;
  const store = new PromptAttachmentStore({
    root,
    now: () => nowMs,
    onDiagnostic: (message) => diagnostics.push(message),
    fileSystem: {
      ...fileSystemPromises,
      rm: async (path, options) => {
        if (failUnlink) {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        }
        await fileSystemPromises.rm(path, options);
      },
    },
  });
  const [oldPath, youngPath] = await store.write(PANE_ID, [
    { bytes: pngBytes(10), imageType: "png" },
    { bytes: pngBytes(11), imageType: "png" },
  ]);
  const oldSeconds = (nowMs - PROMPT_ATTACHMENT_TTL_MILLISECONDS - 1_000) / 1_000;
  const youngSeconds = (nowMs - PROMPT_ATTACHMENT_TTL_MILLISECONDS + 60_000) / 1_000;
  await utimes(oldPath ?? "", oldSeconds, oldSeconds);
  await utimes(youngPath ?? "", youngSeconds, youngSeconds);

  failUnlink = true;
  assert.equal(await store.sweep(), 0);
  assert.equal(diagnostics.length > 0, true);
  assert.deepEqual(await filesUnder(root), [oldPath, youngPath].sort());

  failUnlink = false;
  assert.equal(await store.sweep(), 1);
  assert.deepEqual(await filesUnder(root), [youngPath]);
  await rm(stateRoot, { recursive: true, force: true });
});

void test("a confirmed forget removes the pane's images, and an unconfirmed one keeps them", async () => {
  const forgotten = await world();
  const [forgottenPath] = await forgotten.store.write(PANE_ID, [{ bytes: pngBytes(12), imageType: "png" }]);
  forgotten.daemon.scripts.push({}, {});
  forgotten.daemon.request = (_nodeId, method) => Promise.resolve(method === "agent.list"
    ? { type: "agent_list", agents: [{ terminal_id: "terminal-1", pane_id: PANE_ID, state_change_seq: 4, name: null }] }
    : { type: "ok" });
  forgotten.executor.receive({
    type: "connector.action.request",
    requestId: "forget-1",
    nodeId: NODE_ID,
    budgetMs: BUDGET_MILLISECONDS,
    fence: 3,
    daemonGeneration: 7,
    action: "agent.forget",
    payload: { agentId: "terminal-1", paneId: PANE_ID, expectedStateChangeSeq: 4 },
  }, forgotten.link);
  const reply = await forgotten.link.nextReply();
  assert.deepEqual(reply.outcome === "ok" ? reply.result : undefined, { kind: "pane_closed" });
  assert.deepEqual(await filesUnder(forgotten.root), []);
  assert.notEqual(forgottenPath, undefined);

  const kept = await world();
  await kept.store.write(PANE_ID, [{ bytes: pngBytes(13), imageType: "png" }]);
  kept.daemon.request = () => Promise.resolve({ type: "agent_list", agents: [{ terminal_id: "terminal-2", pane_id: PANE_ID, state_change_seq: 9 }] });
  kept.executor.receive({
    type: "connector.action.request",
    requestId: "forget-2",
    nodeId: NODE_ID,
    budgetMs: BUDGET_MILLISECONDS,
    fence: 3,
    daemonGeneration: 7,
    action: "agent.forget",
    payload: { agentId: "terminal-1", paneId: PANE_ID, expectedStateChangeSeq: 4 },
  }, kept.link);
  const keptReply = await kept.link.nextReply();
  assert.deepEqual(keptReply.outcome === "ok" ? keptReply.result : undefined, { kind: "unknown_agent" });
  assert.equal((await filesUnder(kept.root)).length, 1);
  await rm(join(kept.root, ".."), { recursive: true, force: true });
  await rm(join(forgotten.root, ".."), { recursive: true, force: true });
});

function connectorWith(store: PromptAttachmentStore | undefined, socket: ReturnType<typeof fakeSocket>, overrides: Partial<FleetConnectorOptions> = {}): FleetConnector {
  return new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: CREDENTIAL,
    daemon: {
      clientSocketPath: "/unused",
      protocolVersion: 20,
      forkCommit: "8504e5cf",
      helloTimeoutMs: 1_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource: { nodeId: NODE_ID, subscribe: () => () => undefined },
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => socket,
    observationFactory: fakeObservations().factory,
    daemonClient: { request: () => Promise.resolve({ type: "ok" }) },
    ...(store === undefined ? {} : { promptAttachments: store }),
    ...overrides,
  });
}

void test("a feed reconnect preserves the held image draft and refuses a report", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "held-image-reconnect-"));
  const socket = fakeSocket();
  let screen = `${"─".repeat(60)}\n❯\n${"─".repeat(60)}`;
  let reopen: (() => void) | undefined;
  const connector = connectorWith(new PromptAttachmentStore({ root }), socket, {
    feedSource: { nodeId: NODE_ID, subscribe: (_listener, lifecycle) => { lifecycle.open(7); reopen = () => { lifecycle.closed("test reconnect"); lifecycle.open(8); }; return () => undefined; } },
    daemonClient: { request: async (_node, method, _params, _expected, options) => {
      await options?.beforeWrite?.();
      options?.onAdmitted?.(7);
      if (method === "agent.get") return { agent: { agent: "claude", pane_id: PANE_ID, terminal_id: "term", agent_session: { agent: "claude", value: "session" } } };
      if (method === "pane.read") return { read: { text: screen } };
      if (method === "pane.send_text") { screen = screen.replace("❯", "❯\u00a0[Image #1]"); throw new HerdrDaemonClientError("deadline-exceeded", "No paste reply"); }
      return { type: "ok" };
    } },
  });
  context.after(async () => { await connector.stop(); await rm(root, { recursive: true, force: true }); });
  connector.start(); socket.open(); connector.daemonGenerationChanged(7);
  socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: NODE_ID, fence: 1 }));
  socket.receive(serializeFrame({ type: "connector.fence", nodeId: NODE_ID, fence: 1 }));
  const send = async (requestId: string, attachments?: readonly EncodedPromptAttachment[]) => {
    socket.receive(serializeFrame({ type: "connector.action.request", requestId, nodeId: NODE_ID, action: "agent.prompt", fence: 1,
      daemonGeneration: 7, budgetMs: BUDGET_MILLISECONDS, payload: { paneId: PANE_ID, text: requestId, ...(attachments === undefined ? {} : { attachments }) } }));
    for (;;) {
      const reply = socket.sent.map(text => parseConnectorFrame(text)).find(frame => frame.type === "connector.action.reply" && frame.requestId === requestId);
      if (reply?.type === "connector.action.reply") return reply;
      context.signal.throwIfAborted(); await settle();
    }
  };
  assert.deepEqual((await send("image", [encoded(pngBytes(7))])).outcome, "ok");
  assert(reopen); reopen();
  assert.deepEqual((await send("report")).outcome, "refused");
});

void test("the hello advertises images only when the connector has somewhere to write them", () => {
  for (const store of [undefined, new PromptAttachmentStore({ root: join(tmpdir(), "unused-attachments") })]) {
    const socket = fakeSocket();
    const connector = connectorWith(store, socket);
    try {
      connector.start();
      socket.open();
      const hello = parseConnectorFrame(socket.sent[0] ?? "");
      assert.equal(hello.type, "connector.hello");
      assert.equal(hello.type === "connector.hello" ? hello.promptAttachments : "wrong", store === undefined ? undefined : true);
    } finally {
      void connector.stop();
    }
  }
});

void test("a marked image prompt is refused over an image left in the input line, with its row", async () => {
  const { root, daemon, link, executor } = await world();
  const typing: string[] = [];
  const base = daemon.request.bind(daemon);
  daemon.request = async (...call: Parameters<typeof base>) => {
    const method = call[1];
    if (method === "agent.get") return { type: "agent_info", agent: { agent: "claude", pane_id: PANE_ID, terminal_id: "term", agent_session: { agent: "claude", value: "session" } } };
    if (method === "pane.read") return { type: "pane_read", read: { text: `${"─".repeat(60)}\n❯\u00a0[Image #1]\n${"─".repeat(60)}`, truncated: false } };
    typing.push(method);
    return await base(...call);
  };
  const request = promptRequest({ text: "look again", attachments: [encoded(pngBytes(9))] });
  executor.receive({ ...request, payload: { ...request.payload, inputLineCheck: true } } as ConnectorActionRequestFrame, link);
  const reply = await link.nextReply();
  assert.deepEqual(reply.outcome === "refused" ? reply.reason : reply.outcome, { code: "prompt-draft-present", inputLine: { rows: ["[Image #1]"] } });
  assert.deepEqual(typing, []);
  assert.deepEqual(await filesUnder(root), []);
  await rm(join(root, ".."), { recursive: true, force: true });
});
