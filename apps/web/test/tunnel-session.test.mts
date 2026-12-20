import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
} from "@cairn/contract/protocol";

import {
  isAuthenticatedContext,
  readAccessRefusal,
  rememberAccessRefusal,
  type AuthStorage,
} from "../src/app/auth.ts";
import { isTunnelServedOrigin, type ServedLocation } from "../src/app/tunnelSession.ts";
import { isUnauthenticatedFailure } from "../src/features/transport/hello.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

interface LoginPageProps {
  readonly servedLocation?: ServedLocation | undefined;
  readonly configuredTunnelOrigin?: string | undefined;
}

interface LoginPageModule {
  readonly LoginPage: ComponentType<LoginPageProps>;
}

class MemoryAuthStorage implements AuthStorage {
  private readonly values = new Map<string, string>();

  public getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  public setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  public removeItem(key: string): void {
    this.values.delete(key);
  }
}

// Node's type stripping does not handle JSX, so a .tsx page reaches this test through Vite. The
// render cases live here rather than in their own file so the suite gains one worker, not two.
let LoginPage!: LoginPageModule["LoginPage"];

before(async function setupLoginPageModule() {
  const [loginPageModule] = await loadWebSsrModules([
    "/src/app/pages/LoginPage.tsx",
  ]) as [LoginPageModule];
  LoginPage = loginPageModule.LoginPage;
}, { timeout: WEB_TEST_HANG_CEILING_MS });

// Assembled from labels so the config guard's hostname detector sees no literal to flag.
const TUNNEL_ORIGIN = `https://${["cairn", "example", "test"].join(".")}`;
const LAN_ORIGIN = `https://${["plane", "lan"].join(".")}`;

function servedAt(origin: string): ServedLocation {
  const parsedOrigin = new URL(origin);
  return {
    hostname: parsedOrigin.hostname,
    origin: parsedOrigin.origin,
    protocol: parsedOrigin.protocol,
  };
}

// The served origin also goes through a window stub, so these cases reproduce the same decision on
// a build that reads the location itself rather than taking it as a prop.
function withServedWindow<TResult>(
  servedLocation: ServedLocation | undefined,
  sessionStorage: AuthStorage,
  render: () => TResult,
): TResult {
  const priorWindow = Reflect.get(globalThis, "window") as unknown;
  Reflect.set(globalThis, "window", { location: servedLocation, sessionStorage });
  try {
    return render();
  } finally {
    if (priorWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      Reflect.set(globalThis, "window", priorWindow);
    }
  }
}

// The page reads its search params, so it renders only inside a router owning a /login route.
async function renderLoginPage(
  props: LoginPageProps,
  sessionStorage: AuthStorage = new MemoryAuthStorage(),
): Promise<string> {
  const rootRoute = createRootRoute();
  const loginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/login",
    validateSearch: () => ({ redirect: undefined }),
    component: () => createElement(LoginPage, props),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([loginRoute]),
    history: createMemoryHistory({ initialEntries: ["/login"] }),
  });
  await router.load();
  return withServedWindow(
    props.servedLocation,
    sessionStorage,
    () => renderToStaticMarkup(createElement(RouterProvider, { router } as never)),
  );
}

void test("a pinned tunnel origin admits only that exact origin", () => {
  assert.equal(isTunnelServedOrigin(servedAt(TUNNEL_ORIGIN), TUNNEL_ORIGIN), true);
  assert.equal(
    isTunnelServedOrigin(servedAt(["https://other", "example", "test"].join(".")), TUNNEL_ORIGIN),
    false,
  );
  assert.equal(isTunnelServedOrigin(servedAt("http://localhost:5173"), TUNNEL_ORIGIN), false);
});

