import { ownerOnlyReading, windowsMember } from "./support/windows-member-fixture.mts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import test from "node:test";
import { runInstall, runMemberInstall } from "./support/isolated-install-commands.mts";
import { memberFixture, memberRequest, treeBytes } from "./member-install-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";
import { fakeUserEnvironment } from "./support/fake-user-environment.mts";
import { refusePublication } from "./support/publication-refusal.mts";

type Fixture = Awaited<ReturnType<typeof memberFixture>>;

async function sandbox(body: (fixture: Fixture) => Promise<void>): Promise<void> {
  const fixture = await memberFixture("darwin");
  try { await body(fixture); } finally { await fixture.close(); }
}

void test("a Windows member install registers herdr then connector as Limited tasks, reports admission, and an identical rerun converges", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => sandbox(async (fixture) => {
  const windows = await windowsMember(fixture);
  const credentialWrites: string[] = [];
  const suppliedWriter = windows.context.writeOperations!;
  const registry = fakeUserEnvironment();
  const context = { ...windows.context, userEnvironment: registry.change, writeOperations: { ...suppliedWriter,
    commitWithoutReplacing: async (temporary: string, target: string) => {
      if (target === fixture.paths.credentialPath) credentialWrites.push(windows.secured.at(-1)?.scope ?? "unsecured");
      await suppliedWriter.commitWithoutReplacing(temporary, target);
    },
  } };
  const first = await runInstall(memberRequest, context);
  assert.equal(first.status, "refused");
  if (first.status === "refused") assert.match(first.reason, /^not admitted: /u);
  assert.deepEqual(windows.scheduler.operations, ["register cairn.herdr", "register cairn.connector"]);
  assert.deepEqual(windows.tokenProbes, ["powershell.exe"]);
  assert.deepEqual(windows.secured.map((entry) => entry.scope), ["lock", "all"]);
  assert.equal(windows.secured[1]!.credentialExisted, false, "private directories must be secured before the credential is written");
  assert.deepEqual(credentialWrites, ["all"], "the first credential write must use the supplied create-only private writer after securing directories");
  const herdrSpec = windows.scheduler.specs.get("cairn.herdr")!;
  assert.deepEqual(registry.calls, ["read", `set ${herdrSpec.environment.HERDR_SOCKET_PATH!}`, "read", `set ${win32.join(herdrSpec.environment.XDG_CONFIG_HOME!, "herdr", "config.toml")}`],
    "HERDR_SOCKET_PATH and HERDR_CONFIG_PATH are the Herdr task's own socket and config file");

  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as import("@cairn/contract/config").CairnConfigInput;
  const pipe = (url: string | undefined) => decodeURIComponent(new URL(url!).pathname);
  assert.match(pipe(config.daemon.stateFeedUrl), /^\/\/\.\/pipe\/.*\/herdr\.sock$/u);
  assert.match(pipe(config.connector?.daemon.clientSocketUrl), /^\/\/\.\/pipe\/.*\/herdr-client\.sock$/u);
  assert.deepEqual(config.connector?.supervisor, { kind: "windows-task", taskName: "cairn.connector" });
  assert.equal(config.daemon.session, undefined);
  assert.equal(config.connector?.transcript?.codexExecutablePath, join(fixture.root, "tools", "codex.exe"));
  const credential = await readFile(fixture.paths.credentialPath, "utf8");
  assert.match((JSON.parse(credential) as { secret: string }).secret, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(fixture.output.filter((line) => line.startsWith("cairn admit ")).length, 0);

  const before = await treeBytes(fixture.root);
  fixture.control.admission = { kind: "admitted", nodeId: "member-node" };
  fixture.output.length = 0;
  const rerun = await runInstall({ role: "member", overwrite: false }, { ...windows.context, userEnvironment: fakeUserEnvironment({}, "read").change });
  assert.equal(rerun.status, "written", rerun.status === "refused" ? rerun.reason : "");
  assert.ok(fixture.output.includes("HERDR_SOCKET_PATH not set: read: read: registry refused"), "a registry failure is one line, not a failed install");
  assert.match(fixture.output.join("\n"), /^admitted: /mu);
  assert.deepEqual(windows.scheduler.operations, ["register cairn.herdr", "register cairn.connector"], "an identical rerun changes no tasks");
  // Test contract corrected because: a first install holds spawns until admission, and a host that states no choice releases that hold.
  const hold = join(fixture.paths.cairnState, "connector", "fleet-mode.json").slice(fixture.root.length);
  const after = await treeBytes(fixture.root);
  assert.equal(Buffer.from(before[hold] ?? "", "base64").toString("utf8"), `${JSON.stringify({ mode: "pending" })}\n`, "the first install held no spawns");
  assert.equal(hold in after, false, "the admitted rerun kept the first install's hold");
  const record = fixture.paths.recordPath.slice(fixture.root.length);
  const firstRecord = Buffer.from(before[record]!, "base64").toString("utf8");
  assert.ok(firstRecord.endsWith("\n}\n"));
  const admittedRecord = firstRecord.replace(/\n\}\n$/u, ',\n  "modelRegistry": "skipped"\n}\n');
  before[record] = Buffer.from(admittedRecord).toString("base64");
  delete before[hold];
  assert.deepEqual(after, before, "an identical rerun rewrites no other bytes");
}));

