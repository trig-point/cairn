import { fileSymlinkSkip } from "../../../test-support/symlink.mts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseConnectorFrame,
  serializeFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
  type MachineCredential,
  type TranscriptItem,
} from "@cairn/contract/fleet";
import { ActionExecutor, type ActionControlLink } from "../src/actions/executor.ts";
import { FleetConnector, type FleetConnectorOptions } from "../src/index.ts";
import { ClaudeTranscriptReader } from "../src/transcript/claude/mapping.ts";
import { CodexAppServerError, type CodexAppServerCall } from "../src/transcript/codex/app-server.ts";
import { CodexTranscriptReader } from "../src/transcript/codex/mapping.ts";
import { GeminiTranscriptReader } from "../src/transcript/gemini/mapping.ts";
import { outputSliceOf } from "../src/transcript/indexed-paging.ts";
import { transcriptMask, type MaskedText } from "../src/transcript/mask.ts";
import {
  TranscriptReaderRegistry,
  TranscriptReadRefusal,
  type TranscriptItemOutput,
  type TranscriptItemReadRequest,
  type TranscriptReader,
  type TranscriptReaderPage,
} from "../src/transcript/registry.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";
import { ListReader } from "./support/transcript-fixtures.mts";

const NODE_ID = "node-a";
const CREDENTIAL: MachineCredential = { nodeId: NODE_ID, secret: "node-a-secret-value-here" };
const REPLY_FRAME_BYTES = 131_072;
const INLINE_CLIP_BYTES = 32_768;
const SESSION_ID = "00000000-0000-4000-8000-00000000abcd";
const THREAD_ID = "00000000-0000-4000-8000-000000000003";
/** The Codex item measured on the Mac: 5,000 lines in one item with no truncation marker. */
const MEASURED_CHARACTERS = 1_033_893;

/**
 * Exactly MEASURED_CHARACTERS code points, mixing multi-byte characters, quotes, backslashes and
 * control characters, so byte offsets land inside characters and JSON escaping grows each chunk.
 */
function measuredBody(): string {
  const line = "row \"é\" \\ 😀 tab\there ẞ 中文 ".padEnd(199, "x");
  const characters: string[] = [];
  for (let row = 0; characters.length < MEASURED_CHARACTERS; row += 1) {
    characters.push(...`${String(row)} ${line}\n`);
  }
  return characters.slice(0, MEASURED_CHARACTERS).join("");
}

const BODY = measuredBody();

/** Serves fixed outputs by item id, as a vendor reader serves a finished tool call. */
class OutputReader implements TranscriptReader {
  public readonly itemRequests: TranscriptItemReadRequest[] = [];
  private readonly outputs: ReadonlyMap<string, string>;

  public constructor(outputs: Readonly<Record<string, string>>) {
    this.outputs = new Map(Object.entries(outputs));
  }

  public read(): Promise<TranscriptReaderPage> {
    return Promise.resolve({ entries: [], cursor: "end", reachedEnd: true });
  }

  public readItem(request: TranscriptItemReadRequest): Promise<TranscriptItemOutput> {
    this.itemRequests.push(request);
    const output = this.outputs.get(request.itemId);
    if (output === undefined) {
      return Promise.reject(new TranscriptReadRefusal("not-found", "no such item"));
    }
    return Promise.resolve(outputSliceOf(output as MaskedText, request.offset, request.maxBytes));
  }
}

function itemRequest(requestId: string, payload: Readonly<Record<string, unknown>>): ConnectorActionRequestFrame {
  return {
    type: "connector.action.request",
    requestId,
    nodeId: NODE_ID,
    budgetMs: 5_000,
    fence: 1,
    daemonGeneration: 1,
    action: "transcript.item.read",
    payload: { sessionId: SESSION_ID, vendor: "claude", itemId: "item-a", offset: 0, ...payload },
  };
}

