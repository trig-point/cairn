#!/usr/bin/env node
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  access,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { linkDirectory } from "../test-support/symlink.mts";

import {
  closeStaticServer,
  startStaticServer,
  type StaticServer,
} from "../apps/web/test/support/static-server.mts";

type BrowserConsoleMessage = Readonly<{
  type(): string;
  text(): string;
}>;

type BrowserPage = {
  on(eventName: "pageerror", listener: (pageError: Error) => void): void;
  on(eventName: "console", listener: (consoleMessage: BrowserConsoleMessage) => void): void;
  goto(url: string, options: Readonly<{ timeout: number; waitUntil: "load" }>): Promise<unknown>;
  waitForFunction(
    pageFunction: () => boolean,
    arg: undefined,
    options: Readonly<{ timeout: number }>,
  ): Promise<unknown>;
  close(): Promise<void>;
};

type Browser = {
  newPage(): Promise<BrowserPage>;
  close(): Promise<void>;
};

type PlaywrightModule = {
  chromium: {
    launch(options: Readonly<{ headless: boolean }>): Promise<Browser>;
  };
};

type ViteBuildOptions = Readonly<{
  root: string;
  configFile: false;
  logLevel: "error";
  build: Readonly<{
    emptyOutDir: true;
    minify: false;
    outDir: string;
    rollupOptions: Readonly<{
      input: string;
      output: Readonly<{
        entryFileNames: string;
        format: "es";
      }>;
      treeshake: false;
    }>;
  }>;
}>;

type ViteModule = {
  build(options: ViteBuildOptions): Promise<unknown>;
};

const repositoryRoot = resolve(import.meta.dirname, "..");
const webPackageRequire = createRequire(new URL("../apps/web/package.json", import.meta.url));
const playwrightModule = webPackageRequire("playwright") as unknown as PlaywrightModule;
const viteModule = webPackageRequire("vite") as unknown as ViteModule;
const browserSmokeTimeoutMs = 15_000;
const browserSmokeControlTimeoutMs = 100;
const browserSmokeVariant = process.env.CAIRN_CONTRACT_BROWSER_SMOKE_VARIANT;
if (browserSmokeVariant !== undefined && browserSmokeVariant !== "buffer") {
  throw new Error(`Unknown contract browser smoke variant: ${browserSmokeVariant}`);
}
const bufferOnlyRootExportFixturePath = resolve(
  repositoryRoot,
  "scripts/__boundary_fixtures__/contract-root/buffer-only.ts",
);
const contractPackageRoot = resolve(repositoryRoot, "packages/contract");
const browserSmokeTestName = browserSmokeVariant === "buffer"
  ? "Buffer-only root export browser red proof"
  : "built @cairn/contract root is browser-safe";

function staticServerUrl(staticServer: StaticServer): string {
  const serverAddress = staticServer.server.address();
  if (serverAddress === null || typeof serverAddress === "string") {
    throw new Error("Static smoke server did not expose a network address");
  }
  const { address: serverHost, port: serverPort } = serverAddress;
  return `http://${serverHost}:${serverPort}/index.html`;
}

