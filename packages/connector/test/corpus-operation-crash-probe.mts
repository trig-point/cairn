#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { ActionExecutor, type ActionControlLink } from "../src/actions/executor.ts";
import { SqliteRoutedWriteResults } from "../src/corpus/sqlite-operation-records.ts";
import { parseConnectorFrame } from "@cairn/contract/fleet";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { interpretPublisherReply, type PublisherReply } from "../src/corpus/publisher-reply.ts";

const captured = JSON.parse(readFileSync(new URL("./fixtures/corpus-publisher-replies.json", import.meta.url), "utf8")) as {cases: Array<{name: string; reply: PublisherReply}>};
const written = captured.cases.find((entry) => entry.name === "write");
if (written === undefined) throw new Error("captured write reply required");

const [root, mode] = process.argv.slice(2);
if (root === undefined) throw new Error("state root required");
const store = new SqliteRoutedWriteResults(root);
let calls = 0;
const link: ActionControlLink = {send: (text) => {
  process.stdout.write(`REPLY ${text}\n`);
  const reply = parseConnectorFrame(text);
  if (reply.type === "connector.action.reply") {
    process.stdout.write(`CALLS ${calls}\n`);
    executor.stop();
    store.close();
  }
}};
const executor = new ActionExecutor({nodeId: "canonical", maxBudgetMilliseconds: CONNECTOR_TEST_HANG_CEILING_MS,
  maxOutstandingActions: 4, isCurrentLink: (candidate) => candidate === link,
  client: {request: () => Promise.reject(new Error("no daemon calls"))},
  corpusWriteResults: store, corpusPublisher: {publish: () => {
    calls += 1;
    if (mode === "crash") {
      process.stdout.write("PUBLISH-BARRIER\n");
      process.stdin.resume();
      return new Promise(() => undefined);
    }
    return Promise.resolve(interpretPublisherReply("write", written.reply));
  }},
});
executor.receive({type: "connector.action.request", requestId: "request:durable", nodeId: "canonical", fence: 3,
  daemonGeneration: 1, budgetMs: CONNECTOR_TEST_HANG_CEILING_MS, action: "corpus.write",
  payload: {kind: "write", operationId: "operation:durable", source: "test", relativePath: "notes.md", content: "hello"}}, link);
