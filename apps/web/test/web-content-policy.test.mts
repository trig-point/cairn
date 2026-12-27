import assert from "node:assert/strict";
import { once } from "node:events";
import { readdir } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { join, posix } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WEB_CONTENT_SECURITY_POLICY } from "@cairn/contract/web-content-policy";
import { chromium, type Page } from "playwright";
import type { createElement, ComponentType } from "react";

import { attachWebSocketProbe } from "./corpus-scripted-server.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { listeningPort, WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { closeStaticServer, serveStaticRequest } from "./support/static-server.mts";

interface ReaderHarness {
  readonly mountCorpusReader: (container: Element, path: string, content: string) => void;
}

async function startPolicyTestServer(handler: RequestListener) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, origin: `http://127.0.0.1:${listeningPort(server)}`, close: () => closeStaticServer(server) };
}

declare global {
  interface Window {
    policyViolations?: string[];
  }
}

async function recordPolicyViolations(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const violations: string[] = [];
    window.policyViolations = violations;
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(`${event.effectiveDirective} ${event.blockedURI}`);
    });
  });
}

async function readPolicyViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => new Promise<string[]>((resolve, reject) => {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (window.policyViolations === undefined) {
        reject(new Error("CSP violation listener was not installed"));
      } else {
        resolve(window.policyViolations);
      }
    }));
  }));
}

void test("the policy blocks an external image and script", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const requests: string[] = [];
  const external = await startPolicyTestServer((request, response) => {
    requests.push(request.url ?? "");
    if (request.url === "/marker.js") {
      response.writeHead(200, { "content-type": "text/javascript" });
      response.end('document.documentElement.dataset.scriptMarker = "ran";');
    } else {
      response.writeHead(200, { "content-type": "image/png" });
      response.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
    }
  });
  context.after(external.close);
  const document = await startPolicyTestServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/enforce") response.setHeader("content-security-policy", WEB_CONTENT_SECURITY_POLICY);
    response.end(`<!doctype html><img src="${external.origin}/pixel.png"><script src="${external.origin}/marker.js"></script>`);
  });
  context.after(document.close);
  const page = await browser.newPage();
  await recordPolicyViolations(page);
  await page.goto(document.origin + "/control");
  assert.deepEqual([...requests].sort(), ["/marker.js", "/pixel.png"]);
  assert.equal(await page.locator("html").getAttribute("data-script-marker"), "ran");
  assert.equal(await page.locator("img").evaluate((element: HTMLImageElement) => element.naturalWidth), 1);

  requests.length = 0;
  await page.goto(document.origin + "/enforce");
  assert.deepEqual(requests, []);
  assert.equal(await page.locator("html").getAttribute("data-script-marker"), null);
  assert.equal(await page.locator("img").evaluate((element: HTMLImageElement) => element.naturalWidth), 0);
  assert.deepEqual((await readPolicyViolations(page)).sort(), [
    `img-src ${external.origin}/pixel.png`,
    `script-src-elem ${external.origin}/marker.js`,
  ]);
});

