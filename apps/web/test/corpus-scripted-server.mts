import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import type {Server} from "node:http";
import {createRequire} from "node:module";
import type {AddressInfo} from "node:net";
import {tmpdir} from "node:os";
import {resolve} from "node:path";

import {
  NO_CORPUS_CONFIGURED_MESSAGE,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
} from "@cairn/contract";
import {corpusInboxCapturedFrames} from "../src/features/corpus/inbox-captured-frames.ts";
import {runCommand} from "./support/smoke-runtime.mts";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const sidecarRequire = createRequire(resolve(repositoryRoot, "packages/sidecar/package.json"));
const wsExports = sidecarRequire("ws") as WebSocketExports;
const materializedAt = "2026-09-21T12:00:00.000Z";
const nodeId = "corpus-scripted-browser";
/** The machine a connection's hello names unless a test moves it. */
export const corpusScriptedHostNodeId = nodeId;
const folderRead = {source: "host-folder", readAt: "2026-11-12T16:00:00.000Z"} as const;
const pageSize = 500;
const cursors = [
  `c1_${"A".repeat(32)}`,
  `c1_${"B".repeat(32)}`,
  `c1_${"C".repeat(32)}`,
] as const;

export const corpusScriptedDocumentCount = 2_000;
export const corpusScriptedDocuments = Array.from(
  {length: corpusScriptedDocumentCount},
  (_unused, documentIndex) => ({
    relativePath: `directory/document-${String(documentIndex).padStart(4, "0")}.md`,
    title: `Document ${String(documentIndex).padStart(4, "0")}`,
    kind: "guide",
    modifiedAt: materializedAt,
  }),
);

export interface CorpusScriptedSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(eventName: "message" | "close", listener: (data?: unknown) => void): void;
}

export interface CorpusScriptedServer {
  address(): AddressInfo | string | null;
  on(
    eventName: "connection" | "listening",
    listener: (socket: CorpusScriptedSocket) => void,
  ): void;
  close(callback: (error?: Error | null) => void): void;
}

interface WebSocketExports {
  WebSocketServer: new (options: {
    host: string;
    port: number;
    handleProtocols: (protocols: Set<string>) => string | false;
  } | {server: Server; path: string}) => CorpusScriptedServer;
}

type HeldRead = Readonly<{
  socket: CorpusScriptedSocket;
  request: Readonly<Record<string, unknown>>;
}>;

type HeldReply = Readonly<{
  socket: CorpusScriptedSocket;
  frame: Readonly<Record<string, unknown>>;
}>;

/**
 * The canonical machine's inbox, replayed from frames captured off a real sidecar run. Each reply
 * list is consumed in order. Named replies are keys of corpusInboxCapturedFrames.
 */
export type CorpusScriptedInbox = {
  offered: boolean;
  /** False makes the host answer every corpus read with no-corpus, as a sidecar with no corpus configured does. */
  corpusConfigured: boolean;
  /** The machines whose feed advertises the inbox, sent in this order. */
  advertisingNodeIds: string[];
  listing: string;
  /** Listings past this many are held unanswered. */
  answeredListings: number;
  /** When a promote arrives, a held listing is answered with this frame before the promote's reply. */
  listingBeforePromoteReply?: string;
  promoteReplies: Array<string | Readonly<Record<string, unknown>>>;
  discardReplies: Array<string | Readonly<Record<string, unknown>>>;
  readonly requests: Array<Readonly<Record<string, unknown>>>;
  readonly heldListingIds: string[];
};

const capturedCanonicalNodeId = "mac";

/** A captured feed status, re-addressed to another machine. */
export function corpusScriptedFeedStatus(nodeId: string, advertises: boolean): Record<string, unknown> {
  const canonicalFeed = corpusInboxCapturedFrames.feedStatus;
  return advertises
    ? {...canonicalFeed, nodeId}
    : {...canonicalFeed, nodeId, actionCapabilities: []};
}

/** Sends one frame to every open browser socket, the way the sidecar pushes feed changes. */
export function pushCorpusScriptedFrame(state: CorpusScriptedState, frame: Readonly<Record<string, unknown>>): void {
  for (const socket of state.sockets) send(socket, frame);
}

/** Drops every browser connection, as a sidecar restart would. */
export function dropCorpusScriptedConnections(state: CorpusScriptedState): void {
  for (const socket of state.sockets) socket.close(1012, "scripted restart");
}

