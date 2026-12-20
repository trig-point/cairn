import assert from "node:assert/strict";
import { SETUP_CLOUDFLARE_API } from "@cairn/contract/config";

export type CloudflareApiCall = { path: string; method: string; body: unknown };
export type CloudflareApiRoute = (url: URL, request: RequestInit | undefined, method: string) => Response | Promise<Response>;
export type CloudflareApiFixture = {
  dns: { id: string; name: string; content: string };
  app: { id: string; aud: string; allowed_idps: string[] };
  policy: { include: { email: { email: string } }[] };
  zone: { id: string; name: string; account: { id: string } };
  organization: { auth_domain: string };
};

type StatefulCloudflareApiState = {
  recorded: CloudflareApiFixture;
  tunnelId: string;
  tunnel: unknown;
  secret: string;
  app: unknown;
  /** Access applications someone else made in the account. */
  others: unknown[];
  failReady: boolean;
  onTunnel: (() => void) | undefined;
  dns: Map<string, unknown>;
  gone: Map<string, unknown>;
  writes: string[];
};

const success = (result: unknown) => Response.json({ success: true, errors: [], result });

export function createCloudflareApiFake(token: string, route: CloudflareApiRoute) {
  const calls: CloudflareApiCall[] = [];
  const fetcher: typeof fetch = (input, request) => {
    const url = input instanceof URL ? input : new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, new URL(SETUP_CLOUDFLARE_API).origin);
    assert.equal(request?.redirect, "error");
    assert.equal(new Headers(request?.headers).get("Authorization"), `Bearer ${token}`);
    const method = request?.method ?? "GET";
    calls.push({ path: `${url.pathname}${url.search}`, method, body: typeof request?.body === "string" ? JSON.parse(request.body) as unknown : undefined });
    return Promise.resolve(route(url, request, method));
  };
  return { fetcher, calls };
}

export function createQueuedCloudflareApiFake(token: string, replies: (Response | Error)[]) {
  return {
    ...createCloudflareApiFake(token, () => {
      const next = replies.shift();
      assert.ok(next, "unexpected API call");
      if (next instanceof Error) return Promise.reject(next);
      return next;
    }),
    replies,
  };
}

function tunnelReply(path: string, request: RequestInit | undefined, method: string, state: StatefulCloudflareApiState): Response {
  if (method === "POST") {
    assert.ok(typeof request?.body === "string");
    const body = JSON.parse(request.body) as { name: string; tunnel_secret: string };
    state.secret = body.tunnel_secret;
    state.tunnel = { id: state.tunnelId, account_tag: state.recorded.zone.account.id, name: body.name, config_src: "local", deleted_at: null };
    state.onTunnel?.();
    return success(state.tunnel);
  }
  if (path.endsWith("/connections")) return success([]);
  const id = path.split("/").at(-1)!;
  if (id !== "cfd_tunnel" && id !== "token" && id !== state.tunnelId) {
    const gone = state.gone.get(id);
    return gone === undefined ? Response.json({ success: false, errors: [{ code: 1003, message: "tunnel not found" }], result: null }, { status: 404 }) : success(gone);
  }
  if (path.endsWith("/token")) return success(Buffer.from(JSON.stringify({ a: state.recorded.zone.account.id, t: state.tunnelId, s: state.secret })).toString("base64"));
  return success(path.endsWith(state.tunnelId) ? state.tunnel : state.tunnel === undefined ? [] : [state.tunnel]);
}

function dnsReply(url: URL, request: RequestInit | undefined, method: string, state: StatefulCloudflareApiState): Response {
  if (method === "PATCH") {
    assert.ok(typeof request?.body === "string");
    const id = url.pathname.split("/").at(-1);
    const [name, existing] = [...state.dns].find(([, entry]) => (entry as { id: string }).id === id) ?? assert.fail(`Unknown DNS record ${id}`);
    const record = { ...existing as object, ...JSON.parse(request.body) as object };
    state.dns.set(name, record);
    return success(record);
  }
  if (method === "POST") {
    assert.ok(typeof request?.body === "string");
    const body = JSON.parse(request.body) as { name: string };
    const record = { ...state.recorded.dns, ...body };
    state.dns.set(body.name, record);
    return success(record);
  }
  const record = state.dns.get(url.searchParams.get("name")!);
  return success(record === undefined ? [] : [record]);
}

function accessReply(path: string, method: string, state: StatefulCloudflareApiState): Response {
  const recorded = state.recorded;
  if (path.endsWith("/access/organizations")) return success(recorded.organization);
  if (path.endsWith("/access/identity_providers")) return success([{ id: recorded.app.allowed_idps[0], name: "Test", type: "onetimepin", config: {} }]);
  if (path.endsWith("/policies")) return success([recorded.policy]);
  if (path.endsWith("/apps")) {
    if (method === "POST") { state.app = recorded.app; return success(state.app); }
    return success([...state.app === undefined ? [] : [state.app], ...state.others]);
  }
  if (path.endsWith(`/apps/${recorded.app.id}`)) return success(state.app);
  assert.fail(`Unexpected request: ${method} ${path}`);
}

function statefulRoute(url: URL, request: RequestInit | undefined, method: string, state: StatefulCloudflareApiState): Response {
  const path = url.pathname;
  if (method !== "GET") state.writes.push(path);
  if (path.endsWith("/user/tokens/verify")) return success({ id: state.recorded.zone.account.id, status: "active" });
  if (path.endsWith("/accounts")) return success(state.failReady ? [] : [{ id: state.recorded.zone.account.id, name: "Test" }]);
  if (path.endsWith("/zones")) return success([state.recorded.zone]);
  if (path.includes("/cfd_tunnel")) return tunnelReply(path, request, method, state);
  if (path.includes("/dns_records")) return dnsReply(url, request, method, state);
  return accessReply(path, method, state);
}

export function createStatefulCloudflareApiFake(token: string, recorded: CloudflareApiFixture) {
  const state: StatefulCloudflareApiState = { recorded, tunnelId: recorded.dns.content.split(".")[0]!, tunnel: undefined, secret: "",
    app: undefined, others: [], failReady: false, onTunnel: undefined, dns: new Map(), gone: new Map(), writes: [] };
  const api = createCloudflareApiFake(token, (url, request, method) => statefulRoute(url, request, method, state));
  return { ...api, writes: state.writes, others: state.others, dns: state.dns, gone: state.gone, tunnelId: state.tunnelId,
    /** What an uninstall left in Cloudflare: a tunnel with its secret, and the Access application. */
    leave: (left: { tunnel?: unknown; secret?: string; app?: boolean }) => {
      if (left.tunnel !== undefined) state.tunnel = left.tunnel;
      if (left.secret !== undefined) state.secret = left.secret;
      if (left.app === true) state.app = state.recorded.app;
    },
    get failReady() { return state.failReady; },
    set failReady(value: boolean) { state.failReady = value; },
    get onTunnel() { return state.onTunnel; },
    set onTunnel(value: (() => void) | undefined) { state.onTunnel = value; } };
}