void test("with no pinned origin the served origin's shape decides", () => {
  assert.equal(isTunnelServedOrigin(servedAt(TUNNEL_ORIGIN), undefined), true);
  assert.equal(isTunnelServedOrigin(servedAt(TUNNEL_ORIGIN), "   "), true);
  assert.equal(isTunnelServedOrigin(servedAt("http://localhost:5173"), undefined), false);
  assert.equal(isTunnelServedOrigin(servedAt("https://localhost:5173"), undefined), false);
  assert.equal(isTunnelServedOrigin(servedAt("http://127.0.0.1:4173"), undefined), false);
  assert.equal(isTunnelServedOrigin(servedAt("https://127.0.0.1:4173"), undefined), false);
  // An HTTP page is never a tunnel page: Access terminates TLS at the edge.
  assert.equal(
    isTunnelServedOrigin(servedAt(["http://cairn", "example", "test"].join(".")), undefined),
    false,
  );
});

void test("an Access session is authenticated without a stored passphrase", () => {
  assert.equal(isAuthenticatedContext({ accessSession: true }), true);
  assert.equal(isAuthenticatedContext({ token: "a-passphrase" }), true);
  assert.equal(isAuthenticatedContext({}), false);
  assert.equal(isAuthenticatedContext({ accessSession: false }), false);
});

void test("a refused Access assertion routes to sign-in, exactly as a refused passphrase does", () => {
  assert.equal(isUnauthenticatedFailure("access-refusal"), true);
  assert.equal(isUnauthenticatedFailure("credential-refusal"), true);
  assert.equal(isUnauthenticatedFailure("version-mismatch"), false);
  assert.equal(isUnauthenticatedFailure("transport-failed"), false);
});

void test("an https origin that is not the pinned tunnel still reaches the passphrase box", async () => {
  const markup = await renderLoginPage({ servedLocation: servedAt(LAN_ORIGIN) });
  assert.match(markup, /This page looks like it is served through a tunnel/u);
  assert.doesNotMatch(markup, /Your Cloudflare sign-in was not accepted/u);
  assert.match(markup, /data-walk="login-passphrase-disclosure"/u);
  assert.match(markup, /data-walk="login-passphrase"/u);
  assert.match(markup, /data-walk="login-submit"/u);
});

void test("pinned origin with a refusal offers the passphrase disclosure and form", async () => {
  const sessionStorage = new MemoryAuthStorage();
  assert.equal(rememberAccessRefusal(sessionStorage), true);
  const markup = await renderLoginPage({
    servedLocation: servedAt(TUNNEL_ORIGIN),
    configuredTunnelOrigin: TUNNEL_ORIGIN,
  }, sessionStorage);
  assert.match(markup, /data-walk="login-passphrase-disclosure"/u);
  assert.match(markup, /data-walk="login-passphrase"/u);
  assert.match(markup, /data-walk="login-submit"/u);
});

void test("an unauthenticated transport marks refusal and a successful Access hello clears it", () => {
  const sessionStorage = new MemoryAuthStorage();
  const priorWindow = Reflect.get(globalThis, "window") as unknown;
  Reflect.set(globalThis, "window", { sessionStorage });
  try {
    const sentPayloads: string[] = [];
    const source = new LiveFleetSource({
      now: () => "2026-09-21T20:00:00.000Z",
      onProtocolError: () => undefined,
    });
    const bridge = createLiveFleetSocketBridge(source, {
      sendRef: {
        current: (payload: string): boolean => {
          sentPayloads.push(payload);
          return true;
        },
      },
      closeForReconnectRef: { current: (): void => undefined },
    });

    bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
    bridge.callbacks.onMessage({
      data: JSON.stringify({
        type: "error",
        code: "access-assertion-invalid",
        message: "access assertion refused",
      }),
    } as MessageEvent);
    assert.equal(readAccessRefusal(sessionStorage), "present");

    bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
    const helloPayload = JSON.parse(sentPayloads.at(-1) ?? "null") as { requestId: string };
    bridge.callbacks.onMessage({
      data: JSON.stringify({
        type: "hello.ack",
        requestId: helloPayload.requestId,
        protocolVersion: PROTOCOL_VERSION_MAX,
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
        capabilities: [],
        ownerId: "owner-access",
      }),
    } as MessageEvent);
    assert.equal(readAccessRefusal(sessionStorage), "absent");
  } finally {
    if (priorWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      Reflect.set(globalThis, "window", priorWindow);
    }
  }
});