function executorWith(
  readers: ConstructorParameters<typeof TranscriptReaderRegistry>[0],
  diagnostics: string[] = [],
  replyFrameBytes = REPLY_FRAME_BYTES,
): ActionExecutor {
  return new ActionExecutor({
    onDiagnostic: (message) => diagnostics.push(message),
    nodeId: NODE_ID,
    client: { request: () => Promise.reject(new Error("an item read never asks the daemon")) },
    maxBudgetMilliseconds: 5_000,
    maxOutstandingActions: 4,
    isCurrentLink: () => true,
    transcripts: { registry: new TranscriptReaderRegistry(readers), inlineClipBytes: INLINE_CLIP_BYTES, replyFrameBytes },
    controlBufferedBytes: () => 0,
  });
}

type SentReply = Readonly<{ reply: ConnectorActionReplyFrame; frameBytes: number; text: string }>;

async function replyTo(executor: ActionExecutor, request: ConnectorActionRequestFrame): Promise<SentReply> {
  const frames: string[] = [];
  let link: ActionControlLink | undefined;
  const answered = new Promise<void>((resolve) => {
    link = {
      send: (text) => {
        frames.push(text);
        resolve();
      },
    };
  });
  executor.receive(request, link as ActionControlLink);
  await answered;
  const text = frames[0] as string;
  return { reply: parseConnectorFrame(text) as ConnectorActionReplyFrame, frameBytes: Buffer.byteLength(text, "utf8"), text };
}

type WholeRead = Readonly<{ text: string; frames: number[]; lastFlags: boolean[]; totalBytes: number }>;

/** Reads an item from offset 0, each request starting at the previous chunk's nextOffset. */
async function readWhole(
  executor: ActionExecutor,
  payload: Readonly<Record<string, unknown>>,
): Promise<WholeRead> {
  const parts: string[] = [];
  const frames: number[] = [];
  const lastFlags: boolean[] = [];
  let offset = 0;
  let totalBytes = -1;
  for (let chunk = 0; ; chunk += 1) {
    const { reply, frameBytes } = await replyTo(executor, itemRequest(`chunk-${String(chunk)}`, { ...payload, offset }));
    assert.equal(reply.outcome, "ok", `chunk ${String(chunk)}: ${JSON.stringify(reply)}`.slice(0, 400));
    if (reply.outcome !== "ok" || reply.action !== "transcript.item.read") {
      throw new Error("not an item chunk");
    }
    assert.ok(reply.result.nextOffset > offset || reply.result.last, "every chunk moves forward");
    parts.push(reply.result.text);
    frames.push(frameBytes);
    lastFlags.push(reply.result.last);
    totalBytes = reply.result.totalBytes;
    offset = reply.result.nextOffset;
    if (reply.result.last) {
      return { text: parts.join(""), frames, lastFlags, totalBytes };
    }
  }
}

function refusalOf(reply: ConnectorActionReplyFrame): string | undefined {
  return reply.outcome === "refused" ? reply.reason.code : `${reply.outcome}`;
}

function assertWholeRead(read: WholeRead, body: string): void {
  assert.equal(read.text.length, body.length);
  assert.ok(read.text === body, "the chunks reassemble to the whole output");
  assert.equal(read.totalBytes, Buffer.byteLength(body, "utf8"));
  assert.ok(read.frames.length > 1, "an output over the frame arrives in more than one chunk");
  const over = read.frames.filter((bytes) => bytes > REPLY_FRAME_BYTES);
  assert.deepEqual(over, [], "every chunk frame is within the frame limit");
  assert.deepEqual(read.lastFlags, [...Array.from({ length: read.frames.length - 1 }, () => false), true], "only the last chunk says it is last");
}

void test("chunks of a 1,033,893-character item reassemble to the whole output, each frame within the limit, the last one marked", async () => {
  assert.equal([...BODY].length, MEASURED_CHARACTERS);
  const reader = new OutputReader({ "item-a": BODY });
  const read = await readWhole(executorWith({ claude: reader }), {});
  assertWholeRead(read, BODY);
  assert.ok(read.frames.slice(0, -1).every((bytes) => bytes > REPLY_FRAME_BYTES - 64), "each chunk but the last fills its frame");
  const envelope = Buffer.byteLength(serializeFrame({
    type: "connector.action.reply",
    requestId: "chunk-0",
    action: "transcript.item.read",
    outcome: "ok",
    result: { text: "", nextOffset: Number.MAX_SAFE_INTEGER, totalBytes: Number.MAX_SAFE_INTEGER, last: false },
    executionDurationMs: Number.MAX_SAFE_INTEGER,
  }), "utf8");
  assert.equal(reader.itemRequests[0]?.maxBytes, REPLY_FRAME_BYTES - envelope, "the reader is asked for the frame less the envelope");
});

