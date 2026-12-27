import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { securePrivateDirectory } from "@cairn/host-service/windows-powershell";
import { createPublisherSandbox, SANDBOX_PAYLOADS, shortHostname } from "../scripts/corpus-publisher-sandbox.mts";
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