const browserSmokeEntry = `
import * as contractNamespace from "@cairn/contract";

const contractExports = contractNamespace;
const exportedNames = Object.keys(contractExports);
for (const exportedName of exportedNames) {
  void contractExports[exportedName];
}

function ensure(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

ensure(!Object.hasOwn(contractExports, "configSchema"), "configSchema leaked from the browser root");
ensure(Object.hasOwn(contractExports, "wireMessageTable"), "wireMessageTable is missing");
ensure(Object.hasOwn(contractExports, "isLoopbackBind"), "isLoopbackBind is missing");
ensure(Object.hasOwn(contractExports, "PROTOCOL_VERSION_MIN"), "PROTOCOL_VERSION_MIN is missing");
ensure(Object.hasOwn(contractExports, "PROTOCOL_VERSION_MAX"), "PROTOCOL_VERSION_MAX is missing");
ensure(Object.hasOwn(contractExports, "parseClientMessage"), "parseClientMessage is missing");

const wireTable = contractExports.wireMessageTable;
ensure(typeof wireTable === "object" && wireTable !== null && Object.hasOwn(wireTable, "hello"), "wireMessageTable is invalid");
const loopbackPredicate = contractExports.isLoopbackBind;
ensure(typeof loopbackPredicate === "function", "isLoopbackBind is not callable");
ensure(loopbackPredicate("127.0.0.1") === true, "loopback predicate rejected loopback");
ensure(loopbackPredicate("0.0.0.0") === false, "loopback predicate accepted a non-loopback bind");
const protocolVersionMinimum = contractExports.PROTOCOL_VERSION_MIN;
const protocolVersionMaximum = contractExports.PROTOCOL_VERSION_MAX;
ensure(typeof protocolVersionMinimum === "number" && typeof protocolVersionMaximum === "number", "protocol bounds are not numeric");
ensure(protocolVersionMinimum <= protocolVersionMaximum, "protocol bounds are inverted");
const parsedMessage = contractExports.parseClientMessage({
  type: "hello",
  requestId: "browser-smoke",
  protocolVersions: {
    min: protocolVersionMinimum,
    max: protocolVersionMaximum,
  },
  capabilities: [],
});
ensure(parsedMessage.type === "hello", "generated parser returned the wrong message");

globalThis.__cairnContractBrowserSmokePassed = true;
`;