export function createCorpusScriptedInbox(
  script: Partial<Omit<CorpusScriptedInbox, "requests">> = {},
): CorpusScriptedInbox {
  return {
    offered: script.offered ?? true,
    corpusConfigured: script.corpusConfigured ?? true,
    advertisingNodeIds: [...(script.advertisingNodeIds ?? [capturedCanonicalNodeId])],
    listing: script.listing ?? "listing",
    answeredListings: script.answeredListings ?? Number.POSITIVE_INFINITY,
    ...(script.listingBeforePromoteReply === undefined
      ? {}
      : {listingBeforePromoteReply: script.listingBeforePromoteReply}),
    promoteReplies: [...(script.promoteReplies ?? [])],
    discardReplies: [...(script.discardReplies ?? [])],
    requests: [],
    heldListingIds: [],
  };
}

export type CorpusScriptedState = {
  inbox?: CorpusScriptedInbox;
  sockets: Set<CorpusScriptedSocket>;
  helloRequests: number;
  bodyMode: "hold" | "paced";
  heldReads: HeldRead[];
  bodyReplies: number;
  bodyReplyLimit: number;
  bodyReadRequests: number;
  nextBodyReplyAt: number;
  rootListingRequests: number;
  /** "hold" parks every listing request until releaseCorpusScriptedListings. */
  listingMode: "answer" | "hold";
  /** Answers a root listing with every document in one page, so it settles in a single reply. */
  singlePageListing: boolean;
  /** Lists only this many of the scripted documents, for a corpus small enough to index in one slice. */
  documentLimit: number;
  /** Root corpus.list requests on arrival, counted before any hold or no-corpus answer. */
  rootListingArrivals: number;
  heldListings: HeldRead[];
  /** Every corpus.read path, in the order the browser requested. */
  readRequestPaths: string[];
  openedDocuments: string[];
  timers: Set<ReturnType<typeof setTimeout>>;
  /** No-corpus replies to these request types are held, as a slow sidecar would leave them in flight. */
  holdNoCorpusReplies: Set<string>;
  heldNoCorpusReplies: HeldReply[];
  /** A request of this type first receives every held reply, so the browser reads them before its answer. */
  releaseHeldBefore: string | undefined;
  lateRepliesDelivered: number;
  /** Every request type, in arrival order across connections. */
  requestTypes: string[];
  /** The machine each new connection's hello names, so a reconnect can land on another host; undefined names none. */
  helloNodeId: string | undefined;
  /** Every hello is refused as a bad credential, as a sidecar would after a token rotation. */
  refuseHello: boolean;
  /** Hellos stay unanswered until releaseCorpusScriptedHellos, simulating a slow sidecar. */
  holdHello: boolean;
  heldHellos: HeldRead[];
  readonly bodyDelayMilliseconds: number;
  bodyContent: (relativePath: string, bodyReplyNumber: number) => string;
};

export type CorpusScriptedBuild = Readonly<{
  outputDirectory: string;
  cleanup: () => Promise<void>;
}>;

export async function buildCorpusScriptedWebApp(
  repositoryRoot: string,
  suiteName: string,
  sidecarUrl: string,
): Promise<CorpusScriptedBuild> {
  const outputDirectory = await mkdtemp(resolve(tmpdir(), `cairn-${suiteName}-`));
  try {
    await runCommand(
      "pnpm",
      [
        "--filter",
        "@cairn/web",
        "exec",
        "vite",
        "build",
        "--outDir",
        outputDirectory,
        "--emptyOutDir",
      ],
      repositoryRoot,
      {VITE_CAIRN_SIDECAR_URL: sidecarUrl},
    );
  } catch (error: unknown) {
    await rm(outputDirectory, {recursive: true, force: true});
    throw error;
  }
  process.stdout.write(`corpus scripted build ${suiteName}=${outputDirectory}\n`);
  return {
    outputDirectory,
    cleanup: async () => rm(outputDirectory, {recursive: true, force: true}),
  };
}

