#!/usr/bin/env node

import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_TOKEN_SUBPROTOCOL_PREFIX,
  SIDECAR_WEBSOCKET_PATH,
  type CorpusListMessage,
  type CorpusPrefixesMessage,
  type ServerMessage,
} from "@cairn/contract";
import { configSchema, type CairnConfigInput } from "@cairn/contract/config";
import WebSocket, { type RawData } from "ws";
import { runClientHello } from "../src/handshake/hello.ts";

const ALLOWED_ORIGIN = "https://127.0.0.1";
const AUTH_TOKEN = "corpus-smoke-token-20260914";
const NODE_ID = "corpus-smoke-node";
const INBOX_MARKER = "PRIVATE-INBOX-MARKER";
const sidecarBinary = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "bin.js");

type Frame = Readonly<{
  raw: string;
  message: ServerMessage;
}>;

async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const port = address.port;
  await closeServer(server);
  return port;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.close((error?: Error) => error === undefined ? resolvePromise() : rejectPromise(error));
  });
}

async function createAuthoringFolder(temporaryDirectory: string): Promise<string> {
  const authoringRoot = join(temporaryDirectory, "authoring");
  await mkdir(join(authoringRoot, "docs"), { recursive: true });
  await mkdir(join(authoringRoot, "_inbox"), { recursive: true });
  await writeFile(join(authoringRoot, "docs", "readme.md"), "# First version\n\nWritten on the host.\n", "utf8");
  await writeFile(join(authoringRoot, "_inbox", "private.md"), `${INBOX_MARKER}\n`, "utf8");
  await mkdir(join(authoringRoot, "notes", "deep"), { recursive: true });
  for (const relativePath of ["notes/one.md", "notes/two.md", "notes/deep/three.md", "top.md"]) {
    await writeFile(join(authoringRoot, relativePath), `# ${relativePath}\n`, "utf8");
  }
  return authoringRoot;
}