void test("a Windows member admitted by a host with a corpus writes the host's corpus node through the private config write", async () => sandbox(async (fixture) => {
  const windows = await windowsMember(fixture);
  fixture.control.admission = { kind: "admitted", nodeId: "member-node", canonicalCorpusNodeId: "host-node" };
  const outcome = await runInstall(memberRequest, windows.context);
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as import("@cairn/contract/config").CairnConfigInput;
  assert.equal(config.corpus?.canonicalNodeId, "host-node");
  assert.ok(windows.commits.filter((target) => target === fixture.paths.configPath).length >= 2, "the corpus pass did not commit the config through the Windows write operations");
}));

for (const present of ["claude", "codex", "agy", "neither"]) void test(`Windows member installs with ${present} agent CLI`, async () => sandbox(async (fixture) => {
  fixture.control.admission = { kind: "admitted", nodeId: "member-node" };
  const missing = ["claude", "codex"].filter((kind) => kind !== present);
  const windows = await windowsMember(fixture, { missing, agy: present === "agy" });
  const kind = present === "agy" ? "gemini" : present;
  const before = await treeBytes(fixture.root);
  const result = await runMemberInstall(memberRequest, windows.context);
  if (present === "neither") {
    assert.equal(result.status, "refused");
    if (result.status === "refused") assert.match(result.reason, /Claude Code, Codex or Gemini is required/u);
    assert.deepEqual(await treeBytes(fixture.root), before);
    assert.deepEqual(windows.scheduler.operations, []);
  } else {
    assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
    assert.deepEqual((JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as import("../src/install-shared-types.ts").InstallRecord).agentKinds, [kind]);
    for (const name of ["cairn.herdr", "cairn.connector"]) assert.deepEqual(windows.scheduler.specs.get(name)!.agentCommands, [present]);
    assert.equal(windows.scheduler.specs.get("cairn.connector")!.environment.CAIRN_INSTALLED_AGENT_KINDS, kind);
    missing.length = 0;
    await writeFile(join(fixture.root, "tools", "codex.exe"), "");
    // Test contract corrected because: a new agent CLI changes Herdr's definition, which now needs --restart-herdr consent (CAI-5864).
    const unflagged = await runMemberInstall({ role: "member", overwrite: false }, windows.context);
    assert.equal(unflagged.status === "refused" ? unflagged.reasonCode?.cause : undefined, "definition-changed");
    const rerun = await runMemberInstall({ role: "member", overwrite: false, restartHerdr: true }, windows.context);
    assert.equal(rerun.status, "written", rerun.status === "refused" ? rerun.reason : "");
    assert.deepEqual((JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as import("../src/install-shared-types.ts").InstallRecord).agentKinds, ["claude", "codex", ...(present === "agy" ? ["gemini"] : [])]);
    for (const name of ["cairn.herdr", "cairn.connector"]) assert.deepEqual(windows.scheduler.specs.get(name)!.agentCommands, ["codex", "claude"]);
    assert.deepEqual(windows.scheduler.operations, ["register cairn.herdr", "register cairn.connector", "replace cairn.herdr", "replace cairn.connector"]);
  }
}));

void test("a Windows member keeps its services and its recorded Gemini when agy goes away beside Claude Code", async () => sandbox(async (fixture) => {
  fixture.control.admission = { kind: "admitted", nodeId: "member-node" };
  const windows = await windowsMember(fixture, { missing: ["codex"], agy: true });
  const install = async (context: typeof windows.context, request: Parameters<typeof runMemberInstall>[0]) => {
    const outcome = await runMemberInstall(request, context);
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    return (JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as import("../src/install-shared-types.ts").InstallRecord).agentKinds;
  };
  assert.deepEqual(await install(windows.context, memberRequest), ["claude", "gemini"]);
  const operations = [...windows.scheduler.operations];
  const resolveCli: NonNullable<NonNullable<typeof windows.context.member>["resolveCli"]> = (command) => command === "agy"
    ? Promise.resolve({ found: false, command, absent: true, detail: "not installed" }) : windows.context.member!.resolveCli!(command);
  assert.deepEqual(await install({ ...windows.context, member: { ...windows.context.member, resolveCli } }, { role: "member", overwrite: false }), ["claude", "gemini"]);
  assert.deepEqual(windows.scheduler.operations, operations);
}));

