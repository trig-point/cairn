import assert from "node:assert/strict";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer, type ViteDevServer } from "vite";

import { launchBrowser, openCachedPage } from "./support/launched-browser.mts";
import {
  createWebTestServerDiagnostics,
  createWebTestServerDiagnosticsPlugin,
  createWebTestStaticCachePlugin,
  formatWebTestServerDiagnostics,
  WEB_TEST_BLANK_PAGE_PATH,
  type WebTestServerDiagnostics,
} from "./support/shared-web-test-server.mts";

launchBrowser();

interface RunningServer {
  readonly diagnostics: WebTestServerDiagnostics;
  readonly logLines: string[];
  readonly port: number;
  readonly httpServer: NonNullable<ViteDevServer["httpServer"]>;
  readonly served: Promise<ServerResponse>;
  readonly cachedOkHits: () => number;
}

async function withServer(run: (running: RunningServer) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cairn-web-test-server-"));
  const logLines: string[] = [];
  let cachedOkCount = 0;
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
      createWebTestStaticCachePlugin(),
      createWebTestServerDiagnosticsPlugin(diagnostics),
      {
        name: "stream-until-closed",
        configureServer(viteServer) {
          viteServer.middlewares.use("/cached-ok.js", (_request, response) => {
            cachedOkCount += 1;
            response.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-cache" });
            response.end("export const ok = true;");
          });
          viteServer.middlewares.use("/missing.js", (_request, response) => {
            response.setHeader("Cache-Control", "no-cache");
            response.writeHead(404, { "content-type": "text/plain" });
            response.end("missing");
          });
          viteServer.middlewares.use("/post-only", (_request, response) => {
            response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
            response.end("ok");
          });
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
    await run({ diagnostics, logLines, port, httpServer, served, cachedOkHits: () => cachedOkCount });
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

void test("static cache plugin serves blank HTML and immutable OK GETs, leaving errors and POSTs uncached", async () => {
  await withServer(async ({ port }) => {
    const origin = `http://127.0.0.1:${String(port)}`;
    const blank = await fetch(`${origin}${WEB_TEST_BLANK_PAGE_PATH}`);
    assert.equal(blank.status, 200);
    assert.equal(blank.headers.get("cache-control"), "public, max-age=3600, immutable");
    assert.equal((await blank.text()).includes("main.tsx"), false);

    const ok = await fetch(`${origin}/cached-ok.js`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "public, max-age=3600, immutable");

    const missing = await fetch(`${origin}/missing.js`);
    assert.equal(missing.status, 404);
    assert.equal((missing.headers.get("cache-control") ?? "").includes("immutable"), false);

    const post = await fetch(`${origin}/post-only`, { method: "POST" });
    assert.equal(post.status, 200);
    assert.equal(post.headers.get("cache-control"), "no-store");
  });
});

void test("openCachedPage clears cookies, storage, IndexedDB, and page routes between pages", async () => {
  await withServer(async ({ port, cachedOkHits }) => {
    const origin = `http://127.0.0.1:${String(port)}`;
    const previousUrl = process.env.CAIRN_WEB_TEST_SERVER_URL;
    process.env.CAIRN_WEB_TEST_SERVER_URL = origin;
    try {
      const sharedOne = await openCachedPage();
      const sharedContext = sharedOne.context();
      const hitsBefore = cachedOkHits();
      await sharedOne.evaluate(async () => {
        await (await fetch("/cached-ok.js")).text();
        document.cookie = "leak=yes; path=/";
        localStorage.setItem("leak", "yes");
        sessionStorage.setItem("leak", "yes");
      });
      const hitsAfterFirst = cachedOkHits();
      assert.equal(hitsAfterFirst, hitsBefore + 1);
      await sharedOne.close();

      const sharedTwo = await openCachedPage();
      try {
        assert.equal(sharedTwo.context() === sharedContext, true, "expected openCachedPage to reuse context");
        const sharedState = await sharedTwo.evaluate(async () => ({
          cookie: document.cookie,
          local: localStorage.getItem("leak"),
          session: sessionStorage.getItem("leak"),
          fetched: await (await fetch("/cached-ok.js")).text(),
        }));
        assert.deepEqual(sharedState, { cookie: "", local: null, session: null, fetched: "export const ok = true;" });
        assert.equal(cachedOkHits(), hitsAfterFirst);
      } finally {
        await sharedTwo.close();
      }

      const first = await openCachedPage();
      await first.route("**/cached-ok.js", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "export const ok = 'intercepted';" }));
      await first.evaluate(async () => {
        document.cookie = "leak=yes; path=/";
        localStorage.setItem("leak", "yes");
        sessionStorage.setItem("leak", "yes");
        await new Promise<void>((resolve, reject) => {
          const opening = indexedDB.open("leak-db", 1);
          opening.onsuccess = () => { opening.result.close(); resolve(); };
          opening.onerror = () => reject(opening.error ?? new Error("IndexedDB open failed"));
        });
      });
      await first.close();

      const second = await openCachedPage();
      try {
        const state = await second.evaluate(async () => {
          const databases = await indexedDB.databases();
          const fetched = await (await fetch("/cached-ok.js")).text();
          return {
            cookie: document.cookie,
            local: localStorage.getItem("leak"),
            session: sessionStorage.getItem("leak"),
            databases: databases.map(({ name }) => name),
            fetched,
          };
        });
        assert.deepEqual(state, { cookie: "", local: null, session: null, databases: [], fetched: "export const ok = true;" });
      } finally {
        await second.close();
      }

      const held = await openCachedPage();
      const heldHolder: { after?: Awaited<ReturnType<typeof openCachedPage>> } = {};
      try {
        await held.evaluate(async () => {
          localStorage.setItem("held-leak", "yes");
          await new Promise<void>((resolve, reject) => {
            const opening = indexedDB.open("held-db", 1);
            opening.onsuccess = () => {
              (window as unknown as { heldDb?: IDBDatabase }).heldDb = opening.result;
              resolve();
            };
            opening.onerror = () => reject(opening.error ?? new Error("IndexedDB open failed"));
          });
        });
        heldHolder.after = await openCachedPage();
        const afterState = await heldHolder.after.evaluate(async () => ({
          local: localStorage.getItem("held-leak"),
          databases: (await indexedDB.databases()).map(({ name }) => name),
        }));
        assert.deepEqual(afterState, { local: null, databases: [] });
        assert.equal(await held.evaluate(() => localStorage.getItem("held-leak")), "yes");
      } finally {
        await heldHolder.after?.close();
        await held.close();
      }

      const clocked = await openCachedPage();
      const clockedContext = clocked.context();
      await clocked.clock.install({ time: new Date("2020-01-01T00:00:00Z") });
      await clocked.clock.fastForward(60_000);
      await clocked.close();

      const unclocked = await openCachedPage();
      try {
        assert.equal(unclocked.context() !== clockedContext, true, "expected openCachedPage to replace context after fake clock");
        const nativeTimers = await unclocked.evaluate(() => [Date, Date.now, requestAnimationFrame]
          .every((fn) => /\{\s*\[native code\]\s*\}/u.test(Function.prototype.toString.call(fn))));
        assert.equal(nativeTimers, true);
      } finally {
        await unclocked.close();
      }
    } finally {
      if (previousUrl === undefined) delete process.env.CAIRN_WEB_TEST_SERVER_URL;
      else process.env.CAIRN_WEB_TEST_SERVER_URL = previousUrl;
    }
  });
});