void test("the app theme, chart, terminal and code work under the policy", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const dist = fileURLToPath(new URL("../dist/", import.meta.url));
  const built = await startPolicyTestServer((request, response) => {
    if (request.url === "/") response.setHeader("content-security-policy", WEB_CONTENT_SECURITY_POLICY);
    void serveStaticRequest(request, response, dist).catch((error: unknown) => response.destroy(
      error instanceof Error ? error : new Error(String(error)),
    ));
  });
  const socketPath = "/policy-socket";
  attachWebSocketProbe(built.server, socketPath);
  // The browser closes first: the server's close waits for every connection the browser still holds.
  const browser = await chromium.launch();
  context.after(() => browser.close());
  context.after(built.close);
  const page = await browser.newPage({ colorScheme: "light" });
  await recordPolicyViolations(page);
  await page.addInitScript(() => localStorage.setItem("cairn.ui.theme", "dark"));

  const moduleRequest = "**/assets/index-*.js";
  await page.route(moduleRequest, (route) => route.abort());
  await page.goto(built.origin);
  const initializer = page.locator('head script[src="/theme-prepaint.js"]');
  assert.equal(await initializer.count(), 1);
  assert.equal(await initializer.getAttribute("type"), null);
  assert.equal(await initializer.getAttribute("async"), null);
  assert.equal(await initializer.getAttribute("defer"), null);
  assert.equal(await page.locator("script:not([src])").count(), 0);
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  assert.equal(await page.locator('meta[name="theme-color"]').getAttribute("content"), "#131315");

  const systemPage = await browser.newPage({ colorScheme: "dark" });
  await recordPolicyViolations(systemPage);
  await systemPage.route(moduleRequest, (route) => route.abort());
  await systemPage.goto(built.origin);
  assert.equal(await systemPage.locator("html").getAttribute("data-theme"), null);
  assert.equal(await systemPage.locator('meta[name="theme-color"]').getAttribute("content"), "#131315");
  await systemPage.unroute(moduleRequest);
  await systemPage.reload();
  await systemPage.locator("#root > *").filter({ visible: true }).first().waitFor();
  const mermaidAsset = (await readdir(join(dist, "assets"))).find((name) => name.startsWith("mermaid.core-") && name.endsWith(".js"));
  assert.ok(mermaidAsset, "built Mermaid module");
  const elkResponse = systemPage.waitForResponse((response) =>
    new URL(response.url()).pathname.startsWith("/assets/elk-") && response.ok(),
  );
  const chartRendered = systemPage.evaluate(async (modulePath) => {
    const { default: mermaid } = await import(modulePath) as typeof import("mermaid");
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
    const { svg } = await mermaid.render("sample-chart", [
      "---", "config:", "  layout: elk", "---", "flowchart TD", "  First --> Second",
    ].join("\n"));
    const chart = document.body.appendChild(document.createElement("div"));
    chart.innerHTML = svg;
    return chart.querySelectorAll("svg .node").length;
  }, "/assets/" + mermaidAsset);
  const [, nodes] = await Promise.all([elkResponse, chartRendered]);
  assert.equal(nodes, 2);
  const socketOpened = await systemPage.evaluate((path) => new Promise<boolean>((resolve) => {
    const url = new URL(path, location.href);
    url.protocol = "ws:";
    const socket = new WebSocket(url);
    socket.addEventListener("open", () => resolve(true), { once: true });
    socket.addEventListener("error", () => resolve(false), { once: true });
  }), socketPath);
  const violations = await readPolicyViolations(systemPage);
  assert.ok(socketOpened, `Same-origin WebSocket did not open. CSP events: ${violations.join(", ")}`);
  assert.deepEqual(violations, []);

  const origin = sharedWebTestServerUrl();
  await page.route(origin + "/csp-compatibility", (route) => route.fulfill({
    contentType: "text/html",
    headers: { "content-security-policy": WEB_CONTENT_SECURITY_POLICY },
    body: "<!doctype html><title>Compatibility fixture</title>",
  }));
  await page.route(origin + "/@vite/client", async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    // Keep Vite's stylesheet support without its dev-only hot reload socket.
    const connect = "transport.connect(createHMRHandler(handleMessage));";
    const body = source.replace(connect, "");
    assert.notEqual(body, source);
    await route.fulfill({ response, body });
  });
  await page.goto(origin + "/csp-compatibility");
  const browserValidation = fileURLToPath(import.meta.resolve("@cairn/contract/browser-validation"));
  await page.evaluate(async (path) => { await import(path); }, posix.join("/@fs/", browserValidation.replaceAll("\\", "/")));
  await page.evaluate(async (base) => {
    const reader = await import(base + "/corpus-reader-browser-harness.js") as ReaderHarness;
    reader.mountCorpusReader(document.body.appendChild(document.createElement("div")), "docs/sample.md",
      ["```ts", "const answer = 42;", "```"].join("\n"));

  }, origin);
  assert.equal((await page.locator("pre code.language-ts").innerText()).trimEnd(), "const answer = 42;");
  await page.evaluate(async (base) => {
    const react = await import(base + "/kill-confirmation-hook-harness.js") as {
      createElement: typeof createElement;
      createRoot: typeof import("react-dom/client").createRoot;
    };
    const terminal = await import(base + "/src/features/terminal/TerminalPane.stories.tsx") as {
      MeasuredTerminal: { render: ComponentType };
    };
    react.createRoot(document.body.appendChild(document.createElement("div"))).render(
      react.createElement(terminal.MeasuredTerminal.render),
    );
    const { default: DiagramCanvas } = await import(base + "/src/shared/diagram/DiagramCanvas.tsx") as
      typeof import("../src/shared/diagram/DiagramCanvas.tsx");
    const { layeredPreset } = await import(base + "/src/shared/diagram/model.ts") as
      typeof import("../src/shared/diagram/model.ts");
    const canvasHost = document.body.appendChild(document.createElement("div"));
    canvasHost.style.height = "400px";
    react.createRoot(canvasHost).render(react.createElement(DiagramCanvas, {
      label: "Sample layout",
      nodes: [
        { id: "start", label: "Start node", ariaLabel: "Start node" },
        { id: "end", label: "End node", ariaLabel: "End node" },
      ],
      edges: [{ id: "edge", source: "start", target: "end" }],
      preset: layeredPreset,
      onOpen: () => undefined,
    }));
  }, origin);
  const canvas = page.getByRole("group", { name: "Sample layout" });
  const start = canvas.getByText("Start node");
  const end = canvas.getByText("End node");
  await end.waitFor();
  const startBox = await start.boundingBox();
  const endBox = await end.boundingBox();
  assert.ok(startBox && endBox && endBox.x > startBox.x);
  const pane = page.locator("[data-terminal-shell][data-measured-columns]");
  await pane.locator(".xterm-rows").getByText("Sample terminal output").waitFor();
  await pane.waitFor();
  const columns = await pane.getAttribute("data-measured-columns");
  await pane.evaluate((element: HTMLElement) => { element.style.width = "900px"; });
  await pane.locator(`xpath=self::*[@data-measured-columns != '${columns}']`).waitFor();
  assert.deepEqual(await readPolicyViolations(page), []);
});
