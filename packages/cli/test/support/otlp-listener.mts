import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type test from "node:test";

type Received = { url: string | undefined; authorization: string | undefined; body: string };

/** A fake OTLP collector on loopback; stall leaves every request unanswered. */
export async function listener(context: test.TestContext, status = 200, stall = false) {
  const received: Received[] = [];
  let ready = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      received.push({ url: request.url, authorization: request.headers.authorization, body });
      ready.resolve();
      ready = Promise.withResolvers<void>();
      if (!stall) response.writeHead(status).end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => error ? reject(error) : resolve());
    });
  }
  context.after(close);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { received, nextRequest: () => ready.promise, endpoint: `http://127.0.0.1:${address.port}/collector/`, close };
}
