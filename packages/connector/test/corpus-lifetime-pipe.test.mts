import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveCorpusRelaySocketPath } from "@cairn/contract/config";
import { PENDING_TOPIC_SUGGESTIONS_LINE } from "@cairn/corpus-core";
import { securePrivateDirectory } from "@cairn/host-service";
import { createPublisherSandbox, SANDBOX_PAYLOADS, shortHostname } from "../scripts/corpus-publisher-sandbox.mts";
import { startCorpusRelayListener } from "../src/corpus-relay/listener.ts";
import { callPublisherTool } from "../src/corpus/mcp-stdio.ts";
import { interpretPublisherReply, publisherToolCall } from "../src/corpus/publisher-reply.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { makePrivateFixtureDirectory, profileScratchParent } from "./support/native-private-fixture.mts";

void test("publisher lifetime pipe: descriptor 3 and its environment reach a real child", {timeout: CONNECTOR_TEST_HANG_CEILING_MS}, async () => {
  const call = await callPublisherTool({nodePath: process.execPath,
    serverPath: fileURLToPath(new URL("./corpus-lifetime-publisher-probe.mts", import.meta.url))},
  "aidb_write", {}, new AbortController().signal, {...process.env, CAIRN_PUBLISHER_LIFETIME_FD: "incorrect"});
  assert.deepEqual(JSON.parse(call.text), {fd: "3", pipe: true});
});

