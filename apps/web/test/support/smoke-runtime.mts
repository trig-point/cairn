import { readTestTimeout } from "../../../../scripts/run-package-tests.mts";
import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

import type { Page } from "playwright";

import { execFileAsync } from "./command-launch.mts";
import {
  closeStaticServer,
  serveStaticRequest,
  type StaticServer,
} from "./static-server.mts";

export const WEB_TEST_HANG_CEILING_MS = readTestTimeout(undefined, "hangCeilingMs");
export const loopbackHost = ["127", "0", "0", "1"].join(".");

export async function createSmokeOutputDirectory(outputPath?: string): Promise<string> {
  if (outputPath === undefined) {
    return mkdtemp(join(tmpdir(), "cairn-web-smoke-"));
  }
  if (outputPath.trim().length === 0) {
    throw new Error("Smoke output path must not be empty");
  }
  const directory = resolve(outputPath);
  await mkdir(directory, { recursive: true });
  return directory;
}

export interface SidecarSmokeConfigOptions {
  readonly configHome: string;
  readonly stateFeedUrl: string;
  readonly nodeId: string;
  readonly sidecarPort: number;
  readonly webOrigin: string;
  readonly authToken: string;
  readonly corpusRoot?: string;
  readonly leaseTtlMilliseconds?: number;
  readonly connector?: {
    readonly port: number;
    readonly credentialPath: string;
    readonly stateRoot: string;
    readonly clientSocketUrl: string;
    readonly forkCommit: string;
    readonly protocolVersion?: number;
  };
}

/**
 * Mirrors the sidecar smoke's input timings so a web observation and a socket observation of the
 * same delivery can be compared without accounting for two different deadlines.
 */
export const smokeInputConfig = {
  daemonCallDeadlineMilliseconds: 2_000,
  maxReplyFrameBytes: 1_048_576,
  deliveryTimeoutMilliseconds: 30_000,
  pollIntervalMilliseconds: 250,
  observationLines: 40,
} as const;

/**
 * The spawn budgets the sidecar runs under, and the numbers a live spawn observation derives its
 * own deadline from rather than guessing one. They match the sidecar's own daemon spawn smoke.
 */
export const smokeSpawnConfig = {
  startTimeoutMilliseconds: 60_000,
  readinessTimeoutMilliseconds: 30_000,
  daemonCallTimeoutMilliseconds: 10_000,
} as const;

export async function writeSidecarSmokeConfig(
  options: SidecarSmokeConfigOptions,
): Promise<string> {
  const configDirectory = join(options.configHome, "cairn");
  await mkdir(configDirectory, { recursive: true });
  const configPath = join(configDirectory, "config.json");
  const connector = options.connector;
  const smokeConfig = {
    sidecar: {
      bindHost: loopbackHost,
      port: options.sidecarPort,
      helloTimeoutMilliseconds: 2_000,
      allowedOrigins: [options.webOrigin],
      authToken: options.authToken,
      ...(connector === undefined ? {} : {
        fleet: {
          machines: [{ nodeId: options.nodeId, credentialPath: connector.credentialPath }],
          uplink: { bindHost: loopbackHost, port: connector.port },
          statePath: join(options.configHome, "fleet-state.json"),
        },
      }),
    },
    daemon: {
      baseUrl: `http://${loopbackHost}:1`,
      stateFeedUrl: options.stateFeedUrl,
      nodeId: options.nodeId,
    },
    lease: { ttlMilliseconds: options.leaseTtlMilliseconds ?? 60_000 },
    attach: {
      maxQueueBytes: 1_048_576,
      stalledSendTimeoutMilliseconds: 2_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
    },
    input: { ...smokeInputConfig },
    spawn: { ...smokeSpawnConfig },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: {
      heartbeatSilenceMilliseconds: 5_000,
      heartbeatIntervalMilliseconds: 1_000,
    },
    paths: {
      sessionRoot: join(options.configHome, "sessions"),
      corpusRoot: options.corpusRoot ?? join(options.configHome, "corpus"),
    },
    tunnel: { name: "smoke" },
    ...(connector === undefined ? {} : {
      connector: {
        paths: { stateRoot: connector.stateRoot },
        uplink: {
          url: `ws://${loopbackHost}:${String(connector.port)}/connector`,
          bindHost: loopbackHost,
          port: connector.port,
          credentialPath: connector.credentialPath,
          helloTimeoutMilliseconds: 5_000,
          keepaliveIntervalMilliseconds: 25_000,
          keepaliveTimeoutMilliseconds: 10_000,
          reconnectInitialDelayMilliseconds: 250,
          reconnectMaxDelayMilliseconds: 4_000,
        },
        daemon: {
          clientSocketUrl: connector.clientSocketUrl,
          protocolVersion: connector.protocolVersion ?? 20,
          forkCommit: connector.forkCommit,
          helloTimeoutMilliseconds: 5_000,
          maxFrameBytes: 4_194_304,
        },
        session: {
          defaultGeometryWidth: 111,
          defaultGeometryHeight: 26,
          maxPendingFrames: 256,
          maxPendingBytes: 1_048_576,
          reobserveBudget: 64,
          reobserveWindowMilliseconds: 60_000,
          baselineTimeoutMilliseconds: 10_000,
        },
      },
    }),
  };
  await writeFile(configPath, JSON.stringify(smokeConfig), "utf8");
  return configPath;
}