// The oracle: every Markdown file under the folder outside _inbox, walked with readdir, not the reader.
async function folderDocuments(authoringRoot: string): Promise<string[]> {
  const entries = await readdir(authoringRoot, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => relative(authoringRoot, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .filter((relativePath) => !relativePath.startsWith("_inbox/"))
    .toSorted();
}

async function listAllPages(socket: WebSocket, type: CorpusListMessage["type"] | CorpusPrefixesMessage["type"], limit: number): Promise<ServerMessage[]> {
  const pages: ServerMessage[] = [];
  let cursor: string | null = null;
  do {
    const startedAt = Date.now();
    const frame = await request(socket, {
      type, requestId: `${type}-${String(pages.length)}`, nodeId: NODE_ID, limit, ...(cursor === null ? {} : { cursor }),
    });
    const page = frame.message;
    assert.ok(page.type === "corpus.listing" || page.type === "corpus.prefixListing", frame.raw);
    assert.equal(page.source, "host-folder");
    assert.ok(Date.parse(page.readAt) >= startedAt && Date.parse(page.readAt) <= Date.now(), `readAt ${page.readAt} outside the request`);
    assert.equal(/"(snapshot|freshness)"/u.test(frame.raw), false);
    pages.push(page);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return pages;
}

async function checkListings(port: number, socket: WebSocket, authoringRoot: string): Promise<void> {
  const expected = await folderDocuments(authoringRoot);
  const listed = (await listAllPages(socket, "corpus.list", 2))
    .flatMap((page) => (page.type === "corpus.listing" ? page.documents.map((document) => document.relativePath) : []));
  assert.deepEqual(listed.toSorted(), expected);
  const prefixPages = await listAllPages(socket, "corpus.prefixes", 500);
  const counts = Object.fromEntries(prefixPages.flatMap((page) => (page.type === "corpus.prefixListing"
    ? page.prefixes.filter((prefix) => prefix.countComplete).map((prefix) => [prefix.relativePath, prefix.documentCount] as const)
    : [])));
  const lastPrefixPage = prefixPages.at(-1);
  const expectedCounts = Object.fromEntries(["docs", "notes"].map((prefix) => [prefix, expected.filter((path) => path.startsWith(`${prefix}/`)).length]));
  assert.deepEqual(
    { counts, direct: lastPrefixPage?.type === "corpus.prefixListing" ? lastPrefixPage.directDocumentCount : -1 },
    { counts: expectedCounts, direct: expected.filter((path) => !path.includes("/")).length },
  );
  process.stdout.write(`listing matches the folder walk: ${String(listed.length)} documents in ${String(Math.ceil(listed.length / 2))} pages; prefixes ${JSON.stringify(counts)}\n`);

  // A folder replaced between pages refuses the cursor; restored, the same cursor is gone, not resumed.
  const first = await request(socket, { type: "corpus.list", requestId: "move-first", nodeId: NODE_ID, limit: 1 });
  const cursor = first.message.type === "corpus.listing" ? first.message.nextCursor : null;
  assert.ok(cursor !== null, first.raw);
  await rename(authoringRoot, `${authoringRoot}-moved`);
  await mkdir(authoringRoot);
  const afterMove = await request(socket, { type: "corpus.list", requestId: "move-next", nodeId: NODE_ID, limit: 1, cursor });
  await rm(authoringRoot, { recursive: true });
  await rename(`${authoringRoot}-moved`, authoringRoot);
  const afterRestore = await request(socket, { type: "corpus.list", requestId: "move-restored", nodeId: NODE_ID, limit: 1, cursor });
  assert.deepEqual([afterMove.message, afterRestore.message].map((message) => ("message" in message ? message.message : message.type)), [
    "corpus folder changed during the listing",
    "corpus traversal unknown-cursor",
  ]);

  const olderSocket = await openBrowserSocket(port);
  try {
    await runClientHello(olderSocket, {
      requestId: "older-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: 38 },
      capabilities: [],
      timeoutMilliseconds: 2_000,
    });
    const older = await request(olderSocket, { type: "corpus.list", requestId: "older-list", nodeId: NODE_ID, limit: 10 });
    assert.equal("message" in older.message ? older.message.message : older.raw, "corpus.list needs browser protocol 39");
  } finally {
    await closeBrowserSocket(olderSocket);
  }
}

// The corpus writer's own sequence (stage-live.ts): a private temp file, fsync, then rename over the target.
async function replaceByRename(targetPath: string, content: string): Promise<void> {
  const stagedPath = join(dirname(targetPath), ".smoke-replacement.tmp");
  const handle = await open(stagedPath, "wx");
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(stagedPath, targetPath);
}

function configInput(
  temporaryDirectory: string,
  authoringRoot: string,
  stateFeedSocketPath: string,
  port: number,
): CairnConfigInput {
  return {
    sidecar: {
      bindHost: "127.0.0.1",
      port,
      helloTimeoutMilliseconds: 1_000,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: AUTH_TOKEN,
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: `unix://${stateFeedSocketPath}`,
      nodeId: NODE_ID,
    },
    lease: { ttlMilliseconds: 30_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 15_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 2_000,
      maxReplyFrameBytes: 65_536,
      deliveryTimeoutMilliseconds: 30_000,
      pollIntervalMilliseconds: 250,
      observationLines: 40,
    },
    spawn: {
      startTimeoutMilliseconds: 60_000,
      readinessTimeoutMilliseconds: 30_000,
      daemonCallTimeoutMilliseconds: 10_000,
    },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: {
      heartbeatSilenceMilliseconds: 15_000,
      heartbeatIntervalMilliseconds: 5_000,
    },
    corpus: { canonicalNodeId: NODE_ID, authoringRoot },
    paths: {
      sessionRoot: join(temporaryDirectory, "sessions"),
      corpusRoot: join(temporaryDirectory, "member-corpus-root"),
      spawnRoot: join(temporaryDirectory, "spawn"),
    },
    tunnel: { name: "corpus-smoke" },
  };
}

async function writeConfigHome(
  temporaryDirectory: string,
  configInputValue: CairnConfigInput,
): Promise<string> {
  const configHome = join(temporaryDirectory, "config-home");
  await mkdir(join(configHome, "cairn"), { recursive: true });
  await writeFile(
    join(configHome, "cairn", "config.json"),
    JSON.stringify(configInputValue),
    { encoding: "utf8", mode: 0o600 },
  );
  return configHome;
}

function frameText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

async function request(socket: WebSocket, message: Readonly<Record<string, string | number> & { requestId: string }>): Promise<Frame> {
  const reply = waitForFrame(socket, message.requestId);
  socket.send(JSON.stringify(message));
  const frame = await reply;
  const shown = frame.raw.length > 300 ? `${frame.raw.slice(0, 300)}... (${String(frame.raw.length)} characters)` : frame.raw;
  process.stdout.write(`${String(message.type)} ${message.requestId} -> ${shown}\n`);
  return frame;
}

async function waitForFrame(socket: WebSocket, requestId: string): Promise<Frame> {
  return await new Promise<Frame>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      socket.off("message", handleMessage);
      rejectPromise(new Error(`timed out waiting for ${requestId}`));
    }, 5_000);
    const handleMessage = (data: RawData): void => {
      const raw = frameText(data);
      const message = JSON.parse(raw) as ServerMessage;
      if (!("requestId" in message) || message.requestId !== requestId) return;
      clearTimeout(timer);
      socket.off("message", handleMessage);
      resolvePromise({ raw, message });
    };
    socket.on("message", handleMessage);
  });
}

