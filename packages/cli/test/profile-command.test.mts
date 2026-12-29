import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { PROFILE_CONTROL_PATH } from "@cairn/contract";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { MAX_PROFILE_FRAME_BYTES } from "@cairn/contract/fleet";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { AgentProfileStore, type AgentProfileDraft, type AgentProfileHead } from "@cairn/corpus-core/agent-profile";
import { shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { runProfileCommand } from "../src/profile-command.ts";
import { importInitialProfile } from "../src/profile-import.ts";
import { firstProfileInventory, type ProfileImportInventory } from "../src/profile-inventory.ts";

void test("profile lane mode refuses operator actions before loading credentials", async () => {
  for (const command of [
    ["publish", "digest"],
    ["rollback", "revision"],
    ["restore", "backup", "digest"],
    ["import"],
  ]) {
    const output: string[] = [];
    const result = await runProfileCommand(["--lane", ...command], { environment: {},
      print: (line) => { output.push(line); }, warn: () => undefined });
    assert.equal(result, 1);
    assert.deepEqual(output, [JSON.stringify({ error: "Profile action requires operator access." })]);
  }
});

async function importFixture(context: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "cairn-import-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const checkout = "shared/AGENTS.md";
  const installed = join(home, ".claude", "AGENTS.md");
  const source = join(home, "Developer", "agent-config", checkout);
  const content = "Shared rules.\n";
  const digest = createHash("sha256").update(content).digest("hex");
  await mkdir(dirname(source), { recursive: true });
  await mkdir(dirname(installed), { recursive: true });
  await writeFile(source, content);
  await writeFile(installed, content);
  const inventory: ProfileImportInventory = {
    sources: [{ checkout, installed: "AGENTS.md", destination: "AGENTS.md", sourceDigest: digest, outputDigest: digest }],
    generated: firstProfileInventory.generated,
  };
  const signal = new AbortController().signal;
  return { home, installed, source, content, inventory, signal };
}

const unexpectedHistory = () => assert.fail("unexpected history request");
const unexpectedProposal = () => assert.fail("unexpected proposal");

void test("rejects unreviewed source redirects before host access", { skip: process.platform === "win32" }, async context => {
  const { home, installed, inventory, signal } = await importFixture(context);
  for (const redirect of [join(home, "acme", "AGENTS.md"), join(home, ".claude", "credentials.md")]) {
    await mkdir(dirname(redirect), { recursive: true });
    await writeFile(redirect, "Shared rules.\n");
    await rm(installed);
    await symlink(redirect, installed);
    await assert.rejects(importInitialProfile({ HOME: home }, unexpectedHistory, unexpectedProposal,
      signal, inventory), /Profile import source refused for AGENTS\.md/u);
  }
});

void test("rejects malformed and changed inventory sources before host access", async context => {
  const { home, installed, source, content, inventory, signal } = await importFixture(context);
  const [entry] = inventory.sources;
  const malformed = Buffer.from([0xff]);
  await writeFile(source, malformed);
  await writeFile(installed, malformed);
  const rejects = (row: typeof entry) => assert.rejects(
    importInitialProfile({ HOME: home }, unexpectedHistory, unexpectedProposal, signal, { ...inventory, sources: [row!] }),
    /Profile import source refused for AGENTS\.md/u,
  );
  await rejects({ ...entry!, sourceDigest: createHash("sha256").update(malformed).digest("hex"),
    outputDigest: createHash("sha256").update("\uFFFD").digest("hex") });
  await writeFile(source, content);
  await rejects(entry);
  const changed = "Changed rules.\n";
  await writeFile(installed, content);
  await writeFile(source, changed);
  await rejects(entry);
  await writeFile(installed, changed);
  await rejects({ ...entry!, outputDigest: createHash("sha256").update(changed).digest("hex") });
  await rejects({ ...entry!, checkout: "../../shared/AGENTS.md" });
});

void test("rejects an oversized import bundle before host access", async context => {
  const { home, content, inventory, signal } = await importFixture(context);
  const generated = { path: "workflows/oversized.md", content: "" };
  const overhead = Buffer.byteLength(JSON.stringify([
    { kind: "markdown", path: "AGENTS.md", content }, { kind: "markdown", ...generated },
  ]));
  generated.content = "x".repeat(MAX_PROFILE_FRAME_BYTES - overhead);
  await assert.rejects(importInitialProfile({ HOME: home }, unexpectedHistory, unexpectedProposal,
    signal, { ...inventory, generated: [generated] }),
  /Profile proposal exceeds the size limit/u);
});

void test("imports workflow markdown as a private proposal and refuses an approved head", {
  skip: process.platform === "win32",
}, async context => {
  const { home, inventory, signal } = await importFixture(context);
  const authoringRoot = join(home, "corpus");
  const configPath = join(home, "corpus.json");
  await mkdir(authoringRoot);
  await writeFile(configPath, JSON.stringify({ corpusHome: join(home, "snapshot"), fetchIntervalMinutes: 5,
    freshnessWindowMinutes: 15, canonical: { host: shortHostname(), authoringRoot } }));
  const store = new AgentProfileStore({ authoringRoot, hostId: "fixture-host",
    env: { HOME: home, AIDB_CORPUS_CONFIG: configPath, CAIRN_CORPUS_WRITE_LOCK_DB: join(home, "lock.db") } });
  const propose = (bytes: Buffer) => {
    const { base, files } = JSON.parse(bytes.toString("utf8")) as { base: AgentProfileHead; files: AgentProfileDraft["files"] };
    return store.submitProposal(base, { author: "fixture", files });
  };
  const receipt = await importInitialProfile({ HOME: home }, () => store.history(), propose, signal, inventory);
  const preview = await store.readProposal(receipt.digest);
  assert.match(preview.diff, /workflows\/managed-lane-launch\.md/u);
  const workflow = preview.files.find(file => file.path === "workflows/managed-lane-launch.md");
  assert.ok(workflow?.kind === "markdown");
  for (const step of ["--managed --ticket", "--parent", "Cairn agent ID", "brief delivery", "separate existing-pane launch"]) {
    assert.ok(workflow.content.includes(step), `missing workflow step: ${step}`);
  }
  assert.equal((await store.history()).head.revision, null);
  const approved = await store.publish(receipt.base, receipt.digest, () => true);
  const proposals = join(authoringRoot, ".cairn-agent-profile", "proposals");
  const before = await readdir(proposals);
  await assert.rejects(importInitialProfile({ HOME: home }, () => store.history(), unexpectedProposal, signal, inventory),
    /requires an empty approved profile/u);
  assert.deepEqual((await store.history()).head, approved);
  assert.deepEqual(await readdir(proposals), before);
});

void test("profile import refuses positional source overrides", async context => {
  const { home } = await importFixture(context);
  const output: string[] = [];
  assert.equal(await runProfileCommand(["--host", "import", "other.md"], {
    environment: { HOME: home, XDG_CONFIG_HOME: join(home, "config") },
    print: line => output.push(line), warn: () => undefined,
  }), 2);
  assert.deepEqual(output, [JSON.stringify({ error: "Invalid profile command." })]);
});

void test("member Claude staging refuses an absent local cache without a host request", {
  skip: process.platform !== "darwin",
}, async context => {
  const { home } = await importFixture(context);
  const environment = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
  const configPath = resolveConfigFilePath(environment);
  const nodeId = "fixture-member";
  const config = buildInstallConfig({ role: "member", nodeId, uplinkUrl: "wss://127.0.0.1", environment });
  const credentialPath = config.connector?.uplink?.credentialPath;
  assert.ok(credentialPath);
  await mkdir(dirname(configPath), { recursive: true });
  await mkdir(dirname(credentialPath), { recursive: true });
  await writeFile(configPath, JSON.stringify(config));
  await writeFile(credentialPath, JSON.stringify({ nodeId, secret: "fixture-token".repeat(4) }));
  const output: string[] = [];
  const exit = await runProfileCommand(["--member", "stage-claude", process.execPath], {
    environment, print: line => output.push(line), warn: () => undefined,
  });
  assert.equal(exit, 1);
  assert.deepEqual(output, [JSON.stringify({ error: "Member profile is absent." })]);
  output.length = 0;
  assert.equal(await runProfileCommand(["--member", "stage-claude"], {
    environment, print: line => output.push(line), warn: () => undefined,
  }), 2);
  assert.deepEqual(output, [JSON.stringify({ error: "Invalid profile command." })]);
});

void test("Codex usage and member credential failures stay distinct", async context => {
  const { home } = await importFixture(context);
  const environment = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
  const output: string[] = [];
  const invoke = (...args: string[]) => runProfileCommand(["--codex", ...args], {
    environment, print: line => output.push(line), warn: () => undefined,
  });
  for (const args of [["check"], ["install", process.execPath, "-c"]]) {
    assert.equal(await invoke(...args), 2);
    assert.equal(output.pop(), JSON.stringify({ error: "Invalid profile command." }));
  }
  const configPath = resolveConfigFilePath(environment);
  const config = buildInstallConfig({ role: "member", nodeId: "fixture-member", uplinkUrl: "wss://127.0.0.1", environment });
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify(config));
  assert.equal(await invoke("check", process.execPath), 1);
  assert.equal(output.pop(), JSON.stringify({ error: "Lane credential unavailable." }));
});

