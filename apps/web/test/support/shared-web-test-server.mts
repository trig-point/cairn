import { errorMonitor, type EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { resolve } from "node:path";
import { createServer, type Connect, type Plugin, type ViteDevServer } from "vite";

import { createBrowserHarnessPlugins } from "./browser-harness-plugins.mts";

export type WebTestModuleRequestOutcome = "2xx" | "304" | "non-2xx" | "aborted";

export interface WebTestModuleRequestObservation {
  readonly path: string;
  readonly query: string;
  readonly status: number;
  readonly statusMessage: string;
  readonly outcome: WebTestModuleRequestOutcome;
}

export interface WebTestServerErrorObservation {
  readonly kind: "server" | "client";
  readonly message: string;
}

export interface WebTestServerDiagnostics {
  recording: boolean;
  goneClientCount: number;
  readonly log: (line: string) => void;
  readonly failure: AbortController;
  readonly moduleRequests: WebTestModuleRequestObservation[];
  readonly errors: WebTestServerErrorObservation[];
}

const IMMUTABLE_CACHE_CONTROL = "public, max-age=3600, immutable";
export const WEB_TEST_BLANK_PAGE_PATH = "/__cairn-test-blank.html";
const WEB_TEST_BLANK_PAGE_HTML = '<!doctype html><html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0, interactive-widget=resizes-content" /></head><body><div id="root"></div></body></html>';

/** Serves a blank document without main.tsx and marks OK GET/HEAD assets immutable for the test run. */
export function createWebTestStaticCachePlugin(): Plugin {
  return {
    name: "cairn-web-test-static-cache",
    enforce: "pre",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?", 1)[0] === WEB_TEST_BLANK_PAGE_PATH) {
          response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": IMMUTABLE_CACHE_CONTROL });
          response.end(WEB_TEST_BLANK_PAGE_HTML);
          return;
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          next();
          return;
        }
        const setHeader = response.setHeader.bind(response);
        const writeHead = response.writeHead.bind(response);
        response.setHeader = (name: string, value: number | string | readonly string[]) => {
          if (name.toLowerCase() === "cache-control") return setHeader(name, IMMUTABLE_CACHE_CONTROL);
          return setHeader(name, value);
        };
        response.writeHead = (statusCode: number, ...rest: unknown[]) => {
          const cacheable = statusCode === 200 || statusCode === 304;
          const headersIndex = typeof rest[0] === "string" ? 1 : 0;
          const headers = rest[headersIndex];
          if (cacheable) {
            setHeader("Cache-Control", IMMUTABLE_CACHE_CONTROL);
            if (headers !== null && typeof headers === "object" && !Array.isArray(headers)) {
              const filtered = Object.entries(headers as Record<string, unknown>).filter(([key]) => key.toLowerCase() !== "cache-control");
              rest[headersIndex] = Object.fromEntries([...filtered, ["Cache-Control", IMMUTABLE_CACHE_CONTROL]]);
            }
          } else if (String(response.getHeader("Cache-Control") ?? "").includes("immutable")) {
            response.removeHeader("Cache-Control");
          }
          return (writeHead as (...args: unknown[]) => typeof response)(statusCode, ...rest);
        };
        next();
      });
    },
  };
}

export async function createSharedWebTestViteServer(
  webRoot: string,
  diagnostics: WebTestServerDiagnostics,
  optimizedDependencies: readonly string[],
): Promise<ViteDevServer> {
  return createServer({
    configFile: resolve(webRoot, "vite.config.ts"),
    root: webRoot,
    clearScreen: false,
    logLevel: "info",
    plugins: [
      createWebTestStaticCachePlugin(),
      createWebTestServerDiagnosticsPlugin(diagnostics),
      ...createBrowserHarnessPlugins(),
    ],
    optimizeDeps: {
      include: [...optimizedDependencies],
      noDiscovery: true,
      force: true,
    },
    server: { host: "127.0.0.1", port: 0, hmr: false, ws: false },
  });
}