async function openBrowserSocket(port: number): Promise<WebSocket> {
  const webSocketUrl = new URL(SIDECAR_WEBSOCKET_PATH, "ws://127.0.0.1");
  webSocketUrl.port = String(port);
  const credentialProtocol = `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${Buffer.from(AUTH_TOKEN, "utf8").toString("base64url")}`;
  const deadline = Date.now() + 5_000;
  let lastError: unknown = new Error("sidecar did not accept a WebSocket connection");
  while (Date.now() < deadline) {
    const socket = new WebSocket(
      webSocketUrl,
      [SIDECAR_AUTH_SUBPROTOCOL, credentialProtocol],
      { origin: ALLOWED_ORIGIN },
    );
    try {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => rejectPromise(new Error("WebSocket open timed out")), 250);
        socket.once("open", () => {
          clearTimeout(timer);
          resolvePromise();
        });
        socket.once("error", (error: Error) => {
          clearTimeout(timer);
          rejectPromise(error);
        });
      });
      return socket;
    } catch (error: unknown) {
      lastError = error;
      socket.close();
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 50));
    }
  }
  throw new Error(`could not open browser WebSocket: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function readDocument(socket: WebSocket, requestId: string, authoringRoot: string): Promise<string> {
  const readStartedAt = Date.now();
  const frame = await request(socket, { type: "corpus.read", requestId, nodeId: NODE_ID, relativePath: "docs/readme.md" });
  const readFinishedAt = Date.now();
  assert.equal(frame.message.type, "corpus.document");
  if (frame.message.type !== "corpus.document") throw new Error("expected a document");
  assert.equal(frame.message.content, await readFile(join(authoringRoot, "docs", "readme.md"), "utf8"));
  assert.equal(frame.message.source, "host-folder");
  const readAt = Date.parse(frame.message.readAt);
  assert.ok(readAt >= readStartedAt && readAt <= readFinishedAt, `readAt ${frame.message.readAt} outside the request`);
  assert.equal(/"(snapshot|freshness)"/u.test(frame.raw), false);
  return frame.message.content;
}

async function closeBrowserSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolvePromise) => {
    socket.once("close", () => resolvePromise());
    socket.close();
  });
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolvePromise) => {
    const checkExit = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolvePromise();
        return;
      }
      child.once("exit", () => resolvePromise());
    };
    checkExit();
  });
}

async function main(): Promise<void> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-corpus-smoke-"));
  let child: ChildProcess | undefined;
  const childOutput: string[] = [];
  let socket: WebSocket | undefined;
  try {
    const authoringRoot = await createAuthoringFolder(temporaryDirectory);
    const port = await reservePort();
    const stateFeedSocketPath = join(temporaryDirectory, "unused-feed.sock");
    const configInputValue = configInput(temporaryDirectory, authoringRoot, stateFeedSocketPath, port);
    configSchema.parse(configInputValue);
    const configHome = await writeConfigHome(temporaryDirectory, configInputValue);
    child = spawn(process.execPath, [sidecarBinary], {
      env: { ...process.env, XDG_CONFIG_HOME: configHome },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout?.on("data", (chunk: Buffer | string) => childOutput.push(chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer | string) => childOutput.push(chunk.toString()));
    socket = await openBrowserSocket(port);
    await runClientHello(socket, {
      requestId: "corpus-smoke-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      timeoutMilliseconds: 2_000,
    });
    const firstContent = await readDocument(socket, "read-first", authoringRoot);
    const replacement = `# Second version\n\n${"Replaced by rename.\n".repeat(4_000)}`;
    await replaceByRename(join(authoringRoot, "docs", "readme.md"), replacement);
    const secondContent = await readDocument(socket, "read-after-replace", authoringRoot);
    assert.notEqual(firstContent, secondContent);
    assert.equal(secondContent, replacement);
    process.stdout.write(`whole replacement read: ${String(Buffer.byteLength(secondContent))} bytes, matches the file\n`);

    const statusFrame = await request(socket, { type: "corpus.status", requestId: "status", nodeId: NODE_ID });
    assert.deepEqual(Object.keys(statusFrame.message).toSorted(), ["readAt", "requestId", "source", "type"]);

    const inboxFrame = await request(socket, { type: "corpus.read", requestId: "inbox", nodeId: NODE_ID, relativePath: "_inbox/private.md" });
    const foreignFrame = await request(socket, { type: "corpus.read", requestId: "foreign", nodeId: "another-node", relativePath: "docs/readme.md" });
    assert.deepEqual([inboxFrame.message.type, "code" in inboxFrame.message ? inboxFrame.message.code : undefined], ["error", "not-found"]);
    assert.deepEqual([foreignFrame.message.type, "code" in foreignFrame.message ? foreignFrame.message.code : undefined], ["error", "machine-not-local"]);
    assert.equal(inboxFrame.raw.includes(INBOX_MARKER) || foreignFrame.raw.includes("Replaced by rename"), false);
    await checkListings(port, socket, authoringRoot);
    await closeBrowserSocket(socket);
    socket = undefined;
    await stopProcess(child);
    child = undefined;
  } finally {
    if (childOutput.length > 0) process.stderr.write(childOutput.join(""));
    if (socket !== undefined) await closeBrowserSocket(socket);
    if (child !== undefined) await stopProcess(child);
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