void test("profile requests show elapsed time off a terminal", async (context) => {
  const home = await mkdtemp(`${tmpdir()}/cairn-profile-progress-`);
  context.after(() => rm(home, { recursive: true, force: true }));
  const environment = { HOME: home };
  const configPath = resolveConfigFilePath(environment);
  const config = buildInstallConfig({ role: "member", nodeId: "fixture-member",
    uplinkUrl: "wss://127.0.0.1", environment });
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify(config));
  const progress: string[] = [];
  const result = await runProfileCommand(["--lane", "history"], { environment,
    progress: { isTerminal: false, write: (line) => { progress.push(line); } },
    print: () => undefined, warn: () => undefined,
  });
  assert.equal(result, 1);
  assert.equal(progress[0], "cairn: profile history (0s)\n");
});

void test("host profile history posts the program passphrase to the numeric sidecar", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "cairn-profile-control-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const authToken = randomBytes(32).toString("base64url");
  const history = { revisions: [] };
  const server = createServer((request, response) => {
    const target = new URL(request.url ?? "/", "http://127.0.0.1");
    const allowed = request.method === "POST" && request.headers.host === `127.0.0.1:${(server.address() as { port: number }).port}`
      && request.headers.authorization === `Bearer ${authToken}`
      && target.pathname === PROFILE_CONTROL_PATH && target.searchParams.get("action") === "history";
    response.writeHead(allowed ? 200 : 403, { "content-type": "application/json" });
    response.end(JSON.stringify(allowed ? history : { error: "Profile control request refused" }));
  });
  context.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const environment = { HOME: home, USERPROFILE: home, APPDATA: join(home, "appdata"), LOCALAPPDATA: join(home, "localappdata") };
  const configPath = resolveConfigFilePath(environment);
  const config = buildInstallConfig({ role: "member", nodeId: "fixture-host", uplinkUrl: "wss://127.0.0.1", environment });
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify({ ...config, sidecar: { ...config.sidecar, authToken, port: (server.address() as { port: number }).port } }));
  const output: string[] = [];
  const result = await runProfileCommand(["--host", "history"], { environment, print: line => output.push(line), warn: () => undefined });
  assert.deepEqual([result, output], [0, [JSON.stringify(history)]]);
});