for (const missing of ["herdr.exe"]) void test(`a Windows member missing ${missing} refuses before any write and names it`, async () => sandbox(async (fixture) => {
  const windows = await windowsMember(fixture, { missing: [missing] });
  const before = await treeBytes(fixture.root);
  const outcome = await runMemberInstall(memberRequest, windows.context);
  assert.equal(outcome.status, "refused");
  if (outcome.status === "refused") assert.match(outcome.reason, new RegExp(`member-program-unresolved: ${missing.replace(".", "\\.")}`, "u"));
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.deepEqual(windows.secured, []);
  assert.deepEqual(windows.scheduler.operations, []);
}));

void test("a member config write that is refused or unconfirmed stops the install and names its outcome", async () => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) await sandbox(async (fixture) => {
    const windows = await windowsMember(fixture);
    const path = fixture.paths.configPath;
    const result = await runMemberInstall(memberRequest, { ...windows.context, userEnvironment: fakeUserEnvironment().change,
      writeOperations: { ...windows.context.writeOperations!, ...refusePublication(path, outcome, windows.context.writeOperations) } });
    assert.equal(result.status, "refused");
    if (result.status === "refused") assert.ok(result.reason.startsWith(`member-install-${outcome}: ${outcome}: move at ${path}; `), result.reason);
    assert.equal(existsSync(path), outcome === "unconfirmed");
    assert.deepEqual(windows.scheduler.operations, []);
  });
});

void test("an elevated Windows installer refuses before any write", async () => sandbox(async (fixture) => {
  const windows = await windowsMember(fixture, { elevated: true });
  const before = await treeBytes(fixture.root);
  const outcome = await runMemberInstall(memberRequest, windows.context);
  assert.equal(outcome.status, "refused");
  if (outcome.status === "refused") assert.match(outcome.reason, /elevated administrator installer/u);
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.deepEqual(windows.secured, []);
}));

void test("a Windows member HOME that is not a local drive path refuses before any write", async () => sandbox(async (fixture) => {
  const windows = await windowsMember(fixture, { realPathCheck: true });
  const before = await treeBytes(fixture.root);
  const outcome = await runMemberInstall(memberRequest, { ...windows.context, environment: { ...windows.context.environment, HOME: "/posix/home" } });
  assert.equal(outcome.status, "refused");
  if (outcome.status === "refused") assert.match(outcome.reason, /HOME: Windows scheduled tasks need a local drive path/u);
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.deepEqual(windows.secured, []);
}));

void test("an occupied herdr pipe without an owned task refuses before any write", async () => sandbox(async (fixture) => {
  const windows = await windowsMember(fixture);
  const before = await treeBytes(fixture.root);
  const occupied = { ...windows.context, member: { ...windows.context.member, windows: { ...windows.context.member!.windows, connectPipe: () => Promise.resolve("reachable" as const) } } };
  const outcome = await runMemberInstall(memberRequest, occupied);
  assert.equal(outcome.status, "refused");
  if (outcome.status === "refused") assert.match(outcome.reason, /feed pipe .* is occupied without an owned herdr task/u);
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.deepEqual(windows.scheduler.operations, []);
}));

void test("an existing Windows credential readable by Everyone refuses before any write and names the file", async () => sandbox(async (fixture) => {
  const windows = await windowsMember(fixture);
  await mkdir(dirname(fixture.paths.credentialPath), { recursive: true, mode: 0o700 });
  await writeFile(fixture.paths.credentialPath, `${JSON.stringify({ nodeId: "member-node", secret: "a".repeat(43) })}\n`, { mode: 0o600 });
  windows.control.descriptors.set(fixture.paths.credentialPath, ownerOnlyReading("S-1-1-0"));
  const before = await treeBytes(fixture.root);
  const outcome = await runMemberInstall(memberRequest, windows.context);
  assert.equal(outcome.status, "refused");
  if (outcome.status === "refused") {
    assert.match(outcome.reason, /S-1-1-0/u);
    assert.ok(outcome.reason.includes(fixture.paths.credentialPath), outcome.reason);
  }
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.deepEqual(windows.secured, []);
  assert.deepEqual(windows.scheduler.operations, []);
}));

void test("a Windows install record that is a symlink refuses before any secret is written", { skip: fileSymlinkSkip }, async () => sandbox(async (fixture) => {
  const windows = await windowsMember(fixture);
  await mkdir(dirname(fixture.paths.recordPath), { recursive: true, mode: 0o700 });
  await symlink(join(fixture.root, "elsewhere.json"), fixture.paths.recordPath);
  const outcome = await runMemberInstall(memberRequest, windows.context);
  assert.equal(outcome.status, "refused");
  if (outcome.status === "refused") assert.match(outcome.reason, /symlinked/u);
  assert.equal(existsSync(fixture.paths.credentialPath), false);
  assert.equal(existsSync(fixture.paths.keyPath), false);
  assert.deepEqual(await readdir(dirname(fixture.paths.recordPath)), ["install-record.json"]);
  assert.deepEqual(windows.secured, []);
}));
