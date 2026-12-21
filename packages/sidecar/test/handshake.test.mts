import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test, { beforeEach } from "node:test";
import {
  PROMPT_ATTACHMENTS_CAPABILITY,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  TRACKED_WORK_SLICES_CAPABILITY,
  type ErrorMessage,
  type HelloAckMessage,
} from "@cairn/contract";
import { configSchema, type CairnConfig } from "@cairn/contract/config";
import WebSocket, { WebSocketServer } from "ws";
import { composeSidecar } from "../src/compose.ts";
import {
  runClientHello,
  runServerHello,
  type ClientHelloOptions,
  type ServerHelloOptions,
} from "../src/handshake/hello.ts";
import {
  VersionMismatchError,
  type ProtocolVersionRange,
} from "../src/handshake/protocol.ts";
import {
  ALLOWED_ORIGIN,
  TEST_HANG_CEILING_MILLISECONDS,
  closeTestSidecar,
  closeWebSocket,
  openWebSocket,
  sidecarConfig,
  startHandshakeTestSidecar,
  withTestDeadline,
} from "./helpers.mts";
import { useTemporaryStateHome } from "./private-file-fixtures.mts";

beforeEach(context => useTemporaryStateHome(context));

const TEST_BIND_HOST = sidecarConfig().bindHost;
const scheduleRealTestTimeout = globalThis.setTimeout.bind(globalThis);
const cancelRealTestTimeout = globalThis.clearTimeout.bind(globalThis);

type SocketPair = Readonly<{
  clientSocket: WebSocket;
  close(): Promise<void>;
  serverHello: Promise<Awaited<ReturnType<typeof runServerHello>>>;
  serverSocket: Promise<WebSocket>;
}>;

async function openSocketPair(
  serverOptions: ServerHelloOptions,
): Promise<SocketPair> {
  const server = createServer();
  const webSocketServer = new WebSocketServer({ server });
  const serverSocket = new Promise<WebSocket>((resolve) => {
    webSocketServer.once("connection", resolve);
  });
  const serverHello = serverSocket.then(async (connectedSocket) =>
    await runServerHello(connectedSocket, serverOptions));
  await listen(server);
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("test WebSocket server did not bind to a TCP address");
  }
  const clientSocket = new WebSocket(testWebSocketUrl(address.port));
  await waitForOpen(clientSocket);
  return {
    clientSocket,
    serverHello,
    serverSocket,
    async close(): Promise<void> {
      await closeWebSocket(clientSocket);
      await closeServer(server, webSocketServer);
    },
  };
}

async function listen(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, TEST_BIND_HOST, resolve);
  });
}

function testWebSocketUrl(port: number): URL {
  const webSocketUrl = new URL(ALLOWED_ORIGIN);
  webSocketUrl.protocol = "ws:";
  webSocketUrl.port = String(port);
  return webSocketUrl;
}

async function closeServer(server: Server, webSocketServer: WebSocketServer): Promise<void> {
  for (const socket of webSocketServer.clients) {
    socket.terminate();
  }
  await Promise.all([
    new Promise<void>((resolve, reject) => {
      webSocketServer.close((error) => error === undefined ? resolve() : reject(error));
    }),
    new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error));
    }),
  ]);
}

async function waitForOpen(socket: WebSocket): Promise<void> {
  await withTestDeadline(
    new Promise<void>((resolve, reject) => {
      const handleOpen = (): void => {
        socket.off("error", handleError);
        resolve();
      };
      const handleError = (error: Error): void => {
        socket.off("open", handleOpen);
        reject(error);
      };
      socket.once("open", handleOpen);
      socket.once("error", handleError);
    }),
    "test WebSocket open",
  );
}