void test("an offset past the end or inside a character is refused as an invalid payload", async () => {
  const executor = executorWith({ claude: new OutputReader({ "item-a": "aé" }) });
  const past = await replyTo(executor, itemRequest("past", { offset: 4 }));
  assert.equal(refusalOf(past.reply), "invalid-payload");
  const inside = await replyTo(executor, itemRequest("inside", { offset: 2 }));
  assert.equal(refusalOf(inside.reply), "invalid-payload");
  const atEnd = await replyTo(executor, itemRequest("end", { offset: 3 }));
  assert.deepEqual(atEnd.reply.outcome === "ok" && atEnd.reply.action === "transcript.item.read" ? atEnd.reply.result : atEnd.reply, {
    text: "",
    nextOffset: 3,
    totalBytes: 3,
    last: true,
  });
});

function connectorOn(socket: ReturnType<typeof fakeSocket>, transcript: FleetConnectorOptions["transcript"]): FleetConnector {
  return new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: CREDENTIAL,
    daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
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
    ...(transcript === undefined ? {} : { transcript }),
  });
}

function helloCapabilities(transcript: FleetConnectorOptions["transcript"]): readonly string[] {
  const socket = fakeSocket();
  const connector = connectorOn(socket, transcript);
  try {
    connector.start();
    socket.open();
    const hello = parseConnectorFrame(socket.sent[0] ?? "");
    assert.equal(hello.type, "connector.hello");
    return hello.type === "connector.hello" ? hello.capabilities ?? [] : [];
  } finally {
    void connector.stop();
  }
}

void test("the hello advertises transcript.item.read only while a reader that serves it is registered", () => {
  assert.equal(helloCapabilities(undefined).includes("transcript.item.read"), false);
  const served = helloCapabilities({ readers: { claude: new ListReader([]), codex: new OutputReader({}) } });
  assert.equal(served.includes("transcript.read"), true);
  assert.equal(served.includes("transcript.item.read"), true);
});

// Claude Code sessions, written the way Claude Code writes them: a prompt, a tool call, its result.

type JsonRecord = Record<string, unknown>;

type ClaudeSession = Readonly<{
  claudeHome: string;
  sessionDirectory: string;
  toolResults: string;
  diagnostics: string[];
  reader: ClaudeTranscriptReader;
  write: (records: readonly JsonRecord[]) => Promise<void>;
}>;

async function withClaudeSession(run: (session: ClaudeSession) => Promise<void>): Promise<void> {
  // The macOS temp directory sits behind a symlink; a real home keeps the confinement check the only guard.
  const claudeHome = await realpath(await mkdtemp(join(tmpdir(), "cairn-item-read-")));
  const projectDirectory = join(claudeHome, "projects", "test-project");
  const sessionDirectory = join(projectDirectory, SESSION_ID);
  const toolResults = join(sessionDirectory, "tool-results");
  await mkdir(toolResults, { recursive: true });
  const diagnostics: string[] = [];
  const reader = new ClaudeTranscriptReader({
    openMask: transcriptMask([]),
    claudeHome,
    inlineClipBytes: INLINE_CLIP_BYTES,
    replyFrameBytes: REPLY_FRAME_BYTES,
    onDiagnostic: (line) => diagnostics.push(line),
  });
  const sessionPath = join(projectDirectory, `${SESSION_ID}.jsonl`);
  try {
    await run({
      claudeHome,
      sessionDirectory,
      toolResults,
      diagnostics,
      reader,
      write: async (records) => await writeFile(sessionPath, records.map((record) => `${JSON.stringify(record)}\n`).join("")),
    });
  } finally {
    await rm(claudeHome, { recursive: true, force: true });
  }
}

const TIME = "2026-09-30T02:55:09.428Z";