void test(browserSmokeTestName, async () => {
  const smokeRoot = await mkdtemp(join(tmpdir(), "cairn-contract-browser-smoke-"));
  const entryDirectory = join(smokeRoot, "src");
  const packageDirectory = join(smokeRoot, "node_modules", "@cairn");
  const outputDirectory = join(smokeRoot, "dist");
  const entryPath = join(entryDirectory, "main.ts");
  const packageLinkPath = join(packageDirectory, "contract");
  const htmlPath = join(outputDirectory, "index.html");
  let browser: Browser | undefined;
  let page: BrowserPage | undefined;
  let staticServer: StaticServer | undefined;
  let cleanupFailure: Error | undefined;

  try {
    await access(resolve(repositoryRoot, "packages/contract/dist/index.js"));
    await mkdir(entryDirectory, { recursive: true });
    await mkdir(packageDirectory, { recursive: true });
    if (browserSmokeVariant === "buffer") {
      await mkdir(packageLinkPath, { recursive: true });
      await copyFile(
        join(contractPackageRoot, "package.json"),
        join(packageLinkPath, "package.json"),
      );
      const scratchDistPath = join(packageLinkPath, "dist");
      await cp(join(contractPackageRoot, "dist"), scratchDistPath, { recursive: true });
      const scratchNodeModulesPath = join(packageLinkPath, "node_modules");
      await mkdir(scratchNodeModulesPath, { recursive: true });
      await linkDirectory(
        join(contractPackageRoot, "node_modules/zod"),
        join(scratchNodeModulesPath, "zod"),
      );
      const bufferOnlyRootExportSource = await readFile(
        bufferOnlyRootExportFixturePath,
        "utf8",
      );
      await writeFile(
        join(scratchDistPath, "buffer-only-red.js"),
        bufferOnlyRootExportSource,
        "utf8",
      );
      const rootIndexPath = join(scratchDistPath, "index.js");
      const rootIndexSource = await readFile(rootIndexPath, "utf8");
      await writeFile(
        rootIndexPath,
        `${rootIndexSource}\nexport * from "./buffer-only-red.js";\n`,
        "utf8",
      );
    } else {
      await linkDirectory(contractPackageRoot, packageLinkPath);
    }
    await writeFile(entryPath, browserSmokeEntry, "utf8");
    await viteModule.build({
      root: smokeRoot,
      configFile: false,
      logLevel: "error",
      build: {
        emptyOutDir: true,
        minify: false,
        outDir: outputDirectory,
        rollupOptions: {
          input: entryPath,
          output: {
            entryFileNames: "contract-root-smoke.js",
            format: "es",
          },
          treeshake: false,
        },
      },
    });
    await access(resolve(outputDirectory, "contract-root-smoke.js"));
    await writeFile(
      htmlPath,
      "<!doctype html><html><body><script type=\"module\" src=\"/contract-root-smoke.js\"></script></body></html>",
      "utf8",
    );

    staticServer = await startStaticServer(outputDirectory);
    browser = await playwrightModule.chromium.launch({ headless: true });
    page = await browser.newPage();
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    let resolveBrowserErrorSignal: (() => void) | undefined;
    const browserErrorSignal = new Promise<void>((resolvePromise) => {
      resolveBrowserErrorSignal = resolvePromise;
    });
    page.on("pageerror", (pageError) => {
      pageErrors.push(pageError.message);
      resolveBrowserErrorSignal?.();
    });
    page.on("console", (consoleMessage) => {
      if (consoleMessage.type() === "error") {
        consoleErrors.push(consoleMessage.text());
        resolveBrowserErrorSignal?.();
      }
      });

    try {
      await page.goto(
        staticServerUrl(staticServer),
        { timeout: browserSmokeTimeoutMs, waitUntil: "load" },
      );
      const smokeCompletion = page.waitForFunction(
        () => Boolean(Reflect.get(globalThis, "__cairnContractBrowserSmokePassed")),
        undefined,
        { timeout: browserSmokeTimeoutMs },
      );
      void smokeCompletion.catch(() => undefined);
      await Promise.race([smokeCompletion, browserErrorSignal]);
      if (pageErrors.length > 0 || consoleErrors.length > 0) {
        throw new Error(
          [...pageErrors, ...consoleErrors].join(" | "),
        );
      }
      await smokeCompletion;
      const timeoutControlError = await page.waitForFunction(
        () => false,
        undefined,
        { timeout: browserSmokeControlTimeoutMs },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      assert.ok(
        timeoutControlError instanceof Error,
        "waitForFunction no-completion control unexpectedly completed",
      );
      assert.match(
        timeoutControlError.message,
        new RegExp(`Timeout ${browserSmokeControlTimeoutMs}ms exceeded`, "u"),
      );
      process.stdout.write(
        `waitForFunction no-completion control: ${timeoutControlError.message}\n`,
      );
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const observedErrors = [...pageErrors, ...consoleErrors];
      throw new Error(
        `browser smoke did not complete: ${errorMessage}${observedErrors.length > 0 ? `; ${observedErrors.join(" | ")}` : ""}`,
      );
    }
    assert.deepEqual(pageErrors, [], "browser smoke reported a page error");
    assert.deepEqual(consoleErrors, [], "browser smoke reported a console error");
  } finally {
    const cleanupResults = await Promise.allSettled([
      Promise.resolve().then(async () => {
        try {
          if (page !== undefined) {
            await page.close();
          }
        } finally {
          if (browser !== undefined) {
            await browser.close();
          }
        }
      }),
      Promise.resolve().then(async () => {
        if (staticServer !== undefined) {
          await closeStaticServer(staticServer.server);
        }
      }),
      rm(smokeRoot, { force: true, recursive: true }),
    ]);
    const rejectedCleanup = cleanupResults.find(
      (cleanupResult): cleanupResult is PromiseRejectedResult => cleanupResult.status === "rejected",
    );
    if (rejectedCleanup !== undefined) {
      cleanupFailure = rejectedCleanup.reason instanceof Error
        ? rejectedCleanup.reason
        : new Error(`browser smoke cleanup failed: ${String(rejectedCleanup.reason)}`);
    }
  }
  if (cleanupFailure !== undefined) {
    throw cleanupFailure;
  }
});
