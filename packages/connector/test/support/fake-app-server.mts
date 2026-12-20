import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import {
  CodexAppServer,
  type AppServerChild,
  type AppServerLaunch,
  type CodexAppServerOptions,
} from "../../src/transcript/codex/app-server.ts";
import { ManualTimer } from "./manual-timer.mts";

export const FAKE_THREAD_ID = "01a0ede1-7102-7b33-a371-0587ae9a5f35";
export const FAKE_CODEX_HOME = "/srv/operator/.codex";
export const NIL_THREAD_ID = "00000000-0000-0000-0000-000000000000";

export type Reply = (request: Record<string, unknown>) => string | undefined;

/** A stdio app-server stand-in: it answers each request line with what `reply` returns. */
export class FakeAppServer extends EventEmitter {
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly pid = 4242;
  public readonly requests: Record<string, unknown>[] = [];
  public reaped = 0;
  public exited = false;

  public constructor(reply: Reply) {
    super();
    this.stdin.setEncoding("utf8");
    let buffer = "";
    this.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const request = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
        buffer = buffer.slice(newline + 1);
        this.requests.push(request);
        const answer = reply(request);
        if (answer !== undefined) {
          this.stdout.write(`${answer}\n`);
        }
        newline = buffer.indexOf("\n");
      }
    });
  }

  public exit(code = 0): void {
    if (!this.exited) {
      this.exited = true;
      this.emit("exit", code);
    }
  }

  /** Sends a raw line, for a reply the reply function withheld. */
  public send(line: string): void {
    this.stdout.write(`${line}\n`);
  }

  public methods(): readonly unknown[] {
    return this.requests.map((request) => request.method);
  }
}

export function standardReply(overrides: Partial<Record<string, (id: unknown) => string | undefined>> = {}): Reply {
  return (request) => {
    const method = String(request.method);
    const override = overrides[method];
    if (override !== undefined) {
      return override(request.id);
    }
    switch (method) {
      case "initialize":
        return JSON.stringify({
          id: request.id,
          result: { userAgent: "cairn-connector/0.159.0 (Test OS; arm64)", codexHome: FAKE_CODEX_HOME },
        });
      case "thread/items/list":
        return isNilThread(request)
          ? JSON.stringify({ error: { code: -32601, message: "thread/items/list is not supported yet" }, id: request.id })
          : JSON.stringify({ id: request.id, result: { data: [], nextCursor: null } });
      case "thread/start":
        return JSON.stringify({ id: request.id, result: { thread: { id: FAKE_THREAD_ID, turns: [] } } });
      case "thread/inject_items":
      case "thread/archive":
        return JSON.stringify({ id: request.id, result: {} });
      default:
        return undefined;
    }
  };
}

function isNilThread(request: Record<string, unknown>): boolean {
  const params = request.params as Record<string, unknown> | undefined;
  return params?.threadId === NIL_THREAD_ID;
}

export const FAKE_IDLE_MS = 7_000;
export const FAKE_WORKING_DIRECTORY = "/srv/operator";

/**
 * A supervisor whose every start spawns a fresh FakeAppServer answering with `reply`, on a timer
 * the test steps. A reaped child exits at once, as a killed process tree would.
 */
export function fakeAppServerWorld(reply: Reply = standardReply(), overrides: Partial<CodexAppServerOptions> = {}) {
  const timer = new ManualTimer();
  const children: FakeAppServer[] = [];
  const launches: AppServerLaunch[] = [];
  const diagnostics: string[] = [];
  const onDiagnostic = (message: string): void => {
    diagnostics.push(message);
  };
  const server = new CodexAppServer({
    executablePath: "/opt/codex/bin/codex",
    codexHome: FAKE_CODEX_HOME,
    codexHomeSource: "config",
    workingDirectory: FAKE_WORKING_DIRECTORY,
    idleStopMilliseconds: FAKE_IDLE_MS,
    clientVersion: "test",
    timer,
    onDiagnostic,
    platform: "linux",
    env: { PATH: "/usr/bin" },
    // The fake's pid is not a real process group; its exit is the whole tree's.
    processGroupAlive: () => false,
    startChild: (launch) => {
      launches.push(launch);
      const child = new FakeAppServer(reply);
      children.push(child);
      return child as unknown as AppServerChild;
    },
    reapChild: (child) => {
      const fake = child as unknown as FakeAppServer;
      fake.reaped += 1;
      fake.exit();
    },
    ...overrides,
  });
  return { server, timer, children, launches, diagnostics, onDiagnostic };
}

/**
 * A thread-server factory: every startServer() builds a fresh supervisor, as each thread create
 * and archive does, over one shared timer and child list. A reaped child exits at once unless
 * overridden.
 */
export function fakeThreadServers(reply: Reply = standardReply(), overrides: Partial<CodexAppServerOptions> = {}) {
  const timer = new ManualTimer();
  const children: FakeAppServer[] = [];
  const diagnostics: string[] = [];
  const onDiagnostic = (message: string): void => {
    diagnostics.push(message);
  };
  const servers: CodexAppServer[] = [];
  const launches: AppServerLaunch[] = [];
  const startServer = (configArgs: readonly string[] = []): CodexAppServer => {
    const server = new CodexAppServer({
      executablePath: "/opt/codex/bin/codex",
      configArgs,
      codexHome: FAKE_CODEX_HOME,
      codexHomeSource: "config",
      workingDirectory: FAKE_WORKING_DIRECTORY,
      idleStopMilliseconds: FAKE_IDLE_MS,
      clientVersion: "test",
      timer,
      onDiagnostic,
      platform: "linux",
      env: { PATH: "/usr/bin" },
      processGroupAlive: () => false,
      startChild: (launch) => {
        const child = new FakeAppServer(reply);
        children.push(child);
        launches.push(launch);
        return child as unknown as AppServerChild;
      },
      reapChild: (child) => {
        const fake = child as unknown as FakeAppServer;
        fake.reaped += 1;
        fake.exit();
      },
      ...overrides,
    });
    servers.push(server);
    return server;
  };
  return { startServer, servers, children, launches, timer, diagnostics, onDiagnostic };
}
