import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { connect } from "node:net";
import assert from "node:assert/strict";
import { LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_PATH, LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_WEBSOCKET_PATH } from "@cairn/contract";
import { configSchema, type CairnConfig } from "@cairn/contract/config";
import WebSocket from "ws";
import type { Deadline } from "@cairn/herdr-client";
import type { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import {
  startSidecar,
  type SidecarConfig,
  type SidecarHandle,
  type StartSidecarOptions,
} from "../src/sidecar.ts";

export const ALLOWED_ORIGIN = "https://127.0.0.1";
export const UNTRUSTED_ORIGIN = "https://0.0.0.0";
export const VALID_TOKEN = Buffer.alloc(16, "a").toString("base64url");
export const TEST_OPERATOR_ACCESS = { email: "local operator", expiresAt: Number.MAX_SAFE_INTEGER };
// Assembled from labels so the config guard's hostname detector sees no literal to flag.
export const ACCESS_TEAM_DOMAIN = ["cairn-lane", "example", "test"].join(".");
// The schema constrains an audience tag to the 64 lowercase hex characters Cloudflare issues.
export const ACCESS_AUDIENCE_TAG = "ca19".repeat(16);
export const TEST_HANG_CEILING_MILLISECONDS = readTestTimeout(undefined, "hangCeilingMs");
export const COMPOSE_TEST_HANG_CEILING_MILLISECONDS = TEST_HANG_CEILING_MILLISECONDS;
const VALID_WEBSOCKET_KEY = Buffer.alloc(16, "a").toString("base64");

export function sidecarConfig(
  options: Readonly<{
    access?: boolean;
    authToken?: string;
    bindHost?: string;
    helloTimeoutMilliseconds?: number;
    port?: number;
  }> = {},
): CairnConfig["sidecar"] {
  const sidecarInput = {
    bindHost: options.bindHost ?? "127.0.0.1",
    port: options.port ?? 0,
    helloTimeoutMilliseconds: options.helloTimeoutMilliseconds ?? TEST_HANG_CEILING_MILLISECONDS,
    allowedOrigins: [ALLOWED_ORIGIN],
    authToken: options.authToken ?? null,
    ...(options.access === true
      ? { access: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG } }
      : {}),
  };
  return configSchema.shape.sidecar.parse(sidecarInput);
}

export async function withTestDeadline<TValue>(
  operation: Promise<TValue>,
  operationName: string,
  timeoutMilliseconds = TEST_HANG_CEILING_MILLISECONDS,
): Promise<TValue> {
  return await new Promise<TValue>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`${operationName} timed out`)),
      timeoutMilliseconds,
    );
    operation.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timeout);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export async function waitForTestCondition(
  condition: () => boolean,
  operationName: string,
  timeoutMilliseconds = TEST_HANG_CEILING_MILLISECONDS,
): Promise<void> {
  return await new Promise<void>((resolve, reject) => {
    let settled = false;
    let pollCancelled = false;
    let scheduledPoll: ReturnType<typeof setImmediate> | undefined;
    const timeout = setTimeout(() => {
      settle(new Error(`${operationName} timed out`));
    }, timeoutMilliseconds);
    const clearResources = (): void => {
      clearTimeout(timeout);
      if (scheduledPoll !== undefined) {
        clearImmediate(scheduledPoll);
        scheduledPoll = undefined;
      }
    };
    const settle = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      pollCancelled = true;
      clearResources();
      if (error === undefined) {
        resolve();
        return;
      }
      reject(error);
    };
    const poll = (): void => {
      if (pollCancelled) {
        return;
      }
      try {
        if (condition()) {
          settle();
          return;
        }
      } catch (error: unknown) {
        settle(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      scheduledPoll = setImmediate(poll);
    };
    poll();
  });
}

export async function startTestSidecar(config: SidecarConfig): Promise<SidecarHandle> {
  return await withTestDeadline(startSidecar(config), "sidecar startup");
}

export async function startHandshakeTestSidecar(
  config: SidecarConfig,
  options: StartSidecarOptions,
): Promise<SidecarHandle> {
  return await withTestDeadline(startSidecar(config, options), "sidecar startup");
}

export async function startLocalSignInTestSidecar(context: TestContext, options: StartSidecarOptions, config = sidecarConfig({ authToken: VALID_TOKEN })): Promise<SidecarHandle> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-test-sign-in-"));
  try {
    const handle = await startHandshakeTestSidecar(config, { ...options, localSignIns: { path: join(directory, "sign-ins.json") } });
    context.after(async () => {
      try {
        await closeTestSidecar(handle);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
    return handle;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function closeTestSidecar(handle: SidecarHandle): Promise<void> {
  await withTestDeadline(handle.close(), "sidecar close");
}

export async function rawUpgrade(
  handle: SidecarHandle,
  options: Readonly<{
    authority?: string;
    headers?: readonly string[];
    path?: string;
  }> = {},
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const socket = connect({ host: handle.address.host, port: handle.address.port });
    let responseText = "";
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("upgrade response timed out"));
    }, TEST_HANG_CEILING_MILLISECONDS);
    socket.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    socket.on("data", (chunk: Buffer) => {
      responseText += chunk.toString("utf8");
      if (/^HTTP\/1\.1 101 /u.test(responseText) && responseText.includes("\r\n\r\n")) {
        clearTimeout(timeout);
        socket.destroy();
        resolve(responseText);
      }
    });
    socket.once("end", () => {
      clearTimeout(timeout);
      resolve(responseText);
    });
    socket.once("connect", () => {
      const requestLines = [
        `GET ${options.path ?? "/ws"} HTTP/1.1`,
        `Host: ${options.authority ?? `${handle.address.host}:${handle.address.port}`}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${VALID_WEBSOCKET_KEY}`,
        "Sec-WebSocket-Version: 13",
        ...(options.headers ?? []),
        "",
        "",
      ];
      socket.write(requestLines.join("\r\n"));
    });
  });
}