async function nextJsonFrame<TFrame>(
  socket: WebSocket,
  operationName = "next WebSocket frame",
): Promise<TFrame> {
  return await withTestDeadline(
    new Promise<TFrame>((resolve, reject) => {
      socket.once("message", (data, isBinary) => {
        if (isBinary) {
          reject(new Error("expected a text frame"));
          return;
        }
        try {
          const frameText = Array.isArray(data)
            ? Buffer.concat(data).toString("utf8")
            : data instanceof ArrayBuffer
              ? Buffer.from(data).toString("utf8")
              : data.toString("utf8");
          resolve(JSON.parse(frameText) as TFrame);
        } catch (error: unknown) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      socket.once("error", reject);
    }),
    operationName,
  );
}

async function nextCloseCode(socket: WebSocket): Promise<number> {
  return await withTestDeadline(
    new Promise<number>((resolve) => {
      socket.once("close", (code) => resolve(code));
    }),
    "WebSocket close",
  );
}


async function withRealHangCeiling<TValue>(
  operation: Promise<TValue>,
  operationName: string,
): Promise<TValue> {
  return await new Promise<TValue>((resolve, reject) => {
    const timeout = scheduleRealTestTimeout(
      () => reject(new Error(`${operationName} timed out`)),
      TEST_HANG_CEILING_MILLISECONDS,
    );
    operation.then(
      (value) => {
        cancelRealTestTimeout(timeout);
        resolve(value);
      },
      (error: unknown) => {
        cancelRealTestTimeout(timeout);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function helloOptions(
  protocolVersions: ProtocolVersionRange,
  capabilities: readonly string[] = [],
  timeoutMilliseconds: number = TEST_HANG_CEILING_MILLISECONDS,
): ClientHelloOptions {
  return {
    requestId: "hello-request",
    protocolVersions,
    capabilities,
    timeoutMilliseconds,
  };
}


void test("composed sidecar hello acknowledgement carries the daemon node identity", async () => {
  const configuredNodeId = "node-from-config";
  const composedSidecar = await composeSidecar(handshakeCompositionConfig(configuredNodeId), {
    onDiagnostic: () => undefined,
  });
  const webSocket = await openWebSocket(composedSidecar, [SIDECAR_AUTH_SUBPROTOCOL]);
  try {
    const acknowledgementPromise = nextJsonFrame<HelloAckMessage>(
      webSocket,
      "composed sidecar hello acknowledgement",
    );
    webSocket.send(JSON.stringify({
      type: "hello",
      requestId: "composed-hello-request",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
    }));
    const acknowledgement = await acknowledgementPromise;
    assert.equal(acknowledgement.nodeId, configuredNodeId);
  } finally {
    await closeWebSocket(webSocket);
    await composedSidecar.close();
  }
});

function handshakeCompositionConfig(nodeId: string): CairnConfig {
  return configSchema.parse({
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: null,
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: "unix:///daemon-socket",
      nodeId,
    },
    lease: { ttlMilliseconds: 10_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 2_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 200,
      maxReplyFrameBytes: 65_536,
      deliveryTimeoutMilliseconds: 500,
      pollIntervalMilliseconds: 10,
      observationLines: 40,
    },
    spawn: {
      startTimeoutMilliseconds: 60_000,
      readinessTimeoutMilliseconds: 30_000,
      daemonCallTimeoutMilliseconds: 10_000,
    },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: {
      heartbeatSilenceMilliseconds: 2_000,
      heartbeatIntervalMilliseconds: 1_000,
    },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  });
}

void test("refuses disjoint versions with a typed error naming both ranges", async () => {
  const pair = await openSocketPair(
    {
      protocolVersions: { min: 2, max: 4 },
      capabilities: [],
      timeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS,
    },
  );
  try {
    const closeCodePromise = nextCloseCode(pair.clientSocket);
    await Promise.all([
      assert.rejects(
        () => runClientHello(
          pair.clientSocket,
          helloOptions({ min: 5, max: 9 }),
        ),
        (error: unknown) => {
          assert.ok(error instanceof VersionMismatchError);
          assert.deepEqual(error.offeredVersions, { min: 5, max: 9 });
          assert.deepEqual(error.supportedVersions, { min: 2, max: 4 });
          return true;
        },
      ),
      assert.rejects(() => pair.serverHello, VersionMismatchError),
      closeCodePromise.then((closeCode) => assert.equal(closeCode, 1000)),
    ]);
  } finally {
    await pair.close();
  }
});

void test("the sidecar runs the server hello and ignores a future hello field", async () => {
  let acceptedConnection:
    | Readonly<{
        version: number;
        peerCapabilities: readonly string[];
        ownerId: string | undefined;
      }>
    | undefined;
  let resolveAcceptedConnection: (() => void) | undefined;
  const acceptedConnectionReady = new Promise<void>((resolve) => {
    resolveAcceptedConnection = resolve;
  });
  const handle = await startHandshakeTestSidecar(
    sidecarConfig(),
    {
      onConnection: ({ version, peerCapabilities, ownerId }) => {
        acceptedConnection = { version, peerCapabilities, ownerId };
        resolveAcceptedConnection?.();
      },
    },
  );
  const socket = await openWebSocket(handle, [SIDECAR_AUTH_SUBPROTOCOL]);
  try {
    const acknowledgementPromise = nextJsonFrame<HelloAckMessage>(socket);
    socket.send(JSON.stringify({
      type: "hello",
      requestId: "hello-extra-field",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      future: 1,
    }));
    const acknowledgement = await acknowledgementPromise;
    assert.equal(typeof acknowledgement.ownerId, "string");
    assert.deepEqual(acknowledgement, {
      type: "hello.ack",
      requestId: "hello-extra-field",
      protocolVersion: PROTOCOL_VERSION_MAX,
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      // Test contract corrected because: CAI-2351 has the sidecar offer prompt images in its ack.
      capabilities: [PROMPT_ATTACHMENTS_CAPABILITY, TRACKED_WORK_SLICES_CAPABILITY],
      ownerId: acknowledgement.ownerId,
    });
    await withTestDeadline(acceptedConnectionReady, "onConnection callback");
    assert.deepEqual(acceptedConnection, {
      version: PROTOCOL_VERSION_MAX,
      peerCapabilities: [],
      ownerId: acknowledgement.ownerId,
    });
  } finally {
    await closeWebSocket(socket);
    await closeTestSidecar(handle);
  }
});

void test("rejects a known non-hello first frame", async () => {
  const handle = await startHandshakeTestSidecar(
    sidecarConfig(),
    {},
  );
  const socket = await openWebSocket(handle, [SIDECAR_AUTH_SUBPROTOCOL]);
  try {
    const errorFramePromise = nextJsonFrame<ErrorMessage>(socket);
    const closeCodePromise = nextCloseCode(socket);
    socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "request-1" }));
    const [errorFrame, closeCode] = await Promise.all([errorFramePromise, closeCodePromise]);
    assert.equal(errorFrame.code, "validation-failed");
    assert.equal(errorFrame.fieldPath, "type");
    assert.equal(errorFrame.requestId, "request-1");
    assert.equal(closeCode, 1002);
  } finally {
    await closeTestSidecar(handle);
  }
});

void test("closes a connection that does not send hello before the timeout", async (testContext) => {
  const handle = await startHandshakeTestSidecar(
    sidecarConfig({ helloTimeoutMilliseconds: 20 }),
    {},
  );
  testContext.mock.timers.enable({ apis: ["setTimeout"] });
  let socket: WebSocket | undefined;
  try {
    socket = await withRealHangCeiling(
      openWebSocket(handle, [SIDECAR_AUTH_SUBPROTOCOL]),
      "sidecar WebSocket open",
    );
    const errorFramePromise = nextJsonFrame<ErrorMessage>(socket);
    const closeCodePromise = nextCloseCode(socket);
    testContext.mock.timers.tick(20);
    await withRealHangCeiling(Promise.resolve(), "sidecar timeout callback settlement");
    const [errorFrame, closeCode] = await withRealHangCeiling(
      Promise.all([errorFramePromise, closeCodePromise]),
      "sidecar hello timeout refusal",
    );
    assert.equal(errorFrame.code, "validation-failed");
    assert.match(errorFrame.message, /timed out/u);
    assert.equal(closeCode, 1002);
  } finally {
    testContext.mock.timers.reset();
    await closeTestSidecar(handle);
  }
});