export function createCorpusScriptedState(
  bodyDelayMilliseconds: number,
  bodyContent: (relativePath: string, bodyReplyNumber: number) => string = (
    relativePath,
    bodyReplyNumber,
  ) => `# ${relativePath}\n\nBody ${String(bodyReplyNumber)}.`,
): CorpusScriptedState {
  return {
    sockets: new Set(),
    helloRequests: 0,
    bodyMode: "hold",
    heldReads: [],
    bodyReplies: 0,
    bodyReplyLimit: 0,
    bodyReadRequests: 0,
    nextBodyReplyAt: 0,
    rootListingRequests: 0,
    listingMode: "answer",
    singlePageListing: false,
    documentLimit: corpusScriptedDocumentCount,
    rootListingArrivals: 0,
    heldListings: [],
    readRequestPaths: [],
    openedDocuments: [],
    timers: new Set(),
    holdNoCorpusReplies: new Set(),
    heldNoCorpusReplies: [],
    releaseHeldBefore: undefined,
    lateRepliesDelivered: 0,
    requestTypes: [],
    helloNodeId: nodeId,
    refuseHello: false,
    holdHello: false,
    heldHellos: [],
    bodyDelayMilliseconds,
    bodyContent,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function send(
  socket: CorpusScriptedSocket,
  message: Readonly<Record<string, unknown>>,
): void {
  socket.send(JSON.stringify(message));
}

function pageIndexFor(cursor: unknown): number {
  if (cursor === undefined) return 0;
  const cursorIndex = cursors.indexOf(cursor as (typeof cursors)[number]);
  if (cursorIndex < 0) throw new Error(`unexpected cursor: ${JSON.stringify(cursor)}`);
  return cursorIndex + 1;
}

function handleListing(
  socket: CorpusScriptedSocket,
  request: Readonly<Record<string, unknown>>,
  state: CorpusScriptedState,
): void {
  const pageIndex = pageIndexFor(request.cursor);
  if (pageIndex === 0) state.rootListingRequests += 1;
  const firstDocumentIndex = pageIndex * pageSize;
  const listedDocuments = corpusScriptedDocuments.slice(0, state.documentLimit);
  const lastPage = state.singlePageListing || firstDocumentIndex + pageSize >= listedDocuments.length;
  const pageDocuments = state.singlePageListing
    ? listedDocuments
    : listedDocuments.slice(firstDocumentIndex, firstDocumentIndex + pageSize);
  const nextCursor = lastPage ? null : cursors[pageIndex] ?? null;
  send(socket, {
    type: "corpus.listing",
    requestId: request.requestId,
    prefix: "",
    ...(request.cursor === undefined ? {} : {cursor: request.cursor}),
    nextCursor,
    documents: pageDocuments,
    truncated: nextCursor !== null,
    ...folderRead,
  });
}

function sendBody(
  socket: CorpusScriptedSocket,
  request: Readonly<Record<string, unknown>>,
  state: CorpusScriptedState,
): void {
  if (state.bodyReplies >= state.bodyReplyLimit) return;
  assert.equal(typeof request.relativePath, "string");
  const relativePath = request.relativePath as string;
  state.bodyReplies += 1;
  state.openedDocuments.push(relativePath);
  send(socket, {
    type: "corpus.document",
    requestId: request.requestId,
    relativePath,
    content: state.bodyContent(relativePath, state.bodyReplies),
    ...folderRead,
  });
}

function scheduleBody(
  socket: CorpusScriptedSocket,
  request: Readonly<Record<string, unknown>>,
  state: CorpusScriptedState,
): void {
  if (state.bodyReplies >= state.bodyReplyLimit) return;
  state.nextBodyReplyAt = Math.max(Date.now(), state.nextBodyReplyAt)
    + state.bodyDelayMilliseconds;
  const delay = Math.max(0, state.nextBodyReplyAt - Date.now());
  const timer = setTimeout(() => {
    state.timers.delete(timer);
    if (!state.sockets.has(socket)) return;
    sendBody(socket, request, state);
  }, delay);
  state.timers.add(timer);
}

export function releaseCorpusScriptedListings(state: CorpusScriptedState): void {
  state.listingMode = "answer";
  for (const heldListing of state.heldListings.splice(0)) {
    handleListing(heldListing.socket, heldListing.request, state);
  }
}

/** Answers held requests with this error, as a sidecar whose snapshot went missing would; listings stay held for "reads". */
export function failCorpusScriptedHeldReads(
  state: CorpusScriptedState,
  held: "reads" | "listings and reads",
  code: string,
  message: string,
): void {
  const failing = held === "reads" ? state.heldReads.splice(0) : [...state.heldListings.splice(0), ...state.heldReads.splice(0)];
  if (held === "listings and reads") state.listingMode = "answer";
  for (const heldRead of failing) send(heldRead.socket, {type: "error", requestId: heldRead.request.requestId, code, message});
}

export function beginPacedBodies(state: CorpusScriptedState): void {
  state.bodyMode = "paced";
  state.nextBodyReplyAt = Date.now();
  const heldReads = state.heldReads.splice(0);
  for (const heldRead of heldReads) {
    scheduleBody(heldRead.socket, heldRead.request, state);
  }
}

function sendCaptured(
  socket: CorpusScriptedSocket,
  frameName: string | Readonly<Record<string, unknown>> | undefined,
  requestId: string | undefined,
): void {
  if (frameName === undefined) throw new Error("the inbox script ran out of replies");
  if (typeof frameName !== "string") {
    send(socket, {...frameName, requestId});
    return;
  }
  const frame = corpusInboxCapturedFrames[frameName];
  if (frame === undefined) throw new Error(`no captured frame named ${frameName}`);
  send(socket, {...frame, requestId});
}

const NO_CORPUS_REQUEST_TYPES = new Set(["corpus.status", "corpus.list", "corpus.prefixes", "corpus.read"]);

// A sidecar with no corpus configured answers every corpus read this way.
function scriptedNoCorpusReply(state: CorpusScriptedState, type: string, requestId: unknown): Record<string, unknown> | undefined {
  if (state.inbox?.corpusConfigured !== false || !NO_CORPUS_REQUEST_TYPES.has(type)) return undefined;
  return {type: "error", requestId, code: "no-corpus", message: NO_CORPUS_CONFIGURED_MESSAGE};
}

function deliverHeldReplies(socket: CorpusScriptedSocket, state: CorpusScriptedState): void {
  for (const heldReply of state.heldNoCorpusReplies.splice(0)) {
    send(socket, heldReply.frame);
    state.lateRepliesDelivered += 1;
  }
}

/** Sends every held reply on its own connection, as a sidecar that was only slow would. */
export function deliverCorpusScriptedHeldReplies(state: CorpusScriptedState): void {
  state.holdNoCorpusReplies = new Set();
  for (const heldReply of state.heldNoCorpusReplies.splice(0)) send(heldReply.socket, heldReply.frame);
}

function answeredNoCorpus(socket: CorpusScriptedSocket, state: CorpusScriptedState, type: string, requestId: unknown): boolean {
  const noCorpusReply = scriptedNoCorpusReply(state, type, requestId);
  if (noCorpusReply === undefined) return false;
  if (state.holdNoCorpusReplies.has(type)) state.heldNoCorpusReplies.push({socket, frame: noCorpusReply});
  else send(socket, noCorpusReply);
  return true;
}

function handleInboxRequest(
  socket: CorpusScriptedSocket,
  request: Readonly<Record<string, unknown>>,
  inbox: CorpusScriptedInbox,
): void {
  inbox.requests.push(request);
  const requestId = typeof request.requestId === "string" ? request.requestId : undefined;
  if (request.type === "corpus.inbox") {
    const listingCount = inbox.requests.filter((earlier) => earlier.type === "corpus.inbox").length;
    if (listingCount > inbox.answeredListings && requestId !== undefined) inbox.heldListingIds.push(requestId);
    else sendCaptured(socket, inbox.listing, requestId);
  }
  if (request.type === "corpus.promote") {
    const heldListingId = inbox.heldListingIds.shift();
    if (heldListingId !== undefined && inbox.listingBeforePromoteReply !== undefined) {
      sendCaptured(socket, inbox.listingBeforePromoteReply, heldListingId);
    }
    sendCaptured(socket, inbox.promoteReplies.shift(), requestId);
  }
  if (request.type === "corpus.discard") sendCaptured(socket, inbox.discardReplies.shift(), requestId);
}

/** Answers every held hello and stops holding new ones. */
export function releaseCorpusScriptedHellos(state: CorpusScriptedState): void {
  state.holdHello = false;
  for (const heldHello of state.heldHellos.splice(0)) {
    const requestId = typeof heldHello.request.requestId === "string" ? heldHello.request.requestId : undefined;
    answerHello(heldHello.socket, requestId, state);
  }
}

function receiveHello(socket: CorpusScriptedSocket, request: Readonly<Record<string, unknown>>, state: CorpusScriptedState): void {
  state.helloRequests += 1;
  if (state.holdHello) state.heldHellos.push({socket, request});
  else answerHello(socket, typeof request.requestId === "string" ? request.requestId : undefined, state);
}

function answerHello(socket: CorpusScriptedSocket, requestId: string | undefined, state: CorpusScriptedState): void {
  if (state.refuseHello) {
    send(socket, {type: "error", requestId, code: "unauthorized", message: "the scripted sidecar refused this credential"});
    return;
  }
  send(socket, {
    type: "hello.ack",
    requestId,
    protocolVersion: PROTOCOL_VERSION_MAX,
    protocolVersions: {min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX},
    capabilities: [],
    ...(state.helloNodeId === undefined ? {} : {nodeId: state.helloNodeId}),
    ownerId: "owner-corpus-scripted",
  });
}

function countRootListing(state: CorpusScriptedState, request: Readonly<Record<string, unknown>>): void {
  if (request.type === "corpus.list" && request.cursor === undefined) state.rootListingArrivals += 1;
}

function handleRequest(
  socket: CorpusScriptedSocket,
  rawData: unknown,
  state: CorpusScriptedState,
): void {
  const requestValue: unknown = JSON.parse(String(rawData));
  if (!isRecord(requestValue) || typeof requestValue.type !== "string") return;
  const requestId = typeof requestValue.requestId === "string"
    ? requestValue.requestId
    : undefined;
  state.requestTypes.push(requestValue.type);
  countRootListing(state, requestValue);
  if (requestValue.type === state.releaseHeldBefore) deliverHeldReplies(socket, state);
  if (answeredNoCorpus(socket, state, requestValue.type, requestId)) return;
  switch (requestValue.type) {
    case "hello":
      receiveHello(socket, requestValue, state);
      break;
    case "agent.feed.subscribe":
      send(socket, {
        type: "agent.feed.status",
        requestId,
        nodeId: state.helloNodeId ?? nodeId,
        status: "feed-available",
        actionCapabilities: [],
      });
      if (state.inbox !== undefined) {
        for (const advertisingNodeId of state.inbox.advertisingNodeIds) {
          send(socket, {...corpusScriptedFeedStatus(advertisingNodeId, state.inbox.offered), requestId});
        }
      }
      break;
    case "corpus.inbox":
    case "corpus.promote":
    case "corpus.discard":
      if (state.inbox !== undefined) handleInboxRequest(socket, requestValue, state.inbox);
      break;
    case "corpus.status":
      send(socket, {type: "corpus.state", requestId, ...folderRead});
      break;
    case "corpus.list":
      if (state.listingMode === "hold") state.heldListings.push({socket, request: requestValue});
      else handleListing(socket, requestValue, state);
      break;
    case "corpus.prefixes":
      send(socket, {
        type: "corpus.prefixListing",
        requestId,
        prefix: "",
        nextCursor: null,
        directDocumentCount: 0,
        prefixes: [{
          relativePath: "directory",
          documentCount: Math.min(state.documentLimit, corpusScriptedDocumentCount),
          countComplete: true,
        }],
        truncated: false,
        countsComplete: true,
        ...folderRead,
      });
      break;
    case "corpus.read":
      state.bodyReadRequests += 1;
      if (typeof requestValue.relativePath === "string") state.readRequestPaths.push(requestValue.relativePath);
      if (state.bodyMode === "hold") {
        state.heldReads.push({socket, request: requestValue});
      } else {
        scheduleBody(socket, requestValue, state);
      }
      break;
  }
}

export function attachWebSocketProbe(httpServer: Server, path: string): void {
  const server = new wsExports.WebSocketServer({server: httpServer, path});
  server.on("connection", (socket) => socket.close());
  httpServer.once("close", () => server.close(() => {}));
}

export async function startCorpusScriptedServer(
  host: string,
  port: number,
  state: CorpusScriptedState,
): Promise<CorpusScriptedServer> {
  const server = new wsExports.WebSocketServer({
    host,
    port,
    handleProtocols: (protocols) => protocols.has(SIDECAR_AUTH_SUBPROTOCOL)
      ? SIDECAR_AUTH_SUBPROTOCOL
      : false,
  });
  server.on("connection", (socket) => {
    state.sockets.add(socket);
    socket.on("message", (rawData) => handleRequest(socket, rawData, state));
    socket.on("close", () => {
      state.sockets.delete(socket);
      state.heldReads = state.heldReads.filter((heldRead) => heldRead.socket !== socket);
      state.heldListings = state.heldListings.filter((heldListing) => heldListing.socket !== socket);
      state.heldHellos = state.heldHellos.filter((heldHello) => heldHello.socket !== socket);
      state.heldNoCorpusReplies = state.heldNoCorpusReplies.filter((heldReply) => heldReply.socket !== socket);
    });
  });
  await new Promise<void>((resolvePromise) => server.on("listening", () => resolvePromise()));
  return server;
}

export async function closeCorpusScriptedServer(
  server: CorpusScriptedServer,
): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.close((error?: Error | null) => {
      if (error === undefined || error === null) resolvePromise();
      else rejectPromise(error);
    });
  });
}