function toolTurn(toolKey: string, result: JsonRecord | undefined, command = "seq", prompt = `run ${toolKey}`): JsonRecord[] {
  const records: JsonRecord[] = [
    { type: "user", uuid: `${toolKey}-prompt`, parentUuid: null, timestamp: TIME, message: { role: "user", content: prompt } },
    {
      type: "assistant",
      uuid: `${toolKey}-call`,
      parentUuid: `${toolKey}-prompt`,
      timestamp: TIME,
      message: { id: `msg-${toolKey}`, role: "assistant", content: [{ type: "tool_use", id: toolKey, name: "Bash", input: { command } }] },
    },
  ];
  if (result !== undefined) {
    records.push({ type: "user", uuid: `${toolKey}-result`, parentUuid: `${toolKey}-call`, timestamp: TIME, ...result });
  }
  return records;
}

function inlineResult(toolKey: string, text: string): JsonRecord {
  return { message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolKey, content: text }] } };
}

function storedResult(toolKey: string, storedPath: string): JsonRecord {
  return {
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolKey, content: `<persisted-output>\nOutput too large (1MB). Full output saved to: ${storedPath}\n` }] },
    toolUseResult: { persistedOutputPath: storedPath },
  };
}

async function itemsOf(reader: TranscriptReader): Promise<TranscriptItem[]> {
  const page = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 200, signal: new AbortController().signal });
  return page.entries.map((entry) => entry.item).reverse();
}

async function toolItemId(reader: TranscriptReader, toolName = "Bash"): Promise<string> {
  const tool = (await itemsOf(reader)).find((item) => item.kind === "tool" && item.toolName === toolName);
  assert.ok(tool !== undefined, "the session holds the tool call");
  return tool.itemId;
}

void test("a Claude tool call's stored output over 1 MB reads whole in chunks through the executor", async () => {
  await withClaudeSession(async (session) => {
    const storedPath = join(session.toolResults, "toolu_stored.txt");
    await writeFile(storedPath, BODY);
    await session.write(toolTurn("toolu_stored", storedResult("toolu_stored", storedPath)));
    const itemId = await toolItemId(session.reader);
    const read = await readWhole(executorWith({ claude: session.reader }), { itemId });
    assertWholeRead(read, BODY);
  });
});

void test("a Claude tool call's inline output past the clip reads whole in chunks, matching the clip's stated size", async () => {
  await withClaudeSession(async (session) => {
    const inline = BODY.slice(0, 300_000);
    await session.write(toolTurn("toolu_inline", inlineResult("toolu_inline", inline)));
    const tool = (await itemsOf(session.reader)).find((item) => item.kind === "tool");
    assert.ok(tool?.kind === "tool" && tool.clip.clipped, "the page shows the output clipped");
    assert.equal(tool.clip.totalBytes, Buffer.byteLength(inline, "utf8"));
    const read = await readWhole(executorWith({ claude: session.reader }), { itemId: tool.itemId });
    assertWholeRead(read, inline);
  });
});

async function withStoredOutput(output: string, run: (session: ClaudeSession, storedPath: string, itemId: string) => Promise<void>): Promise<void> {
  await withClaudeSession(async (session) => {
    const storedPath = join(session.toolResults, "toolu_stored.txt");
    await writeFile(storedPath, output);
    await session.write(toolTurn("toolu_stored", storedResult("toolu_stored", storedPath)));
    await run(session, storedPath, await toolItemId(session.reader));
  });
}

void test("a stored output read at an offset past its end is refused, not answered as an empty last chunk", async () => {
  await withStoredOutput("row\n".repeat(25), async (session, _storedPath, itemId) => {
    const { reply } = await replyTo(executorWith({ claude: session.reader }), itemRequest("past-end", { itemId, offset: 200 }));
    assert.equal(refusalOf(reply), "invalid-payload");
  });
});

void test("a stored output read at an offset inside a character is refused", async () => {
  await withStoredOutput("é".repeat(40), async (session, _storedPath, itemId) => {
    const { reply } = await replyTo(executorWith({ claude: session.reader }), itemRequest("inside", { itemId, offset: 1 }));
    assert.equal(refusalOf(reply), "invalid-payload");
  });
});

