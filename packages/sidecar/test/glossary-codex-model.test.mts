import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codexGlossaryModel, GLOSSARY_RESPONSE_MAX_BYTES } from "../src/glossary/codex-model.ts";
import { createGlossary, type GlossarySchedule } from "../src/glossary/index.ts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";

const ANSWER = "EBUSY is an error code meaning a resource is busy or in use.";
const request = { instructions: "fixed instructions", userText: "{\"term\":\"EBUSY\",\"context\":\"\"}" };

/** The event sequence a live Codex ingress streamed for a definition, trimmed to the fields the adapter reads. */
const CODEX_STREAM = ([
  ["codex.keepalive", { type: "codex.keepalive" }],
  ["response.created", { type: "response.created", sequence_number: 0, response: { status: "in_progress", model: "gpt-6-luna", output: [] } }],
  ["response.output_text.delta", { type: "response.output_text.delta", sequence_number: 5, delta: "EBUSY is" }],
  ["response.output_text.done", { type: "response.output_text.done", sequence_number: 31, text: ANSWER }],
  ["response.completed", { type: "response.completed", sequence_number: 34, response: { status: "completed", model: "gpt-6-luna" } }],
] as const satisfies readonly (readonly [string, object])[]).map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");

type Stub = Readonly<{ portPath: string; port: number; bodies: unknown[]; close: () => Promise<void> }>;

async function startStub(respond: (request: IncomingMessage, response: ServerResponse) => void): Promise<Stub> {
  const folder = await mkdtemp(join(tmpdir(), "cairn-glossary-codex-"));
  const bodies: unknown[] = [];
  const server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      bodies.push({ method: incoming.method, url: incoming.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown });
      respond(incoming, response);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const portPath = join(folder, "codex-ingress-port");
  await writeFile(portPath, `${String(port)}\n`);
  return {
    portPath, port, bodies,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await rm(folder, { recursive: true, force: true });
    },
  };
}

const reasonOf = (expected: string) => (error: unknown) => (error as { reason?: string }).reason === expected;

void test("the adapter posts a streamed Codex request to the ingress and reads the final text and served model", async () => {
  const stub = await startStub((_incoming, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(CODEX_STREAM);
  });
  try {
    const reply = await codexGlossaryModel(stub.portPath).complete(request, new AbortController().signal);
    assert.deepEqual(reply, { text: ANSWER, model: "gpt-6-luna" });
    assert.deepEqual(stub.bodies, [{
      method: "POST", url: "/backend-api/codex/responses",
      body: {
        model: "gpt-6-luna", instructions: "fixed instructions",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: request.userText }] }],
        stream: true, store: false,
      },
    }]);
  } finally {
    await stub.close();
  }
});

void test("each way the ingress fails maps to its own reason", async (context) => {
  const cases: readonly [string, (incoming: IncomingMessage, response: ServerResponse) => void][] = [
    ["http-503", (_incoming, response) => response.writeHead(503).end("busy")],
    ["invalid-reply", (_incoming, response) => response.writeHead(200).end("event: error\ndata: {\"type\":\"error\"}\n\n")],
    ["over-cap", (_incoming, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${"x".repeat(GLOSSARY_RESPONSE_MAX_BYTES)}\n\n`);
    }],
  ];
  for (const [reason, respond] of cases) {
    await context.test(reason, async () => {
      const stub = await startStub(respond);
      try {
        await assert.rejects(codexGlossaryModel(stub.portPath).complete(request, new AbortController().signal), reasonOf(reason));
      } finally {
        await stub.close();
      }
    });
  }
  await context.test("refused", async () => {
    const stub = await startStub(() => assert.fail("the stub was closed"));
    await stub.close();
    const folder = await mkdtemp(join(tmpdir(), "cairn-glossary-codex-"));
    try {
      const portPath = join(folder, "codex-ingress-port");
      await writeFile(portPath, String(stub.port));
      await assert.rejects(codexGlossaryModel(portPath).complete(request, new AbortController().signal), reasonOf("refused"));
      await assert.rejects(codexGlossaryModel(join(folder, "missing")).complete(request, new AbortController().signal), reasonOf("no-port-file"));
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
  await context.test("timeout", async () => {
    const controller = new AbortController();
    const stub = await startStub(() => controller.abort());
    try {
      await assert.rejects(codexGlossaryModel(stub.portPath).complete(request, controller.signal), reasonOf("timeout"));
    } finally {
      await stub.close();
    }
  });
});

void test("a redirect from the ingress is a failure and is not followed", async () => {
  const stub = await startStub((incoming, response) => {
    if (incoming.url === "/elsewhere") response.writeHead(200, { "content-type": "text/event-stream" }).end(CODEX_STREAM);
    else response.writeHead(302, { location: "/elsewhere" }).end();
  });
  try {
    await assert.rejects(codexGlossaryModel(stub.portPath).complete(request, new AbortController().signal), reasonOf("refused"));
    assert.deepEqual(stub.bodies.map((body) => (body as { url: string }).url), ["/backend-api/codex/responses"]);
  } finally {
    await stub.close();
  }
});

void test("a body that stalls after the headers is aborted when the deadline fires, and the reply is the fallback", {
  timeout: TEST_HANG_CEILING_MILLISECONDS,
}, async () => {
  let bodyStarted!: () => void;
  const started = new Promise<void>((resolve) => { bodyStarted = resolve; });
  let closed!: Promise<unknown>;
  const stub = await startStub((_incoming, response) => {
    closed = once(response, "close");
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("event: codex.keepalive\ndata: {\"type\":\"codex.keepalive\"}\n\n", () => bodyStarted());
  });
  const folder = await mkdtemp(join(tmpdir(), "cairn-glossary-codex-"));
  let fireDeadline: (() => void) | undefined;
  const schedule: GlossarySchedule = (_delayMs, callback) => {
    fireDeadline = callback;
    return () => undefined;
  };
  try {
    const lines: string[] = [];
    const glossary = createGlossary({ model: codexGlossaryModel(stub.portPath), cachePath: join(folder, "glossary-cache.json"),
      diagnostics: (line) => lines.push(line), schedule });
    const pending = glossary.define({ type: "glossary.define", requestId: "stalled", version: "1", term: "EBUSY", context: "" });
    await started;
    fireDeadline?.();
    assert.deepEqual(await pending, { type: "glossary.definition", requestId: "stalled",
      learnMoreUrl: "https://www.google.com/search?q=EBUSY", learnMoreLabel: "Search the web" });
    assert.deepEqual(lines, ["Glossary model unavailable: timeout"]);
    await closed;
  } finally {
    await stub.close();
    await rm(folder, { recursive: true, force: true });
  }
});
