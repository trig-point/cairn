import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright";
import { createServer } from "vite";
import { AgentPage } from "../../pages/agent.mts";
import { FleetRail } from "../../pages/fleet-rail.mts";
import { SpawnPage } from "../../pages/spawn.mts";
import type { JourneyHarness } from "../../support/harness.mts";
import { bounded, WORK_CEILING_MS } from "../../support/processes.mts";

export async function openJourneyBrowser(harness: JourneyHarness) {
  if (harness.plane === undefined) throw new Error("Start the journey plane before the browser");
  harness.signal.throwIfAborted();
  const localOrigin = harness.localPageOrigin;
  const server = localOrigin === undefined ? await bounded(createServer({
    root: fileURLToPath(new URL("../../../../apps/web/", import.meta.url)),
    envDir: harness.root,
    clearScreen: false,
    define: { "import.meta.env.VITE_CAIRN_TUNNEL_ORIGIN": "window.location.origin" },
    server: {
      host: "127.0.0.1", port: 0, hmr: false,
      proxy: { "/ws": { target: harness.plane.address, ws: true, headers: { origin: "http://127.0.0.1" },
        configure: (proxy) => proxy.on("proxyReqWs", (request) => {
          const assertion = harness.accessAssertion;
          if (assertion !== undefined) request.setHeader("cf-access-jwt-assertion", assertion);
        }),
      } },
    },
  }), harness.signal) : undefined;
  let browser: Browser | undefined;
  let browserClose: Promise<void> | undefined;
  const closeBrowser = (): Promise<void> => browser === undefined ? Promise.resolve() : browserClose ??= browser.close();
  const abort = (): void => { void closeBrowser().catch((error: unknown) => console.error("BROWSER CLOSE", error)); };
  harness.signal.addEventListener("abort", abort, { once: true });
  const closeBounded = async (operation: Promise<unknown>): Promise<void> => { await bounded(operation, harness.signal); };
  const close = async (): Promise<void> => {
    harness.signal.removeEventListener("abort", abort);
    const results = await Promise.allSettled([
      closeBounded(closeBrowser()),
      closeBounded(server?.close() ?? Promise.resolve()),
    ]);
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason as unknown] : []);
    if (errors.length > 0) throw new AggregateError(errors, "Journey browser cleanup failed");
  };
  try {
    let url = localOrigin;
    if (server !== undefined) {
      await bounded(server.listen(), harness.signal);
      const address = server.httpServer?.address();
      if (address === null || address === undefined || typeof address === "string") throw new Error("Journey web server has no TCP address");
      url = `http://127.0.0.1:${address.port}`;
    }
    if (url === undefined) throw new Error("Journey page has no address");
    const launched = chromium.launch({ headless: true, timeout: WORK_CEILING_MS, env: { ...harness.environments[0], HOME: harness.root, CAIRN_JOURNEY_RUN: harness.processes.runMarker } }).then((launchedBrowser) => {
      browser = launchedBrowser;
      if (harness.signal.aborted) abort();
      return launchedBrowser;
    });
    browser = await bounded(launched, harness.signal);
    const page = await bounded(browser.newPage(), harness.signal);
    page.setDefaultTimeout(0);
    return { page, url, agent: new AgentPage(page), rail: new FleetRail(page), spawn: new SpawnPage(page, url), close };
  } catch (error) {
    try { await close(); } catch (cleanupError) { console.error("BROWSER CLEANUP", cleanupError); }
    throw error;
  }
}
