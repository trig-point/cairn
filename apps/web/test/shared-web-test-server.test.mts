import assert from "node:assert/strict";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer, type ViteDevServer } from "vite";

import {
  createWebTestServerDiagnostics,
  createWebTestServerDiagnosticsPlugin,
  formatWebTestServerDiagnostics,
  type WebTestServerDiagnostics,
} from "./support/shared-web-test-server.mts";

interface RunningServer {
  readonly diagnostics: WebTestServerDiagnostics;
  readonly logLines: string[];
  readonly port: number;
  readonly httpServer: NonNullable<ViteDevServer["httpServer"]>;
  readonly served: Promise<ServerResponse>;
}

async function withServer(run: (running: RunningServer) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cairn-web-test-server-"));
  const logLines: string[] = [];
  const diagnostics = createWebTestServerDiagnostics((line) => logLines.push(line));
  diagnostics.recording = true;
  let resolveServed!: (response: ServerResponse) => void;
  const served = new Promise<ServerResponse>((resolve) => {
    resolveServed = resolve;
  });
  const server = await createServer({
    configFile: false,
    root,
    cacheDir: join(root, ".vite"),
    clearScreen: false,
    logLevel: "silent",
    plugins: [
      createWebTestServerDiagnosticsPlugin(diagnostics),
      {
        name: "stream-until-closed",
        configureServer(viteServer) {
          viteServer.middlewares.use("/stream.js", (_request, response) => {
            response.writeHead(200, { "content-type": "text/javascript" });
            const chunk = Buffer.alloc(65_536, "a");
            const pump = (): void => {
              while (!response.destroyed && !response.writableEnded) {
                if (!response.write(chunk)) {
                  response.once("drain", pump);
                  return;
                }
              }
            };
            pump();
            resolveServed(response);
          });
        },
      },
    ],
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { host: "127.0.0.1", port: 0, hmr: false, ws: false },
  });
  try {
    await server.listen();
    const { httpServer } = server;
    assert.ok(httpServer);
    const { port } = httpServer.address() as AddressInfo;
    await run({ diagnostics, logLines, port, httpServer, served });
  } finally {
    await server.close();
    await rm(root, { force: true, recursive: true });
  }
}

async function openClient(port: number): Promise<Socket> {
  const client = connect(port, "127.0.0.1");
  await once(client, "connect");
  return client;
}

void test("a browser that leaves mid-response is counted and does not abort the run", async () => {
  await withServer(async ({ diagnostics, logLines, port, served }) => {
    const client = await openClient(port);
    client.write("GET /stream.js HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    await once(client, "data");
    client.resetAndDestroy();
    const response = await served;
    if (!response.closed) {
      await once(response, "close");
    }

    assert.equal(diagnostics.failure.signal.aborted, false);
    assert.equal(diagnostics.goneClientCount, 1);
    assert.equal(logLines.length, 1);
    assert.match(logLines[0] ?? "", /^WEB_TEST_VITE_CLIENT_GONE count=1 code=(?:EPIPE|ECONNRESET)$/u);
    assert.match(
      formatWebTestServerDiagnostics(1, diagnostics),
      /^WEB_TEST_VITE_DIAGNOSTICS .* aborted=1 server-errors=0 client-errors=0 client-gone=1\n/u,
    );
  });
});

void test("a protocol error from a client that is still open still aborts the run", async () => {
  await withServer(async ({ diagnostics, port }) => {
    const client = await openClient(port);
    client.resume();
    client.write("NOT HTTP\r\n\r\n");
    await once(client, "close");

    assert.equal(diagnostics.failure.signal.aborted, true);
    assert.match(String((diagnostics.failure.signal.reason as NodeJS.ErrnoException).code), /^HPE_/u);
    assert.equal(diagnostics.goneClientCount, 0);
    assert.equal(diagnostics.errors.length, 1);
  });
});

void test("EPIPE on a client socket that is still open still aborts the run", async () => {
  await withServer(async ({ diagnostics, httpServer, port, logLines }) => {
    const accepted = once(httpServer, "connection") as Promise<[Socket]>;
    const client = await openClient(port);
    const [serverSocket] = await accepted;
    assert.equal(serverSocket.destroyed, false);
    httpServer.emit("clientError", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }), serverSocket);
    client.destroy();

    assert.equal(diagnostics.failure.signal.aborted, true);
    assert.equal(diagnostics.goneClientCount, 0);
    assert.deepEqual(logLines, []);
  });
});
