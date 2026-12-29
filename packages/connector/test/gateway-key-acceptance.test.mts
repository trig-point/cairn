import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Socket } from "node:net";
import test from "node:test";
import { codexLbVerdict, systemKeyVerdictProbes, teamClaudeVerdict } from "../src/model-gateway/acceptance.ts";

const options = { timeout: 10_000 };
const KEY = "fixture-key:check:test:0001";

async function connectServer(statusLine: string): Promise<Readonly<{ port: number; requests: string[]; close: () => Promise<void> }>> {
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("data", (chunk: Buffer) => {
      requests.push(chunk.toString("latin1"));
      socket.write(`${statusLine}\r\n\r\n`);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, "close");
    },
  };
}

void test("the TeamClaude probe passes the key as a bearer proxy credential: 200 accepts, 407 rejects, anything else is unknown", options, async () => {
  const servers = await Promise.all(["HTTP/1.1 200 Connection Established", "HTTP/1.1 407 Proxy Authentication Required", "HTTP/1.1 502 Bad Gateway"]
    .map(connectServer));
  try {
    assert.deepEqual(await Promise.all(servers.map(async (server) => await teamClaudeVerdict(server.port, KEY))), ["accepted", "rejected", "unknown"]);
    assert.match(servers[0]?.requests[0] ?? "", /^CONNECT api\.anthropic\.com:443 HTTP\/1\.1\r\n/u);
    assert.ok(servers[0]?.requests[0]?.includes(`Proxy-Authorization: Bearer ${KEY}\r\n`));
  } finally {
    await Promise.all(servers.map(async (server) => await server.close()));
  }
});

void test("the codex-lb probe reads the model list with the key: 2xx accepts, 401 rejects, anything else is unknown", options, async () => {
  const seen: Array<string | undefined> = [];
  const statuses = new Map([[`Bearer ${KEY}`, 200], ["Bearer fixture-key:someone:else", 401]]);
  const server = createHttpServer((request, response) => {
    seen.push(request.headers.authorization);
    response.writeHead(statuses.get(request.headers.authorization ?? "") ?? 500).end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  try {
    assert.equal(await codexLbVerdict(port, KEY), "accepted");
    assert.equal(await codexLbVerdict(port, "fixture-key:someone:else"), "rejected");
    assert.equal(await codexLbVerdict(port, "fixture-key:server:error"), "unknown");
    assert.deepEqual(seen, [`Bearer ${KEY}`, "Bearer fixture-key:someone:else", "Bearer fixture-key:server:error"]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

void test("Gemini's model catalog distinguishes acceptance, 401 and another failure", options, async () => {
  const seen: string[] = [];
  const statuses = [200, 401, 503];
  const server = createHttpServer((request, response) => {
    seen.push(request.url ?? "");
    response.writeHead(request.headers.authorization === `Bearer ${KEY}` ? statuses.shift()! : 403).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  try {
    const results = [];
    for (const status of ["accepted", "rejected", "unknown"]) {
      results.push(await systemKeyVerdictProbes.gemini(port, KEY, options.timeout - 0.25));
      assert.equal(results.at(-1), status);
    }
    assert.deepEqual(seen, ["/v1beta/models", "/v1beta/models", "/v1beta/models"]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

void test("catalog probes send no request while transport debugging is enabled", options, async context => {
  const before = process.env.NODE_DEBUG;
  context.after(() => { if (before === undefined) delete process.env.NODE_DEBUG; else process.env.NODE_DEBUG = before; });
  process.env.NODE_DEBUG = "http";
  let requests = 0;
  const server = createHttpServer((_request, response) => {
    requests++;
    response.writeHead(401).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  try {
    assert.equal(await codexLbVerdict(port, KEY), "unknown");
    assert.equal(await systemKeyVerdictProbes.gemini(port, KEY, options.timeout), "unknown");
    assert.equal(requests, 0);
  } finally {
    server.close();
    await once(server, "close");
  }
});

void test("a probe of a port nothing listens on is unknown, never accepted or rejected", options, async () => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  server.close();
  await once(server, "close");
  assert.equal(await teamClaudeVerdict(port, KEY), "unknown");
  assert.equal(await codexLbVerdict(port, KEY), "unknown");
});

