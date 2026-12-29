import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { CORPUS_READER_MCP_CLIENT_NAME } from "@cairn/contract";
import { resolveCorpusRelaySocketPath } from "@cairn/contract/config";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test, { mock } from "node:test";
import { launchFixture, allowedEnvironment, realNodeProbe } from "./support/corpus-launch-fixture.mts";
import { McpStdioClient } from "./support/corpus-launch-client.mts";
import { fileURLToPath } from "node:url";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { publishCurrent } from "@cairn/corpus-core/snapshot/current-pointer";

mock.module("../src/mcp-mux-runtime.ts", { namedExports: { verifyPinnedMux: ({ environment }: { environment: { HOME: string } }) =>
  Promise.resolve(`${environment.HOME}/.local/share/cairn/tools/mcp-mux/0.31.0/darwin-arm64/mcp-mux`) } });
const { deriveCorpusLaunch, corpusControlInvocation, preflightCorpusSockets, assertNamespaceAvailable } = await import("../src/corpus-launch.ts");
const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type RelayedRead = { type: string; requestId: string; tool: string; arguments: Record<string, unknown> };
/** Answers corpus reads where the connector would listen, and keeps what arrived. */
async function standInRelay(
  socketPath: string,
  answer: (request: RelayedRead) => Promise<{ isError: boolean; text: string }> = () => Promise.resolve({ isError: false, text: "relayed content" }),
) {
  const requests: RelayedRead[] = [];
  const server = createServer((socket) => {
    createInterface({ input: socket }).once("line", (line) => {
      const request = JSON.parse(line) as RelayedRead;
      requests.push(request);
      void answer(request).then(
        ({ isError, text }) => {
          socket.end(`${JSON.stringify({ relay: 1, type: `${request.type}.reply`, requestId: request.requestId,
            result: { outcome: "answered", isError, text } })}\n`);
        },
        (error: unknown) => {
          socket.end(`${JSON.stringify({ relay: 1, type: `${request.type}.reply`, requestId: request.requestId,
            result: { outcome: "refused", refusal: "host-corpus-restarting", message: error instanceof Error ? error.message : String(error) } })}\n`);
        },
      );
    });
  });
  await mkdir(dirname(socketPath), { recursive: true });
  await rm(socketPath, { force: true });
  server.listen(socketPath);
  await once(server, "listening");
  return { requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

void test("E1 complete independent P1/P3 argv and environment model, relative paths and stable bundle swaps", options, async (context) => {
  const fixture = await launchFixture();
  try {
    const inputs = { ...fixture.inputs, environment: { ...fixture.inputs.environment, HTTP_PROXY: "poison", HTTPS_PROXY: "poison",
      NODE_OPTIONS: "--no-warnings", NODE_PATH: "/poison", DYLD_INSERT_LIBRARIES: "/poison", CAIRN_UNKNOWN: "poison", HERDR_PANE_ID: "w9:p9", CLAUDE_JOB_DIR: "/jobs/w9:p9", CAIRN_AGENT_KIND: "w9:p9",
      MCPMUX_ACTIVE_ENGINE_FILE: "/poison", MCP_MUX_DAEMON: "/poison", AWS_SECRET_ACCESS_KEY: "fixture-only" } };
    const ambientLock = process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
    let releaseProbe!: (version: string) => void;
    let probeStarted!: () => void;
    const started = new Promise<void>(resolve => { probeStarted = resolve; });
    const barrier = new Promise<string>(resolve => { releaseProbe = resolve; });
    context.mock.timers.enable({ apis: ["setTimeout"] });
    let definition;
    try {
      const deriving = deriveCorpusLaunch({ ...inputs, probeNodeVersion: () => { probeStarted(); return barrier; } });
      await started;
      context.mock.timers.tick(5_001);
      releaseProbe(process.version);
      definition = await deriving;
    } finally { context.mock.timers.reset(); }
    assert.equal(process.env.CAIRN_CORPUS_WRITE_LOCK_DB, ambientLock);
    const expected = allowedEnvironment(fixture.home, definition.namespace, fixture.paths.configHome, inputs.publisher.canonical.authoringRoot);
    assert.deepEqual(definition.environment, expected);
    assert.equal(definition.registration.args.some(word => word.includes("w9:p9")), false);
    const mux = `${fixture.home}/.local/share/cairn/tools/mcp-mux/0.31.0/darwin-arm64/mcp-mux`;
    const prefix = ["-i", ...Object.entries(expected).map(([key, value]) => `${key}=${value}`), mux];
    assert.deepEqual(definition.registration, { command: "/usr/bin/env", args: [...prefix, "--isolated", process.execPath, fixture.serverPath], env: {} });
    assert.deepEqual(corpusControlInvocation(definition, ["status"]), { command: "/usr/bin/env", args: [...prefix, "status"], env: {} });
    assert.deepEqual(corpusControlInvocation(definition, definition.registration.args.slice(prefix.length), fixture.home), { ...definition.registration, cwd: fixture.home });
    assert.equal(definition.installIdentity, sha({ releaseSlot: fixture.releaseSlot, configPath: fixture.paths.configPath }));
    const { TMPDIR, TMP, TEMP, HERDR_PANE_ID, CLAUDE_JOB_DIR, CAIRN_AGENT_KIND, ...revisionEnvironment } = expected;
    assert.deepEqual([HERDR_PANE_ID, CLAUDE_JOB_DIR, CAIRN_AGENT_KIND], ["${HERDR_PANE_ID:-}", "${CLAUDE_JOB_DIR:-}", "${CAIRN_AGENT_KIND:-}"]);
    assert.deepEqual([TMPDIR, TMP, TEMP], [definition.namespace, definition.namespace, definition.namespace]);
    assert.equal(definition.environmentRevision, sha({ environment: revisionEnvironment, muxPath: mux, nodePath: process.execPath,
      serverPath: fixture.serverPath, pinDigest: "1a08b1375d4f3eee3604402cdd44df2b2817b3844d39a68a4293b3847ab77aab" }));
    assert.equal(definition.namespaceId, sha({ installIdentity: definition.installIdentity, environmentRevision: definition.environmentRevision }).slice(0, 8));
    assert.equal(definition.launchDigest, sha({ registration: definition.registration, environment: expected }));
    assert.deepEqual(await deriveCorpusLaunch({ ...inputs, releaseSlot: "release slot" }), definition);
    await rename(fixture.releaseSlot, `${fixture.releaseSlot}.old`);
    await mkdir(join(fixture.releaseSlot, "packages/mcp/dist"), { recursive: true });
    await writeFile(fixture.serverPath, "changed bundle\n");
    assert.deepEqual(await deriveCorpusLaunch(inputs), definition);
    const changed = await deriveCorpusLaunch({ ...inputs, disableDense: "1" });
    assert.notEqual(changed.environmentRevision, definition.environmentRevision);
    assert.notEqual(changed.namespaceId, definition.namespaceId);
    assert.notEqual(changed.launchDigest, definition.launchDigest);
    const other = await deriveCorpusLaunch({ ...inputs, environment: { HOME: fixture.home, XDG_CONFIG_HOME: join(fixture.home, "other config") } });
    assert.notEqual(other.installIdentity, definition.installIdentity);
    for (const answer of ["", "garbage", "v0.0.0\n"]) {
      await assert.rejects(deriveCorpusLaunch({ ...inputs, probeNodeVersion: () => Promise.resolve(answer) }), /Node version differs/u);
    }
    const probeFailure = new Error("probe failed");
    await assert.rejects(deriveCorpusLaunch({ ...inputs, probeNodeVersion: () => Promise.reject(probeFailure) }), error => error === probeFailure);
    for (const known of [[definition, changed], [changed, definition]]) assertNamespaceAvailable(definition, known);
    for (const known of [[definition, { ...changed, namespaceId: definition.namespaceId }], [{ ...changed, namespaceId: definition.namespaceId }, definition]]) {
      assert.throws(() => assertNamespaceAvailable(definition, known), /collision/u);
    }
    assert.throws(() => assertNamespaceAvailable({ ...definition, installIdentity: "" }, []), /invalid/u);
    assert.throws(() => assertNamespaceAvailable({ ...definition, namespaceId: 12345678 as unknown as string }, []), /invalid/u);
    for (const args of [[], [""], ["sta\0tus"]]) assert.throws(() => corpusControlInvocation(definition, args), /invalid/u);
    assert.throws(() => corpusControlInvocation(definition, ["status"], "relative"), /invalid/u);
  } finally { await fixture.cleanup(); }
});

// Test contract corrected because: ordinary host MCP servers now forward reads through the host connector to its reading process.
void test("E3 real MCP reads select authoring or member relay and writes enforce account lock", options, async (context) => {
  const fixture = await launchFixture();
  try {
    const snapshot = join(fixture.paths.corpusHome, "snapshots", "a".repeat(40));
    await mkdir(snapshot, { recursive: true });
    await publishCurrent(fixture.paths.corpusHome, snapshot, "a".repeat(40));
    const document = "_global/personal/fixture/2026-10-18-launch-notes.md";
    for (const [root, marker] of [[snapshot, "snapshot content"], [fixture.inputs.publisher.canonical.authoringRoot, "authoring content"]]) {
      await mkdir(join(root!, "_global/personal/fixture"), { recursive: true });
      await writeFile(join(root!, document), `# Launch fixture\n\n${marker}\n`);
    }
    const mcpServerPath = fileURLToPath(new URL("../../mcp/dist/server.mjs", import.meta.url));
    const hostRaw = {
      ...fixture.raw,
      connector: { ...fixture.raw.connector, corpusPublisher: { nodePath: process.execPath, serverPath: mcpServerPath } },
    };
    await writeFile(fixture.paths.configPath, JSON.stringify(hostRaw));
    const host = await deriveCorpusLaunch({ ...fixture.inputs, disableDense: "1", probeNodeVersion: realNodeProbe(context.signal) });
    const read = async (env: Record<string, string>, clientName = "env-test") => {
      const client = new McpStdioClient({ command: process.execPath,
        args: [mcpServerPath], env: {} }, fixture.home, env, context.signal);
      try {
        await client.initialize("cairn-aidb", clientName);
        const response = await client.request("tools/call", { name: "aidb_get", arguments: { relative_path: document } });
        assert.equal(response.error, undefined, JSON.stringify(response));
        assert.ok(response.result?.content);
        return { isError: response.result.isError === true, text: response.result.content.map(part => part.text).join("\n") };
      } finally { await client.close(); }
    };
    await mkdir(host.namespace, { recursive: true, mode: 0o700 });
    const hostReader = new McpStdioClient({ command: process.execPath, args: [mcpServerPath], env: {} }, fixture.home, { ...host.environment }, context.signal);
    const hostRelay = await standInRelay(resolveCorpusRelaySocketPath(fixture.inputs.config.connector!.paths.stateRoot), async (request) => {
      const response = await hostReader.request("tools/call", { name: request.tool, arguments: request.arguments });
      assert.equal(response.error, undefined, JSON.stringify(response));
      return { isError: response.result?.isError === true, text: (response.result?.content ?? []).map(part => part.text).join("\n") };
    });
    try {
      await hostReader.initialize("cairn-aidb", CORPUS_READER_MCP_CLIENT_NAME);
      const hostRead = await read({ ...host.environment });
      assert.equal(hostRead.isError, false, hostRead.text);
      assert.match(hostRead.text, /authoring content/u);
      assert.doesNotMatch(hostRead.text, /snapshot content/u);
      assert.deepEqual(hostRelay.requests.map(({ type, tool, arguments: input }) => ({ type, tool, input })),
        [{ type: "connector.corpus.read", tool: "aidb_get", input: { relative_path: document } }]);
    } finally {
      await hostRelay.close();
      await hostReader.close();
    }
    const invalidRead = await read({ ...host.environment, AIDB_ROOT: fixture.paths.corpusHome }, CORPUS_READER_MCP_CLIENT_NAME);
    assert.equal(invalidRead.isError, true, invalidRead.text);
    assert.match(invalidRead.text, /AUTHORING_ROOT_INVALID/u);
    const probe = `import {assertWriteAuthorized} from '@cairn/corpus-core/corpus-write-guard';
      import {preflightCorpusHome} from '@cairn/contract/corpus-home-policy';
      try { await preflightCorpusHome(process.env);
        let write; try { write = await assertWriteAuthorized(process.argv[1]); } catch (error) { write = error.reason; }
        console.log(JSON.stringify({write}));
      } catch(error) { console.error(error.message); process.exitCode = 1; }`;
    const run = (env: Record<string, string>, root = fixture.inputs.publisher.canonical.authoringRoot) =>
      promisify(execFile)(process.execPath, ["--input-type=module", "-e", probe, root], { env, cwd: new URL("../", import.meta.url), signal: context.signal, windowsHide: true });
    const hostResult = JSON.parse((await run({ ...host.environment })).stdout) as { write: string };
    assert.equal(hostResult.write, fixture.inputs.publisher.canonical.authoringRoot);
    for (const lock of ["", join(fixture.home, "other.db")]) {
      await assert.rejects(run({ ...host.environment, CAIRN_CORPUS_WRITE_LOCK_DB: lock }), /CORPUS_WRITE_LOCK_OVERRIDE/u);
    }
    const config = { ...fixture.inputs.config, corpus: { ...fixture.inputs.config.corpus, canonicalNodeId: "other" } };
    await writeFile(fixture.paths.configPath, JSON.stringify({ ...fixture.raw, corpus: config.corpus }));
    const member = await deriveCorpusLaunch({ ...fixture.inputs, config, disableDense: "1" });
    assert.deepEqual(member.environment, { ...allowedEnvironment(fixture.home, member.namespace, fixture.paths.configHome), CAIRN_DISABLE_DENSE: "1" });
    assert.equal(Object.hasOwn(member.environment, "AIDB_ROOT"), false);
    await mkdir(member.namespace, { mode: 0o700 });
    const relay = await standInRelay(resolveCorpusRelaySocketPath(config.connector!.paths.stateRoot));
    context.after(relay.close);
    const memberRead = await read({ ...member.environment });
    assert.equal(memberRead.isError, false, memberRead.text);
    assert.match(memberRead.text, /relayed content/u);
    assert.deepEqual(relay.requests.map(({ type, tool, arguments: input }) => ({ type, tool, input })),
      [{ type: "connector.corpus.read", tool: "aidb_get", input: { relative_path: document } }]);
    assert.doesNotMatch(memberRead.text, /authoring content|snapshot content/u);
    const memberResult = JSON.parse((await run({ ...member.environment }, snapshot)).stdout) as { write: string };
    assert.equal(memberResult.write, "ROOT_IS_SNAPSHOT");
    for (const fd of ["3", "bad", ""]) {
      const poisoned = await deriveCorpusLaunch({ ...fixture.inputs, environment: { ...fixture.inputs.environment, CAIRN_PUBLISHER_LIFETIME_FD: fd } });
      assert.equal(Object.hasOwn(poisoned.environment, "CAIRN_PUBLISHER_LIFETIME_FD"), false);
    }
  } finally { await fixture.cleanup(); }
});

void test("E1 UTF-8 socket bounds admit 25 bytes and refuse 26 with exit 1", () => {
  for (const home of [`/${"a".repeat(24)}`, `/${"é".repeat(12)}`]) {
    assert.deepEqual(preflightCorpusSockets(home), { daemon: 60, owner: 103, handoff: 101 });
  }
  for (const home of [`/${"a".repeat(25)}`, `/a${"é".repeat(12)}`]) {
    assert.ok(home.length <= 26);
    assert.throws(() => preflightCorpusSockets(home), { message: "Corpus owner socket needs 104 bytes (limit 103)", exitCode: 1 });
  }
  for (const home of ["", "relative", "/bad\0home"]) assert.throws(() => preflightCorpusSockets(home), /invalid/u);
});
