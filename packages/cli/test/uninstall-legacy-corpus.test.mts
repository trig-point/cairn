import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import filesystem, { chmod, link, lstat, mkdir, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import ts from "typescript";
import { builtinModules, syncBuiltinESMExports } from "node:module";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { resolveHostInstallPaths, resolveMemberInstallPaths, resolveSnapshotProducerPaths } from "@cairn/contract/install-config";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";
import { inspectNativeFile, tryTakeRunLock } from "@cairn/host-service";
import { LEGACY_CORPUS_SYNC_LAUNCHD_LABEL, planProducerKeyLinks, releaseStoppedRunIndexLock } from "../src/uninstall-legacy-corpus.ts";
import { markSnapshotKey, snapshotKeyMarkerPath } from "../src/snapshot-key-marker.ts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
import { domain, request, type Fixture, sandbox, uninstallContext, uninstall, put, entryAt, fakeGithub, plantCreated, ed25519PublicKey } from "./support/uninstall-fixture.mts";

void test("CAI-3900: legacy corpus removal imports only retained modules", () => {
  const allowed = [...builtinModules.map((name) => name.startsWith("node:") ? name : `node:${name}`), "@cairn/contract/config", "@cairn/contract/install-config", "@cairn/host-service",
    "./herdr-signing/mac-tools.ts", "./host-install-record.ts", "./backup/git.ts", "./optional-text.ts", "./snapshot-key-marker.ts", "./uninstall-files.ts", "./uninstall-lines.ts", "./uninstall-services.ts", "./uninstall-state.ts", "./uninstall-command.ts"];
  const imports = (text: string) => ts.createSourceFile("legacy.ts", text, ts.ScriptTarget.Latest, true).statements.filter(ts.isImportDeclaration)
    .map((declaration) => { assert.ok(ts.isStringLiteral(declaration.moduleSpecifier)); return declaration.moduleSpecifier.text; });
  const actual = imports(readFileSync(new URL("../src/uninstall-legacy-corpus.ts", import.meta.url), "utf8"));
  assert.ok(actual.length > 0); assert.ok(actual.every((name) => allowed.includes(name)), actual.join(", "));
  assert.deepEqual(imports('import { entryAt } from "./uninstall-files.ts";'), ["./uninstall-files.ts"]);
  assert.equal(imports('import "./corpus-sync/commands.ts";').every((name) => allowed.includes(name)), false);
});

// CAI-2830: the older corpus sync label is recognised by shape: two or more reverse-domain segments, then the node ID.
void test("the older corpus sync label shape matches reverse-domain labels and never the current label", () => {
  const nodeOf = (label: string) => LEGACY_CORPUS_SYNC_LAUNCHD_LABEL.exec(label)?.[1];
  assert.deepEqual(["net.example.cairn-corpus-sync.host-node", "com.example.team.cairn-corpus-sync.Mac-Node_2"].map(nodeOf), ["host-node", "Mac-Node_2"]);
  for (const label of ["cairn.corpus-sync.host-node", "example.cairn-corpus-sync.host-node", "cairn-corpus-sync.host-node", "net.example.cairn-corpus-sync.",
    "net.example.cairn-corpus-sync.host/node", "net.example.cairn-corpus-sync.host-node.plist/x", " net.example.cairn-corpus-sync.host-node",
    "net.example.cairn-corpus-sync.host-node\n", "net.example.cairn-corpus-syncX.host-node"]) assert.equal(nodeOf(label), undefined, label);
});

void test("CAI-3727: uninstall releases only a stopped sync run's own index lock, and a leftover lock is named", async () => {
  const root = await darwinPrivateTempDirectory(join(await realpath(tmpdir()), "cairn-stopped-run-"));
  try {
    const state = join(root, "corpus-sync");
    await mkdir(state, { mode: 0o700 });
    const anchorPath = join(state, "anchor"); const lockPath = join(root, "index.lock");
    await writeFile(anchorPath, "", { mode: 0o600 }); await link(anchorPath, lockPath);
    const anchor = await inspectNativeFile(anchorPath, "file");
    assert.equal(anchor.kind, "read");
    const paths = { runLockPath: join(state, "run-lock.db"), transitionPath: join(state, "transition.json") };
    await writeFile(paths.transitionPath, JSON.stringify({ version: 1, runId: randomUUID(), phase: "captured", anchorPath, lockPath, anchorIdentity: anchor.identity }), { mode: 0o600 });
    assert.equal(await releaseStoppedRunIndexLock({ ...paths, transitionPath: join(root, "absent", "transition.json") }), undefined);
    const active = await tryTakeRunLock(paths.runLockPath);
    assert.match(await releaseStoppedRunIndexLock(paths) ?? "", /^Left /u, "a running sync keeps its lock");
    if (active.kind === "held") active.lock.release();
    await unlink(lockPath); await writeFile(lockPath, "");
    assert.match(await releaseStoppedRunIndexLock(paths) ?? "", /^Left /u, "a lock that is not the run's anchor is kept");
    await unlink(lockPath); await link(anchorPath, lockPath);
    assert.match(await releaseStoppedRunIndexLock(paths) ?? "", /^Released /u);
    await assert.rejects(lstat(lockPath), { code: "ENOENT" }); await assert.rejects(lstat(anchorPath), { code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const clone of [true, false]) void test(`CAI-3198: with no corpus record, uninstall ${clone ? "keeps the snapshot key, its public half and marker while the snapshot clone stays" : "removes and names the snapshot key once the clone is gone"}`, async () => sandbox(async (fixture) => {
  const { snapshot, listed } = await hostKeys(fixture);
  await plantCreated(fixture.paths.cairnState, listed);
  const github = fakeGithub([...listed]);
  const producer = resolveSnapshotProducerPaths(fixture.paths, process.platform);
  const files = [producer.key, producer.publicKey, snapshotKeyMarkerPath(producer.key)];
  for (const path of files) await put(path, `${basename(path)} bytes\n`);
  await writeFile(producer.publicKey, `${snapshot}\n`);
  await markSnapshotKey(producer.key);
  if (clone) await put(join(fixture.paths.corpusHome, "repo", ".git", "HEAD"), "ref: refs/heads/main\n");
  assert.equal(await uninstall(fixture, { github: github.client }), 0, fixture.output.join("\n"));
  for (const path of files) {
    if (clone) assert.ok((await lstat(path)).isFile(), path);
    else await assert.rejects(lstat(path), { code: "ENOENT" }, path);
  }
  if (clone) {
    assert.deepEqual(github.keys, [listed[1]!], fixture.output.join("\n"));
    assert.ok(fixture.output.some((line) => line.includes(listed[1]!.title) && line.includes(snapshot)
      && line.includes("tester/corpus/settings/keys") && line.includes("kept checkout")), fixture.output.join("\n"));
  } else assert.deepEqual(github.keys, [], fixture.output.join("\n"));
}));

void test("CAI-7022: a corpus key is not kept as the snapshot key when their file numbers differ only beyond what a number holds", async () => sandbox(async (fixture) => {
  const { listed } = await hostKeys(fixture);
  await plantCreated(fixture.paths.cairnState, listed);
  const github = fakeGithub([...listed]);
  await put(join(fixture.paths.corpusHome, "repo", ".git", "HEAD"), "ref: refs/heads/main\n");
  // Windows gives such numbers to files whose record was used often.
  const numbers = new Map([[resolveSnapshotProducerPaths(fixture.paths, process.platform).key, 2n ** 53n], [fixture.paths.keyPath, 2n ** 53n + 1n]]);
  const nativeLstat = filesystem.lstat;
  filesystem.lstat = (async (path: string, options?: { bigint?: boolean }) => {
    const entry = await nativeLstat(path, options), number = numbers.get(path);
    return number === undefined ? entry : Object.assign(entry, { ino: options?.bigint === true ? number : Number(number) });
  }) as typeof nativeLstat;
  syncBuiltinESMExports();
  try { assert.equal(await uninstall(fixture, { github: github.client }), 0, fixture.output.join("\n")); }
  finally { filesystem.lstat = nativeLstat; syncBuiltinESMExports(); }
  assert.deepEqual(github.keys, [listed[1]!], fixture.output.join("\n"));
}));

void test("a key folder that is a file counts as a folder without keys", async () => {
  const root = await darwinPrivateTempDirectory(join(await realpath(tmpdir()), "cairn-key-folder-"));
  try {
    const environment = { HOME: root }, left: string[] = [], member = resolveMemberInstallPaths(environment, request.nodeId);
    const producer = resolveSnapshotProducerPaths(resolveHostInstallPaths(environment, request.nodeId), process.platform);
    await put(producer.key, "private half\n");
    await put(dirname(member.keyPath), "a file\n");
    assert.deepEqual(await planProducerKeyLinks(environment, request.nodeId, producer, [], [], left), []);
    assert.deepEqual(left, [`Left ${producer.key}: member deploy key is gone.`]);
    left.length = 0;
    await rm(dirname(producer.key), { recursive: true });
    await put(dirname(producer.key), "a file\n");
    assert.deepEqual([await planProducerKeyLinks(environment, request.nodeId, producer, [], [], left), left], [[], []]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function hostKeys(fixture: Fixture) {
  const producer = resolveSnapshotProducerPaths(fixture.paths, process.platform);
  const snapshot = ed25519PublicKey(7, "aidb-corpus deploy key");
  await put(producer.key, "snapshot private half\n");
  await put(producer.publicKey, `${snapshot}\n`);
  await markSnapshotKey(producer.key);
  const corpus = (await readFile(`${fixture.paths.keyPath}.pub`, "utf8")).trim();
  const listed = [{ id: 1, title: `cairn-${request.nodeId}-corpus`, key: corpus, read_only: false }, { id: 2, title: `cairn-${request.nodeId}-snapshot`, key: snapshot, read_only: true }];
  return { corpus, snapshot, listed };
}

const manualLine = (key: string) => `(${key}), repository tester/corpus, https://${BACKUP_GITHUB_SSH_HOST}/tester/corpus/settings/keys.`;

void test("CAI-3202: uninstall deletes the corpus and snapshot keys this host's setup recorded, by id, keeps every other key, and its preview says so", async () => sandbox(async (fixture) => {
  const { listed } = await hostKeys(fixture);
  await plantCreated(fixture.paths.cairnState, listed);
  const foreign = { id: 3, title: `cairn-${request.nodeId}-corpus`, key: ed25519PublicKey(9, "someone else"), read_only: false };
  const github = fakeGithub([...listed, foreign]);
  assert.equal(await runUninstallCommand([], { ...uninstallContext(fixture), github: github.client }), 1);
  for (const [id, kind] of [[1, "corpus"], [2, "snapshot"]] as const) assert.ok(fixture.output.includes(`Would delete GitHub deploy key cairn-${request.nodeId}-${kind} (id ${String(id)}) from tester/corpus.`), fixture.output.join("\n"));
  assert.deepEqual(github.calls, [], "the preview calls no gh");
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { github: github.client }), 0, fixture.output.join("\n"));
  assert.deepEqual(github.keys, [foreign]);
  const output = fixture.output.join("\n");
  for (const [id, kind] of [[1, "corpus"], [2, "snapshot"]] as const) assert.ok(output.includes(`Deleted GitHub deploy key cairn-${request.nodeId}-${kind} (id ${String(id)}) from tester/corpus.`), output);
  assert.doesNotMatch(output, /GitHub deploy key to delete manually/u);
}));

void test("CAI-3202: when GitHub cannot be reached, uninstall finishes and names both keys to delete", async () => sandbox(async (fixture) => {
  const { corpus, snapshot, listed } = await hostKeys(fixture);
  await plantCreated(fixture.paths.cairnState, listed);
  const github = fakeGithub(listed, "signed-out");
  assert.equal(await uninstall(fixture, { github: github.client }), 0, fixture.output.join("\n"));
  const output = fixture.output.join("\n");
  assert.doesNotMatch(output, /Deleted GitHub deploy key/u);
  for (const key of [corpus, snapshot]) assert.ok(output.includes(manualLine(key)), output);
  assert.equal(github.keys.length, 2);
}));

for (const fault of ["delete", "read-back"] as const) void test(`CAI-3202: when GitHub ${fault === "delete" ? "refuses the DELETE" : "cannot be read back after a DELETE"}, uninstall stops with the record and key files kept, and a rerun finishes`, async () => sandbox(async (fixture) => {
  const { listed } = await hostKeys(fixture);
  await plantCreated(fixture.paths.cairnState, listed);
  const recordPath = join(fixture.paths.cairnState, "deploy-keys.json");
  const record = await readFile(recordPath, "utf8");
  const github = fakeGithub([...listed], fault);
  assert.equal(await uninstall(fixture, { github: github.client }), 1, fixture.output.join("\n"));
  // Test contract corrected because: the spec's "stop before removing anything else" sends no DELETE after an unconfirmed one.
  const unconfirmed = listed.filter((key) => github.calls.some((call) => call.includes("DELETE") && call.some((argument) => argument.endsWith(`/keys/${String(key.id)}`))));
  assert.equal(unconfirmed.length, 1);
  for (const { id, title } of unconfirmed) assert.ok(fixture.output.includes(`GitHub did not confirm deleting deploy key ${title} (id ${String(id)}) from tester/corpus; rerun uninstall.`), fixture.output.join("\n"));
  assert.equal(await readFile(recordPath, "utf8"), record);
  for (const path of [fixture.paths.recordPath, fixture.paths.keyPath, `${fixture.paths.keyPath}.pub`]) assert.ok((await lstat(path)).isFile(), path);
  fixture.output.length = 0;
  const remaining = [...github.keys];
  const rerun = fakeGithub([...remaining]);
  assert.equal(await uninstall(fixture, { github: rerun.client }), 0, fixture.output.join("\n"));
  assert.deepEqual(rerun.keys, []);
  for (const { id, title } of listed) {
    const named = `deploy key ${title} (id ${String(id)})`;
    const line = remaining.some((key) => key.id === id) ? `Deleted GitHub ${named} from tester/corpus.` : `GitHub ${named} is already gone from tester/corpus.`;
    assert.ok(fixture.output.includes(line), fixture.output.join("\n"));
  }
  await assert.rejects(lstat(recordPath), { code: "ENOENT" });
}));

void test("CAI-3706: a kept authoring checkout names its recorded corpus deploy key", async () => sandbox(async (fixture) => {
  const { corpus, listed } = await hostKeys(fixture);
  await put(join(fixture.paths.authoringRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
  await put(fixture.paths.corpusBootstrapPath, JSON.stringify({ nodeId: request.nodeId, root: fixture.paths.authoringRoot }));
  const keys = listed;
  await plantCreated(fixture.paths.cairnState, keys, request.nodeId, "host", "tester/recorded-corpus");
  const github = fakeGithub([...keys]);
  assert.equal(await uninstall(fixture, { github: github.client }), 0, fixture.output.join("\n"));
  const line = `Kept GitHub deploy key cairn-${request.nodeId}-corpus (id 1) (${corpus}) for a kept checkout. After removing that checkout, delete it at https://${BACKUP_GITHUB_SSH_HOST}/tester/recorded-corpus/settings/keys.`;
  assert.equal(fixture.output.filter((output) => output === line).length, 1, fixture.output.join("\n"));
  assert.deepEqual(github.keys, [keys[0]]);
  assert.equal(github.calls.some((call) => call.includes("DELETE") && call.some((argument) => argument.endsWith("/keys/1"))), false);
  for (const path of [fixture.paths.keyPath, `${fixture.paths.keyPath}.pub`]) assert.ok((await lstat(path)).isFile(), path);
}));

const UNOWNED_KEYS = [["none", "with no record, as on a machine set up before it or for a key setup found already there"],
  ["unreadable", "with a record it cannot read"]] as const;

for (const [record, state] of UNOWNED_KEYS) void test(`CAI-3202: ${state}, uninstall deletes nothing on GitHub and names each key`, async () => sandbox(async (fixture) => {
  const { corpus, snapshot, listed } = await hostKeys(fixture);
  if (record === "unreadable") await put(join(fixture.paths.cairnState, "deploy-keys.json"), "{ not json\n");
  const github = fakeGithub([...listed]);
  assert.equal(await uninstall(fixture, { github: github.client }), 0, fixture.output.join("\n"));
  assert.deepEqual([github.calls.filter((call) => call.includes("DELETE")), github.keys], [[], listed]);
  for (const key of [corpus, snapshot]) assert.ok(fixture.output.join("\n").includes(manualLine(key)), fixture.output.join("\n"));
  if (record === "unreadable") assert.ok(fixture.output.includes(`Cannot read GitHub deploy key record ${join(fixture.paths.cairnState, "deploy-keys.json")}.`), fixture.output.join("\n"));
}));

for (const kept of ["missing"]) void test(`CAI-3202: ${kept === "shared" ? "no recorded key whose text a kept checkout's key shares is deleted, whatever its title" : `a kept checkout's key whose public half is ${kept} stops every deletion`}`, async () => sandbox(async (fixture) => {
  const { listed } = await hostKeys(fixture);
  await put(join(fixture.paths.authoringRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
  await put(fixture.paths.corpusBootstrapPath, JSON.stringify({ nodeId: request.nodeId, root: fixture.paths.authoringRoot }));
  await rm(`${fixture.paths.keyPath}.pub`);
  await plantCreated(fixture.paths.cairnState, listed);
  const github = fakeGithub([...listed]);
  assert.equal(await uninstall(fixture, { github: github.client }), 1, fixture.output.join("\n"));
  assert.deepEqual([github.calls, github.keys], [[], listed]);
  assert.ok(fixture.output.includes(`GitHub deploy keys not deleted: ${fixture.paths.keyPath}.pub of a kept key cannot be read.`), fixture.output.join("\n"));
}));

for (const record of ["missing"] as const) void test(`CAI-3202: with the corpus record ${record} beside a live authoring checkout, uninstall keeps the host's corpus key, says why, and makes no gh call`, async () => sandbox(async (fixture) => {
  const { listed } = await hostKeys(fixture);
  await put(join(fixture.paths.authoringRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
  await plantCreated(fixture.paths.cairnState, listed);
  const github = fakeGithub([...listed]);
  assert.equal(await uninstall(fixture, { github: github.client }), 1, fixture.output.join("\n"));
  assert.deepEqual([github.calls, github.keys], [[], listed]);
  for (const path of [fixture.paths.keyPath, `${fixture.paths.keyPath}.pub`]) assert.ok((await lstat(path)).isFile(), path);
  const why = `Left ${fixture.paths.keyPath}: the corpus record ${fixture.paths.corpusBootstrapPath} is ${record}, and a checkout is at ${fixture.paths.authoringRoot}; ownership is unverified.`;
  assert.ok(fixture.output.includes(why), fixture.output.join("\n"));
}));

void test("CAI-3160: a record-less run removes a snapshot key pair Cairn marked, and keeps and names one whose bytes changed", { skip: process.platform === "win32" ? "Simulates macOS paths, which a Windows host cannot provide" : false }, async () => sandbox(async (fixture) => {
  const producer = resolveSnapshotProducerPaths(fixture.paths, process.platform);
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  const plantMarked = async () => {
    await put(producer.key, "private key bytes\n");
    await put(producer.publicKey, "ssh-ed25519 AAAA cairn\n");
    await markSnapshotKey(producer.key);
  };
  await plantMarked();
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  for (const path of [producer.key, producer.publicKey, snapshotKeyMarkerPath(producer.key)]) await assert.rejects(lstat(path), { code: "ENOENT" }, path);
  assert.ok(fixture.output.some((line) => line.startsWith("GitHub deploy keys")), fixture.output.join("\n"));
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Nothing to remove."), fixture.output.join("\n"));
  await plantMarked();
  await writeFile(producer.key, "another key\n");
  for (const run of [1, 2]) {
    fixture.output.length = 0;
    assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
    assert.equal(await readFile(producer.key, "utf8"), "another key\n");
    assert.ok(fixture.output.some((line) => line.startsWith(`Kept ${producer.key}: nothing shows Cairn made`)) && !fixture.output.includes("Nothing to remove."), `${String(run)}\n${fixture.output.join("\n")}`);
  }
}));

const GITHUB_LINE = `${BACKUP_GITHUB_SSH_HOST} ssh-ed25519 ${"A".repeat(68)}`;

async function plantKnownHosts(fixture: Fixture, text: string | undefined, record: Partial<{ path: string; line: string; createdFile: boolean; createdFolder: boolean }> = {}) {
  const path = join(fixture.paths.home, ".ssh", "known_hosts");
  if (text !== undefined) { await put(path, text); await chmod(path, 0o644); }
  await put(join(fixture.paths.cairnState, "setup-known-hosts.json"), JSON.stringify({ version: 1, path, line: GITHUB_LINE, createdFile: false, createdFolder: false, ...record }));
  return path;
}

void test("CAI-3254: uninstall removes only the known_hosts line setup added, in place, keeping the person's lines and the file mode", async () => sandbox(async (fixture) => {
  const before = `${domain} ssh-ed25519 ${"B".repeat(68)}\n`;
  const after = `other.${domain} ssh-ed25519 ${"C".repeat(68)}\n`;
  const path = await plantKnownHosts(fixture, `${before}${GITHUB_LINE}\n${after}`);
  const inode = (await lstat(path)).ino;
  assert.equal(await runUninstallCommand([], uninstallContext(fixture)), 1, fixture.output.join("\n"));
  assert.ok(fixture.output.includes(`Would remove the GitHub host line setup added to ${path}.`), fixture.output.join("\n"));
  assert.equal(await readFile(path, "utf8"), `${before}${GITHUB_LINE}\n${after}`);
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  assert.equal(await readFile(path, "utf8"), `${before}${after}`);
  assert.equal((await lstat(path)).ino, inode, "rewritten in place, not replaced");
  assert.equal((await lstat(path)).mode & 0o777, 0o644);
  assert.ok(fixture.output.includes(`Removed the GitHub host line setup added to ${path}.`), fixture.output.join("\n"));
  assert.equal(await entryAt(join(fixture.paths.cairnState, "setup-known-hosts.json")), undefined);
}));

void test("CAI-3254: a known_hosts file and SSH folder that setup created go once setup's line is the only thing in them, and stay when the person added to them", async () => sandbox(async (fixture) => {
  const path = await plantKnownHosts(fixture, `${GITHUB_LINE}\n`, { createdFile: true, createdFolder: true });
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  assert.equal(await entryAt(dirname(path)), undefined);
  await sandbox(async (other) => {
    const mine = `${GITHUB_LINE}\n`;
    const kept = await plantKnownHosts(other, `${mine}${mine}`, { createdFile: true, createdFolder: true });
    assert.equal(await uninstall(other), 0, other.output.join("\n"));
    assert.equal(await readFile(kept, "utf8"), mine, "the person's identical copy stays");
  });
}));

await finishTests();