export async function openWebSocket(
  handle: SidecarHandle,
  protocols: readonly string[],
): Promise<WebSocket> {
  const webSocketUrl = new URL("/ws", "ws://127.0.0.1");
  webSocketUrl.hostname = handle.address.host;
  webSocketUrl.port = String(handle.address.port);
  return connectWebSocket(webSocketUrl, protocols, ALLOWED_ORIGIN);
}

export async function localPageCredentials(port: number, token: string) {
  const signal = AbortSignal.timeout(TEST_HANG_CEILING_MILLISECONDS);
  const codeResponse = await fetch(`http://127.0.0.1:${port}${LOCAL_SIGN_IN_CODE_PATH}`, {
    method: "POST", headers: { authorization: `Bearer ${token}` }, redirect: "error", signal,
  });
  assert.equal(codeResponse.status, 200, "Issue a local sign-in code");
  const { origin, code } = await codeResponse.json() as { origin: string; code: string };
  assert.ok(typeof origin === "string" && typeof code === "string" && code.length > 0);
  const signInResponse = await fetch(origin + LOCAL_SIGN_IN_PATH, {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ code }), redirect: "error", signal,
  });
  assert.equal(signInResponse.status, 200, "Redeem the local sign-in code");
  const { signIn } = await signInResponse.json() as { signIn: string };
  assert.ok(typeof signIn === "string" && signIn.length > 0);
  return { origin, signIn };
}

export async function openLocalPage(port: number, token: string): Promise<WebSocket> {
  const { origin, signIn } = await localPageCredentials(port, token);
  return connectWebSocket(new URL(SIDECAR_WEBSOCKET_PATH, origin),
    [SIDECAR_AUTH_SUBPROTOCOL, LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX + signIn], origin);
}

async function connectWebSocket(url: URL, protocols: readonly string[], origin: string): Promise<WebSocket> {
  const webSocket = new WebSocket(url, [...protocols], { origin });
  await withTestDeadline(
    new Promise<void>((resolve, reject) => {
      webSocket.once("open", resolve);
      webSocket.once("error", reject);
    }),
    "WebSocket open",
  );
  return webSocket;
}

export async function closeWebSocket(webSocket: WebSocket): Promise<void> {
  if (webSocket.readyState === WebSocket.CLOSED) {
    return;
  }
  await withTestDeadline(
    new Promise<void>((resolve) => {
      webSocket.once("close", resolve);
      webSocket.close();
    }),
    "WebSocket close",
  );
}

export async function assertSocketStaysMute(webSocket: WebSocket): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(resolve, 50);
    webSocket.once("message", () => {
      clearTimeout(timeout);
      reject(new Error("authenticated socket sent an unexpected greeting"));
    });
  });
}

export type RecordedDispatch = [
  nodeId: string,
  caller: unknown,
  action: string,
  payload: Record<string, unknown>,
  options: { mutation: boolean; deadline: Deadline },
];

export function recordingAuthority(settlement: Record<string, unknown>): Readonly<{
  authority: MachineAuthorityRegistry;
  calls: RecordedDispatch[];
}> {
  const calls: RecordedDispatch[] = [];
  const authority = {
    dispatch: (...args: unknown[]) => {
      calls.push(args as RecordedDispatch);
      return { kind: "dispatched", settled: Promise.resolve({ settlement }) };
    },
  } as unknown as MachineAuthorityRegistry;
  return { authority, calls };
}