export function listeningPort(server: { address(): import("node:net").AddressInfo | string | null }): number {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Server has no listening port");
  return address.port;
}

export async function startListeningRuntime<
  Listener extends { address(): import("node:net").AddressInfo | string | null },
  Build extends { cleanup(): Promise<void> },
  Runtime,
>(
  start: () => Promise<Listener>,
  build: (port: number) => Promise<Build>,
  launch: (server: Listener, build: Build) => Promise<Runtime>,
  close: (server: Listener) => Promise<void>,
): Promise<Runtime> {
  const server = await start();
  let built: Build | undefined;
  try {
    built = await build(listeningPort(server));
    return await launch(server, built);
  } catch (error: unknown) {
    await close(server).catch(() => undefined);
    await built?.cleanup();
    throw error;
  }
}

export async function reservePort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, loopbackHost, () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Port reservation did not produce an address");
  }
  const port = address.port;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.close((error?: Error) => error === undefined ? resolvePromise() : rejectPromise(error));
  });
  return port;
}

export async function runCommand(
  command: string,
  argumentsList: readonly string[],
  workingDirectory: string,
  environment: NodeJS.ProcessEnv = {},
): Promise<void> {
  await execFileAsync(command, argumentsList, {
    cwd: workingDirectory,
    env: { ...process.env, ...environment },
    maxBuffer: 16 * 1024 * 1024,
  });
}

export async function waitForHttp(
  url: string,
  childProcess: ChildProcessWithoutNullStreams,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  let lastError = "not attempted";
  while (Date.now() < deadline) {
    if (childProcess.exitCode !== null) {
      throw new Error(`sidecar exited before healthz: ${lastError}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
      lastError = `HTTP ${String(response.status)}`;
    } catch (error: unknown) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error(`sidecar healthz did not become ready: ${lastError}`);
}

export async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.evaluate((themeName) => {
    document.documentElement.dataset.theme = themeName;
  }, theme);
}

export async function saveScreenshot(
  page: Page,
  outputDirectory: string,
  fileName: string,
): Promise<string> {
  const screenshotPath = resolve(outputDirectory, fileName);
  await page.screenshot({ path: screenshotPath, fullPage: true });
  console.log(`screenshot ${screenshotPath}`);
  return screenshotPath;
}

/**
 * A deep link such as /agents/<sessionId> has no file behind it, so an extensionless path serves
 * the SPA entry. Task 6.3 owns the same rewrite on the real static host.
 */
export async function startSpaStaticServer(outputDirectory: string): Promise<StaticServer> {
  const server = createHttpServer((request, response) => {
    void serveSpaRequest(request, response, outputDirectory).catch(() => {
      if (!response.headersSent) {
        response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      }
      response.end("Static server error");
    });
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, loopbackHost, () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("SPA static server did not expose an ephemeral port");
  }
  return { port: address.port, server };
}

export { closeStaticServer };

async function serveSpaRequest(
  request: IncomingMessage,
  response: ServerResponse,
  outputDirectory: string,
): Promise<void> {
  if (request.method === "GET" && request.url !== undefined) {
    const requestPathname = new URL(request.url, `http://${loopbackHost}`).pathname;
    if (requestPathname !== "/" && extname(requestPathname) === "") {
      await serveStaticRequest({ method: request.method, url: "/index.html" }, response, outputDirectory);
      return;
    }
  }
  await serveStaticRequest(request, response, outputDirectory);
}