async function storedReadRefusal(storedPath: (session: ClaudeSession) => Promise<string>): Promise<Readonly<{ code: string | undefined; diagnostics: string }>> {
  let outcome: Readonly<{ code: string | undefined; diagnostics: string }> | undefined;
  await withClaudeSession(async (session) => {
    const path = await storedPath(session);
    await session.write(toolTurn("toolu_escape", storedResult("toolu_escape", path)));
    const itemId = await toolItemId(session.reader);
    const { reply } = await replyTo(executorWith({ claude: session.reader }), itemRequest("escape", { itemId }));
    outcome = { code: refusalOf(reply), diagnostics: session.diagnostics.join("\n") };
  });
  assert.ok(outcome !== undefined);
  return outcome;
}

void test("a stored path linked to a sibling subagent transcript inside the session directory is refused", { skip: fileSymlinkSkip }, async () => {
  const outcome = await storedReadRefusal(async (session) => {
    const subagents = join(session.sessionDirectory, "subagents");
    await mkdir(subagents, { recursive: true });
    await writeFile(join(subagents, "agent-a1.jsonl"), "{\"secret\":\"subagent transcript\"}\n");
    const link = join(session.toolResults, "toolu_escape.txt");
    await symlink(join(subagents, "agent-a1.jsonl"), link);
    return link;
  });
  assert.equal(outcome.code, "output-unavailable");
  assert.match(outcome.diagnostics, /refused a stored tool output's full read \(outside the session's tool-results directory\)/u);
  assert.doesNotMatch(outcome.diagnostics, /agent-a1|toolu_escape\.txt/u, "no diagnostic names the path");
});

void test("a stored path whose real path leaves tool-results, by dot-dot or into another session, is refused", async () => {
  const climbing = await storedReadRefusal(async (session) => {
    await writeFile(join(session.claudeHome, "outside.txt"), "secret outside");
    // Built as text: join would normalize the dot-dot segments away before the reader saw them.
    return `${session.toolResults}/../../../../outside.txt`;
  });
  assert.equal(climbing.code, "output-unavailable");
  const otherSession = await storedReadRefusal(async (session) => {
    const other = join(session.claudeHome, "projects", "test-project", "00000000-0000-4000-8000-00000000ef01", "tool-results");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "stored.txt"), "secret outside");
    return join(other, "stored.txt");
  });
  assert.equal(otherSession.code, "output-unavailable");
});

void test("a Claude tool still running, a message, and an unknown item are refused, never answered empty", async () => {
  await withClaudeSession(async (session) => {
    await session.write([
      ...toolTurn("toolu_running", undefined),
      { type: "assistant", uuid: "reply", parentUuid: "toolu_running-call", timestamp: TIME, message: { id: "msg-reply", role: "assistant", content: [{ type: "text", text: "done" }] } },
    ]);
    const items = await itemsOf(session.reader);
    const executor = executorWith({ claude: session.reader });
    const codeFor = async (itemId: string): Promise<string | undefined> => refusalOf((await replyTo(executor, itemRequest(itemId, { itemId }))).reply);
    assert.equal(await codeFor(items.find((item) => item.kind === "tool")?.itemId ?? ""), "output-unavailable");
    assert.equal(await codeFor(items.find((item) => item.kind === "agent")?.itemId ?? ""), "output-unavailable");
    assert.equal(await codeFor("tool-00000000000000000000000000000000"), "not-found");
  });
});

// Codex threads, paged as codex app-server 0.158 pages thread/items/list, newest first.

type VendorEntry = Readonly<{ item: Record<string, unknown>; startedAtMs: number | null; completedAtMs: number | null }>;

class FakeThread {
  public readonly methods: string[] = [];
  public notSupportedYet = false;
  private readonly entries: readonly VendorEntry[];

  public constructor(entries: readonly VendorEntry[]) {
    this.entries = entries;
  }

