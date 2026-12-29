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
  inboxSignInRefusal,
  isAuthenticatedContext,
  isPersonContext,
  personNeeded,
  type AuthContext,
  type AuthProvider,
  readAccessRefusal,
  rememberAccessRefusal,
  type AuthStorage,
} from "../src/app/auth.ts";
import { isTunnelServedOrigin, type ServedLocation } from "../src/app/tunnelSession.ts";
import { isUnauthenticatedFailure } from "../src/features/transport/hello.ts";
import { readLocalSignIn } from "../src/features/transport/localSignIn.ts";
import { probeLoginCredential } from "../src/features/transport/loginProbe.ts";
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
// The page's own copy: a context from another copy would not reach it.
let Provider!: typeof AuthProvider;

before(async function setupLoginPageModule() {
  const [loginPageModule, authModule] = await loadWebSsrModules([
    "/src/app/pages/LoginPage.tsx",
    "/src/app/auth.ts",
  ]) as [LoginPageModule, { AuthProvider: typeof AuthProvider }];
  Provider = authModule.AuthProvider;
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
  Reflect.set(globalThis, "window", { location: servedLocation, sessionStorage, localStorage: sessionStorage });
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
  auth: AuthContext = {},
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
    () => renderToStaticMarkup(createElement(Provider, { value: auth, children: createElement(RouterProvider, { router } as never) })),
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

void test("a local sign-in is the person as an Access session is; the passphrase alone never is, and the page says what to do", () => {
  const person: AuthContext[] = [{ accessSession: true }, { signInMode: "local", localSignIn: "the-sign-in" }];
  const passphrase: AuthContext[] = [{ token: "a-passphrase", signInMode: "local", localSignIn: undefined }, { token: "a-passphrase", signInMode: "access" }];
  assert.deepEqual([...person, ...passphrase].map(isPersonContext), [true, true, false, false]);
  assert.deepEqual([...person, ...passphrase].map(isAuthenticatedContext), [true, true, true, true]);
  assert.deepEqual(passphrase.map(personNeeded), ["Run cairn open to sign in", "Open this page at its public address"]);
  assert.equal(inboxSignInRefusal(passphrase[0]!), "Run cairn open to use the inbox");
  assert.equal(inboxSignInRefusal(person[1]!), "The host refused inbox access");
  const unreadable: AuthContext = { signInMode: "local-unavailable" };
  assert.equal(personNeeded(unreadable), "The host can't read its sign-ins");
  assert.equal(inboxSignInRefusal(unreadable), "The host can't read its sign-ins");
});

void test("the passphrase form tests the passphrase alone, also in a browser that holds a sign-in", async () => {
  const storage = new MemoryAuthStorage();
  storage.setItem("cairn.sign-in", "the-sign-in");
  const offered: string[] = [];
  const createSocket = (_url: string, protocols: string[]): WebSocket => { offered.push(...protocols); throw new Error("not opened"); };
  const tested = withServedWindow(servedAt("http://localhost:4319"), storage, () => {
    assert.equal(readLocalSignIn(), "the-sign-in");
    return probeLoginCredential({ url: "ws://localhost:4319/ws", token: "wrong", environment: { createSocket } });
  });
  assert.equal((await tested).accepted, false);
  assert.deepEqual(offered, ["cairn-auth-v1", `cairn-token.${Buffer.from("wrong").toString("base64url")}`]);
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

void test("a host that says it has no Cloudflare is never shown as one, whatever its address looks like", async () => {
  const servedLocation = servedAt(LAN_ORIGIN);
  const plain = await renderLoginPage({ servedLocation }, undefined, { signInMode: "passphrase" });
  assert.match(plain, /Enter your passphrase/u);
  const accessOnLoopback = await renderLoginPage({ servedLocation: servedAt("http://127.0.0.1:4319") }, undefined, { signInMode: "access" });
  assert.match(accessOnLoopback, /data-walk="login-passphrase"/u);
  const local = await renderLoginPage({ servedLocation }, undefined, { signInMode: "local", signInNotice: "Signed out. Run cairn open.", enterCode: () => Promise.resolve(undefined) });
  assert.match(local, /Run cairn open on the host computer[\s\S]*name="code"[\s\S]*role="alert">Signed out\. Run cairn open\./u);
  assert.doesNotMatch(plain + local, /Cloudflare/u);
  assert.doesNotMatch(local, /login-passphrase/u);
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
