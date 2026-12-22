import assert from "node:assert/strict";
import test from "node:test";

import { clientMessageSchema, parseServerMessage, type ClientMessage } from "@cairn/contract";

import { createTerminalTransport } from "../src/features/transport/terminals.ts";

const ROW = { id: "one", nodeId: "mac", folder: "/work/build", label: "build", openedAt: 1, state: "open",
  paneId: "p1", terminalId: "t1" } as const;

function connected() {
  const sent: ClientMessage[] = [];
  const transport = createTerminalTransport((text) => { sent.push(clientMessageSchema.parse(JSON.parse(text))); return true; });
  transport.connect();
  const listRequest = sent[0];
  assert.equal(listRequest?.type, "terminal.list.subscribe");
  const receive = (message: Record<string, unknown>) => transport.receive(parseServerMessage(message));
  const list = (...terminals: unknown[]) => receive({ type: "terminal.list", requestId: listRequest.requestId, terminals });
  const lastId = () => (sent.at(-1) as Readonly<{ requestId: string }>).requestId;
  return { sent, transport, client: transport.client, receive, list, listRequest, lastId };
}

void test("the list is asked for on each connection and dropped with it", () => {
  const { transport, client, list, sent } = connected();
  assert.equal(client.view(), undefined);
  assert.equal(list(ROW), true);
  assert.deepEqual(client.view(), { terminals: [ROW] });
  transport.disconnect();
  assert.equal(client.view(), undefined);
  transport.connect();
  assert.deepEqual(sent.map((message) => message.type), ["terminal.list.subscribe", "terminal.list.subscribe"]);
});

void test("a sign-in that ends takes the list away", () => {
  const { client, list, receive, listRequest } = connected();
  list(ROW);
  receive({ type: "error", requestId: listRequest.requestId, code: "unauthorized", message: "Operator sign-in required" });
  assert.equal(client.view(), undefined);
});

void test("a closed terminal leaves the list", async () => {
  const { sent, client, list, receive, lastId } = connected();
  list(ROW);
  const closing = client.close("one");
  assert.deepEqual(sent.at(-1), { type: "terminal.close", requestId: lastId(), id: "one" });
  list();
  receive({ type: "terminal.closed", requestId: lastId(), id: "one", alreadyGone: false });
  assert.equal(await closing, null);
  assert.deepEqual(client.view(), { terminals: [] });
});

void test("an open sends the machine, the folder and the label only", async () => {
  const { sent, client, receive, lastId } = connected();
  const opening = client.open({ id: "one", nodeId: "mac", workingDirectory: "build", label: "build" });
  assert.deepEqual(sent.at(-1), { type: "terminal.open", requestId: lastId(), id: "one", nodeId: "mac",
    workingDirectory: "build", label: "build" });
  receive({ type: "terminal.opened", requestId: lastId(), terminal: ROW });
  assert.equal(await opening, null);
});

void test("a request whose connection drops reads as not confirmed", async () => {
  const { transport, client } = connected();
  const opening = client.open({ id: "one", nodeId: "mac", workingDirectory: "build" });
  const closing = client.close("two");
  transport.disconnect();
  assert.deepEqual([await opening, await closing], ["Terminal open not confirmed", "Terminal close not confirmed"]);
});