  public readonly call = (request: CodexAppServerCall): Promise<unknown> => {
    this.methods.push(request.method);
    const params = request.params as Record<string, unknown>;
    if (request.method !== "thread/items/list" || params.sortDirection !== "desc") {
      return Promise.reject(new Error(`the fake thread does not answer ${request.method} ${String(params.sortDirection)}`));
    }
    if (this.notSupportedYet) {
      return Promise.reject(new CodexAppServerError("rpc-error", "codex app-server refused thread/items/list: -32601", -32601));
    }
    const below = typeof params.cursor === "string" ? Number(params.cursor) : this.entries.length;
    const start = Math.max(0, below - (params.limit as number));
    return Promise.resolve({ data: this.entries.slice(start, below).reverse(), nextCursor: start > 0 ? String(start) : null });
  };
}

function commandEntry(id: string, status: "inProgress" | "completed", output: string | null): VendorEntry {
  return {
    item: { type: "commandExecution", id, command: "seq 1 5000", commandActions: [], status, aggregatedOutput: output, exitCode: status === "completed" ? 0 : null },
    startedAtMs: 1_790_737_624_129,
    completedAtMs: status === "completed" ? 1_790_737_644_129 : null,
  };
}

function codexReaderOver(thread: FakeThread, listed = true): CodexTranscriptReader {
  return new CodexTranscriptReader({
    openMask: transcriptMask([]),
    server: { call: thread.call },
    threadListed: () => Promise.resolve(listed),
    onDiagnostic: () => undefined,
    now: () => 0,
  });
}

async function codexItemIds(reader: CodexTranscriptReader): Promise<string[]> {
  const page = await reader.read({ sessionId: THREAD_ID, direction: "before", limit: 200, signal: new AbortController().signal });
  return page.entries.map((entry) => entry.item.itemId).reverse();
}

void test("a Codex command's 1,033,893-character output reads whole in chunks, through thread/items/list alone", async () => {
  const thread = new FakeThread([commandEntry("call_seq", "completed", BODY)]);
  const reader = codexReaderOver(thread);
  const [itemId] = await codexItemIds(reader);
  const read = await readWhole(executorWith({ codex: reader }), { vendor: "codex", sessionId: THREAD_ID, itemId });
  assertWholeRead(read, BODY);
  assert.deepEqual([...new Set(thread.methods)], ["thread/items/list"], "never thread/read with turns");
});

void test("a Codex thread with nothing written yet is not-found, and one a pane lists on an old codex is version-unsupported", async () => {
  const thread = new FakeThread([]);
  thread.notSupportedYet = true;
  const itemId = "cx-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const unlisted = await replyTo(executorWith({ codex: codexReaderOver(thread, false) }), itemRequest("unlisted", { vendor: "codex", sessionId: THREAD_ID, itemId }));
  assert.equal(refusalOf(unlisted.reply), "not-found");
  const listed = await replyTo(executorWith({ codex: codexReaderOver(thread, true) }), itemRequest("listed", { vendor: "codex", sessionId: THREAD_ID, itemId }));
  assert.equal(refusalOf(listed.reply), "reader-version-unsupported");
});

// A made-up key, repeated so that a cut anywhere lands inside one.
const CUT_KEY = `gh${"p_"}${"aB3dE6gH9k".repeat(4).slice(0, 36)}`;
const KEY_LINE = `echo ${`${CUT_KEY} `.repeat(8)}`;
const KEY_PROMPT = `use ${CUT_KEY}\n[cairn-sender: your-lane id=0123456789abcdef]\ngo`;
const KEY_OUTPUT = `${CUT_KEY}\n`.repeat(12_000);
const MASKED_OUTPUT = "‹redacted›\n".repeat(12_000);