void test("the built publisher honours its budget: 0 refuses with nothing written, malformed exits, a large one publishes", {timeout: CONNECTOR_TEST_HANG_CEILING_MS}, async (context) => {
  const sandbox = createPublisherSandbox();
  context.after(() => sandbox.remove());
  const home = join(sandbox.authoringRoot, "..", "home");
  mkdirSync(home);
  // A scratch HOME keeps the publisher off this machine's Cairn config and its default write lock.
  const environment: NodeJS.ProcessEnv = {...sandbox.environment, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"), CAIRN_DISABLE_DENSE: "1"};
  delete environment.CAIRN_CORPUS_WRITE_LOCK_DB;
  const payload = SANDBOX_PAYLOADS.handoffCreate;
  const { toolName, toolArguments } = publisherToolCall(payload);
  const handoff = join(sandbox.authoringRoot, ...payload.relativePath.split("/"));
  const bundle = { nodePath: process.execPath, serverPath: fileURLToPath(new URL("../../mcp/dist/server.mjs", import.meta.url)) };
  const call = (budget: string) => callPublisherTool(bundle, toolName, toolArguments, new AbortController().signal, {...environment, CAIRN_PUBLISHER_BUDGET_MS: budget});

  const refused = await call("0");
  assert.equal(refused.isError, true);
  assert.match(refused.text, /^\[DEADLINE_EXCEEDED\] /u);
  assert.equal(existsSync(handoff), false);
  await assert.rejects(call("1.5"), /the publisher exited/u);
  const published = await call("60000");
  assert.equal(published.isError, false, published.text);
  assert.equal(existsSync(handoff), true);
});

void test("the built publisher's live topic for a slug with spaces around it reads as written", {skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS}, async (context) => {
  const sandbox = createPublisherSandbox();
  context.after(() => sandbox.remove());
  const base = join(sandbox.authoringRoot, "..");
  const home = join(base, "home");
  mkdirSync(home);
  writeFileSync(join(base, "corpus-publish-policy.json"), JSON.stringify({version: 1, authoringRoot: sandbox.authoringRoot, approvalRequired: false}), {mode: 0o600});
  const environment: NodeJS.ProcessEnv = {...sandbox.environment, HOME: home, XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"), CAIRN_DISABLE_DENSE: "1", CAIRN_PUBLISHER_DIRECT_RECEIPTS: "1"};
  delete environment.CAIRN_CORPUS_WRITE_LOCK_DB;
  const bundle = { nodePath: process.execPath, serverPath: fileURLToPath(new URL("../../mcp/dist/server.mjs", import.meta.url)) };
  const reply = await callPublisherTool(bundle, "aidb_propose_topic",
    {slug: " macro ", title: "Macro", seed_docs: ["_global/personal/cairn/2026-09-23-seed-notes.md"], source: "mcp:test"}, new AbortController().signal, environment);
  const result = interpretPublisherReply("topic-proposal", reply);
  assert.equal(result.outcome, "written", JSON.stringify(result));
});

void test("the built publisher writes a new document live with the switch off only when direct receipts are asked for", {timeout: CONNECTOR_TEST_HANG_CEILING_MS}, async (context) => {
  // Windows refuses a policy folder under Temp, which other accounts can change.
  const directory = await makePrivateFixtureDirectory("cairn-publisher-direct-", profileScratchParent());
  context.after(() => rm(directory, {recursive: true, force: true}));
  const root = join(directory, "corpus");
  const home = join(directory, "home");
  const policyDirectory = join(directory, "policy");
  for (const path of [root, home, policyDirectory]) mkdirSync(path);
  if (process.platform === "win32") await securePrivateDirectory(policyDirectory);
  const config = join(policyDirectory, "publisher.json");
  writeFileSync(config, JSON.stringify({corpusHome: join(directory, "corpus-home"), canonical: {host: shortHostname(), authoringRoot: root},
    fetchIntervalMinutes: 5, freshnessWindowMinutes: 15}));
  writeFileSync(join(policyDirectory, "corpus-publish-policy.json"), JSON.stringify({version: 1, authoringRoot: root, approvalRequired: false}), {mode: 0o600});
  const environment: NodeJS.ProcessEnv = {...process.env, AIDB_ROOT: root, AIDB_CORPUS_CONFIG: config, HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".local", "state"), CAIRN_DISABLE_DENSE: "1"};
  delete environment.CAIRN_CORPUS_WRITE_LOCK_DB;
  const bundle = { nodePath: process.execPath, serverPath: fileURLToPath(new URL("../../mcp/dist/server.mjs", import.meta.url)) };
  const write = async (name: string, receipts: "0" | "1") => {
    const payload = {...SANDBOX_PAYLOADS.write, relativePath: `_global/personal/cairn/2026-09-23-${name}-notes.md`};
    const { toolName, toolArguments } = publisherToolCall(payload);
    const reply = await callPublisherTool(bundle, toolName, toolArguments, new AbortController().signal, {...environment, CAIRN_PUBLISHER_DIRECT_RECEIPTS: receipts});
    const result = interpretPublisherReply("write", reply);
    assert.ok(result.outcome === "written" && result.written.kind === "write", JSON.stringify(result));
    return {path: payload.relativePath, staged: result.written.stagedRelativePath, text: reply.text};
  };

  const live = await write("live", "1");
  assert.equal(live.staged, live.path, live.text);
  assert.equal(existsSync(join(root, ...live.path.split("/"))), true);
  assert.equal(existsSync(join(root, "_inbox")), false);

  const waits = await write("waits", "0");
  assert.equal(waits.staged, `_inbox/${waits.path}`, waits.text);
  assert.equal(existsSync(join(root, ...waits.staged.split("/"))), true);
  assert.equal(existsSync(join(root, ...waits.path.split("/"))), false);
});

void test("the built publisher never asks the reader for topic suggestions and does not wait on a hanging relay", {timeout: CONNECTOR_TEST_HANG_CEILING_MS}, async (context) => {
  const sandbox = createPublisherSandbox();
  context.after(() => sandbox.remove());
  mkdirSync(join(sandbox.authoringRoot, "_topics"), { recursive: true });
  writeFileSync(join(sandbox.authoringRoot, "_topics", "home.md"), "---\ntitle: Home\ndocs: []\ntickets: []\n---\n", "utf8");
  const base = join(sandbox.authoringRoot, "..");
  const home = join(base, "home");
  const configDirectory = join(home, ".config", "cairn");
  const stateRoot = mkdtempSync(join(tmpdir(), "cr-"));
  context.after(() => rm(stateRoot, { recursive: true, force: true }));
  mkdirSync(configDirectory, { recursive: true });
  let readRequests = 0;
  const listener = await startCorpusRelayListener({
    socketPath: resolveCorpusRelaySocketPath(stateRoot),
    relay: () => new Promise(() => undefined),
    readRelay: () => {
      readRequests += 1;
      return new Promise(() => undefined);
    },
  });
  context.after(() => listener.close());
  const bundlePath = fileURLToPath(new URL("../../mcp/dist/server.mjs", import.meta.url));
  writeFileSync(join(configDirectory, "config.json"), JSON.stringify({
    sidecar: { bindHost: "127.0.0.1", port: 8420, helloTimeoutMilliseconds: 5_000, allowedOrigins: ["http://127.0.0.1:8421"], authToken: "publisher-test-token-0123456789" },
    daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: "unix:///daemon-socket", nodeId: "canonical-node" },
    lease: { ttlMilliseconds: 30_000 },
    attach: { maxQueueBytes: 262_144, stalledSendTimeoutMilliseconds: 15_000, maxFrameRingBytes: 524_288, rebaselineTimeoutMilliseconds: 5_000 },
    input: { daemonCallDeadlineMilliseconds: 2_000, maxReplyFrameBytes: 1_048_576, deliveryTimeoutMilliseconds: 30_000, pollIntervalMilliseconds: 250, observationLines: 40 },
    spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000 },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 15_000, heartbeatIntervalMilliseconds: 5_000 },
    corpus: { writeTimeoutMilliseconds: 2_000, canonicalNodeId: "canonical-node", authoringRoot: sandbox.authoringRoot },
    paths: { sessionRoot: join(base, "sessions"), corpusRoot: join(base, "snapshots") },
    tunnel: { name: "cairn" },
    connector: {
      paths: { stateRoot },
      corpusPublisher: { nodePath: process.execPath, serverPath: bundlePath },
      uplink: { url: "ws://127.0.0.1:4200/connector", bindHost: "127.0.0.1", port: 4200, credentialPath: join(base, "machine.json"), helloTimeoutMilliseconds: 5_000, keepaliveIntervalMilliseconds: 25_000, keepaliveTimeoutMilliseconds: 10_000, reconnectInitialDelayMilliseconds: 500, reconnectMaxDelayMilliseconds: 30_000 },
      daemon: { clientSocketUrl: "unix:///daemon-client-socket", protocolVersion: 20, forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8", helloTimeoutMilliseconds: 5_000, maxFrameBytes: 4_194_304 },
      session: { defaultGeometryWidth: 120, defaultGeometryHeight: 40, maxPendingFrames: 256, maxPendingBytes: 1_048_576, reobserveBudget: 8, reobserveWindowMilliseconds: 60_000, baselineTimeoutMilliseconds: 5_000 },
    },
  }), "utf8");

  const environment: NodeJS.ProcessEnv = {
    ...sandbox.environment,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    CAIRN_DISABLE_DENSE: "1",
  };
  const { toolName, toolArguments } = publisherToolCall(SANDBOX_PAYLOADS.write);
  const startedAt = performance.now();
  const reply = await callPublisherTool({ nodePath: process.execPath, serverPath: bundlePath }, toolName, toolArguments, new AbortController().signal, environment);
  const elapsedMs = performance.now() - startedAt;

  assert.equal(reply.isError, false, reply.text);
  assert.equal(readRequests, 0);
  assert.ok(elapsedMs < 4_500, `publisher waited ${String(Math.round(elapsedMs))} ms`);
  const interpreted = interpretPublisherReply("write", reply);
  assert.equal(interpreted.outcome, "written");
  if (interpreted.outcome !== "written" || interpreted.written.kind !== "write") throw new Error("expected written");
  assert.ok(interpreted.written.writeResult?.topicWarning?.includes(PENDING_TOPIC_SUGGESTIONS_LINE), reply.text);
  assert.ok(interpreted.written.writeResult?.topicWarning?.includes("`home` | Home"), reply.text);
});