const moduleRequestPathPattern = /\.(?:[cm]?[jt]sx?|json|css|svg|wasm)$/u;
const moduleRequestQueryPattern = /[?&](?:import|raw|url|worker)(?:[=&]|$)/u;
const diagnosticDetailLimit = 50;

export function createWebTestServerDiagnostics(
  log: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`);
  },
): WebTestServerDiagnostics {
  return {
    recording: false,
    goneClientCount: 0,
    log,
    failure: new AbortController(),
    moduleRequests: [],
    errors: [],
  };
}

const goneClientErrorCodes = new Set(["EPIPE", "ECONNRESET"]);

// A browser that closed mid-response is not a server fault; the count keeps it visible.
function isGoneClientError(error: NodeJS.ErrnoException, socket: Socket): boolean {
  return socket.destroyed && error.code !== undefined && goneClientErrorCodes.has(error.code);
}

export function createWebTestServerDiagnosticsPlugin(
  diagnostics: WebTestServerDiagnostics,
): Plugin {
  const pendingModuleResponses = new WeakMap<Socket, Set<ServerResponse>>();
  return {
    name: "cairn-web-test-server-diagnostics",
    enforce: "pre",
    configureServer(server) {
      const middleware: Connect.NextHandleFunction = (request, response, next) => {
        if (!diagnostics.recording || request.url === undefined) {
          next();
          return;
        }

        const path = moduleRequestPath(request.url);
        const query = moduleRequestQuery(request.url);
        if (!isModuleRequest(path, request.url)) {
          next();
          return;
        }

        const pending = pendingModuleResponses.get(request.socket) ?? new Set<ServerResponse>();
        pendingModuleResponses.set(request.socket, pending);
        pending.add(response);
        let responseFinished = false;
        response.once("finish", () => {
          pending.delete(response);
          responseFinished = true;
          const outcome: WebTestModuleRequestOutcome = response.statusCode === 304
            ? "304"
            : response.statusCode >= 200 && response.statusCode < 300
            ? "2xx"
            : "non-2xx";
          diagnostics.moduleRequests.push({
            path,
            query,
            status: response.statusCode,
            statusMessage: response.statusMessage,
            outcome,
          });
        });
        response.once("close", () => {
          pending.delete(response);
          if (!responseFinished) {
            diagnostics.moduleRequests.push({
              path,
              query,
              status: response.statusCode,
              statusMessage: response.statusMessage,
              outcome: "aborted",
            });
          }
        });
        next();
      };

      server.middlewares.use(middleware);
      (server.httpServer as unknown as EventEmitter | null)?.on(errorMonitor, (error: Error) => {
        if (diagnostics.recording) {
          diagnostics.errors.push({ kind: "server", message: error.message });
          diagnostics.failure.abort(error);
        }
      });
      server.httpServer?.on("clientError", (error: NodeJS.ErrnoException, socket: Socket) => {
        if (diagnostics.recording && isGoneClientError(error, socket)) {
          diagnostics.goneClientCount += 1;
          diagnostics.log(
            `WEB_TEST_VITE_CLIENT_GONE count=${String(diagnostics.goneClientCount)} code=${error.code ?? ""}`,
          );
        } else if (diagnostics.recording) {
          diagnostics.errors.push({ kind: "client", message: error.message });
          // Browsers can reset idle sockets after their module responses have finished.
          if (error.code !== "ECONNRESET" || (pendingModuleResponses.get(socket)?.size ?? 0) > 0) {
            diagnostics.failure.abort(error);
          }
        }
        if (server.httpServer?.listenerCount("clientError") === 1) {
          if (socket.writable) {
            socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
          } else {
            socket.destroy();
          }
        }
      });
    },
  };
}

export function formatWebTestServerDiagnostics(
  childExitCode: number,
  diagnostics: WebTestServerDiagnostics,
): string {
  if (childExitCode === 0) {
    return "";
  }

  const successfulRequestCount = diagnostics.moduleRequests.filter(
    ({ outcome }) => outcome === "2xx",
  ).length;
  const notModifiedRequestCount = diagnostics.moduleRequests.filter(
    ({ outcome }) => outcome === "304",
  ).length;
  const failedRequestCount = diagnostics.moduleRequests.filter(
    ({ outcome }) => outcome === "non-2xx",
  ).length;
  const abortedRequestCount = diagnostics.moduleRequests.filter(
    ({ outcome }) => outcome === "aborted",
  ).length;
  const serverErrorCount = diagnostics.errors.filter(({ kind }) => kind === "server").length;
  const clientErrorCount = diagnostics.errors.filter(({ kind }) => kind === "client").length;
  const detailLines = [
    ...diagnostics.errors.map(({ kind, message }) =>
      `WEB_TEST_VITE_${kind === "server" ? "SERVER" : "CLIENT"}_ERROR message=${JSON.stringify(message)}`
    ),
    ...diagnostics.moduleRequests
      .filter(({ outcome }) => outcome !== "2xx" && outcome !== "304")
      .map(({ path, query, status, statusMessage, outcome }) =>
        `WEB_TEST_VITE_MODULE_REQUEST outcome=${outcome} path=${JSON.stringify(path)} query=${JSON.stringify(query)}${outcome === "aborted" ? "" : ` status=${String(status)}`} statusMessage=${JSON.stringify(statusMessage)}`
      ),
  ];
  const lines = [
    `WEB_TEST_VITE_DIAGNOSTICS requests=${String(diagnostics.moduleRequests.length)} 2xx=${String(successfulRequestCount)} 304=${String(notModifiedRequestCount)} non-2xx=${String(failedRequestCount)} aborted=${String(abortedRequestCount)} server-errors=${String(serverErrorCount)} client-errors=${String(clientErrorCount)} client-gone=${String(diagnostics.goneClientCount)}`,
    ...detailLines.slice(0, diagnosticDetailLimit),
  ];
  if (detailLines.length > diagnosticDetailLimit) {
    lines.push(
      `WEB_TEST_VITE_DIAGNOSTICS_DETAILS_OMITTED count=${String(detailLines.length - diagnosticDetailLimit)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function writeWebTestServerDiagnostics(
  childExitCode: number,
  diagnostics: WebTestServerDiagnostics,
  write: (summary: string) => void,
): void {
  const summary = formatWebTestServerDiagnostics(childExitCode, diagnostics);
  if (summary.length > 0) {
    write(summary);
  }
}

function moduleRequestPath(requestUrl: string): string {
  return requestUrl.split(/[?#]/u, 1)[0] ?? requestUrl;
}

function moduleRequestQuery(requestUrl: string): string {
  const queryIndex = requestUrl.indexOf("?");
  if (queryIndex === -1) {
    return "";
  }

  return requestUrl.slice(queryIndex).split("#", 1)[0] ?? "";
}

function isModuleRequest(path: string, requestUrl: string): boolean {
  return path.startsWith("/@")
    || path.includes("/.vite/deps/")
    || moduleRequestPathPattern.test(path)
    || moduleRequestQueryPattern.test(requestUrl);
}

export function sharedWebTestServerUrl(): string {
  const serverUrl = process.env.CAIRN_WEB_TEST_SERVER_URL;
  if (serverUrl === undefined || serverUrl.length === 0) {
    throw new Error("CAIRN_WEB_TEST_SERVER_URL is required for browser web tests");
  }

  return validateWebTestServerUrl(serverUrl);
}

export function validateWebTestServerUrl(serverUrl: string): string {
  if (serverUrl.length === 0) {
    throw new Error("CAIRN_WEB_TEST_SERVER_URL must not be empty");
  }
  const parsedUrl = new URL(serverUrl);
  if (parsedUrl.protocol !== "http:" || parsedUrl.hostname !== "127.0.0.1") {
    throw new Error(`Invalid CAIRN_WEB_TEST_SERVER_URL: ${serverUrl}`);
  }
  return parsedUrl.origin;
}