void test("no reply of any vendor shows part of a key at the summary, inline or chunk cut", async () => {
  await withClaudeSession(async (session) => {
    const storedPath = join(session.toolResults, "toolu_stored.txt");
    await writeFile(storedPath, KEY_OUTPUT);
    await session.write([
      ...toolTurn("toolu_inline", inlineResult("toolu_inline", KEY_OUTPUT), KEY_LINE, KEY_PROMPT),
      ...toolTurn("toolu_stored", storedResult("toolu_stored", storedPath), KEY_LINE, KEY_PROMPT),
    ]);
    const logs = join(session.claudeHome, "gemini", "brain", SESSION_ID, ".system_generated", "logs");
    await mkdir(logs, { recursive: true });
    await writeFile(join(logs, "transcript_full.jsonl"), [
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: KEY_PROMPT },
      { step_index: 1, type: "PLANNER_RESPONSE", content: KEY_LINE, tool_calls: [{ name: "run_command", args: { CommandLine: KEY_LINE } }] },
      { step_index: 2, type: "GENERIC", content: KEY_OUTPUT },
    ].map((record) => `${JSON.stringify(record)}\n`).join(""));
    const codex = codexReaderOver(new FakeThread([
      finishedEntry({ type: "userMessage", id: "prompt", content: [{ type: "text", text: KEY_PROMPT }] }),
      finishedEntry({ type: "agentMessage", id: "reply", text: KEY_LINE }),
      finishedEntry({ ...commandEntry("call_key", "completed", KEY_OUTPUT).item, command: KEY_LINE }),
    ]));
    const gemini = new GeminiTranscriptReader({
      geminiHome: join(session.claudeHome, "gemini"), inlineClipBytes: INLINE_CLIP_BYTES, onDiagnostic: () => undefined, openMask: transcriptMask([]),
    });
    const executor = executorWith({ claude: session.reader, codex, gemini }, [], 90_000);
    for (const [vendor, sessionId, toolCount] of [["claude", SESSION_ID, 2], ["codex", THREAD_ID, 1], ["gemini", SESSION_ID, 1]] as const) {
      const page = await replyTo(executor, { ...itemRequest(vendor, {}), action: "transcript.read", payload: { sessionId, vendor, direction: "before", limit: 50 } });
      assert.ok(page.reply.outcome === "ok" && page.reply.action === "transcript.read", vendor);
      for (let start = 0; start + 8 <= CUT_KEY.length; start += 1) {
        assert.equal(page.text.includes(CUT_KEY.slice(start, start + 8)), false, `${vendor}: characters ${String(start)} on`);
      }
      const { items } = page.reply.result;
      const prompt = items.find((item) => item.kind === "you");
      assert.ok(prompt?.kind === "you", vendor);
      assert.equal(prompt.text, KEY_PROMPT.replace(CUT_KEY, "‹redacted›"), vendor);
      assert.equal(prompt.sentIds?.[0]?.offset, prompt.text.indexOf("cairn-sender:"), `${vendor}: the sender offset counts masked text`);
      const tools = items.filter((item) => item.kind === "tool");
      assert.equal(tools.length, toolCount, vendor);
      for (const tool of tools) {
        assert.deepEqual(tool.clip.clipped && tool.clip.totalBytes, Buffer.byteLength(MASKED_OUTPUT), vendor);
        const read = await readWhole(executor, { vendor, sessionId, itemId: tool.itemId });
        assert.ok(read.text === MASKED_OUTPUT && read.frames.length > 1, `${vendor}: the chunks join to the masked whole`);
        assert.equal(read.totalBytes, Buffer.byteLength(MASKED_OUTPUT), vendor);
      }
    }
  });
});

function finishedEntry(item: Record<string, unknown>): VendorEntry {
  return { item, startedAtMs: 1_790_737_624_129, completedAtMs: 1_790_737_644_129 };
}

async function codexItemReadOutcome(entry: VendorEntry): Promise<ConnectorActionReplyFrame> {
  const reader = codexReaderOver(new FakeThread([entry]));
  const [itemId] = await codexItemIds(reader);
  return (await replyTo(executorWith({ codex: reader }), itemRequest("codex-absent", { vendor: "codex", sessionId: THREAD_ID, itemId }))).reply;
}

void test("a finished Codex command whose output is the empty string answers one empty last chunk", async () => {
  const reply = await codexItemReadOutcome(finishedEntry({ type: "commandExecution", id: "call_e", command: "true", commandActions: [], status: "completed", aggregatedOutput: "", exitCode: 0 }));
  assert.deepEqual(reply.outcome === "ok" && reply.action === "transcript.item.read" ? reply.result : reply, { text: "", nextOffset: 0, totalBytes: 0, last: true });
});
