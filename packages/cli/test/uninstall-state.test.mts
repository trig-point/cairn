import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { applyState, planState } from "../src/uninstall-state.ts";
import { ownedLaunchers, stateLayout } from "../src/uninstall-layout.ts";
import { PERSON_CHECK_WEB_LATCH_PREFIX } from "@cairn/contract";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { resolveProgramRunPath } from "@cairn/contract/program-run";

const roots: string[] = [];
test.after(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });

void test("uninstall ignores a stale launcher whose parent is a file", async () => {
  const { root } = await scratch();
  const parent = join(root, "former-bin");
  await writeFile(parent, "regular file");
  await writeFile(join(root, "launcher.json"), JSON.stringify({ [join(parent, "cairn")]: ["0".repeat(64)] }));
  assert.deepEqual(await ownedLaunchers(root, "darwin"), []);
});

void test("CAI-3707: custom corpus scratch is removed only for the recorded node outside protected roots", async () => {
  const { root, corpus } = await scratch();
  const environment = { HOME: join(root, "home") };
  const paths = resolveHostInstallPaths(environment, "local-node");
  const ownScratch = join(root, ".cairn-corpus-sync-local-node");
  const otherScratch = join(root, ".cairn-corpus-sync-other-node");
  for (const directory of [ownScratch, otherScratch]) await mkdir(directory);
  await mkdir(paths.cairnState, { recursive: true });
  await writeFile(paths.corpusBootstrapPath, JSON.stringify({ root: corpus, nodeId: "local-node" }));
  const layout = await stateLayout(paths, environment, process.platform, [corpus], process.execPath, [], false, []);
  const plan = await planState(layout);
  assert.ok(plan.remove.includes(ownScratch));
  assert.ok(!plan.remove.includes(otherScratch));
  const protectedPlan = await planState({ ...layout, protectedRoots: [root] });
  assert.ok(!protectedPlan.remove.includes(ownScratch));
  await applyState(plan.remove, layout.protectedRoots, () => undefined);
  await assert.rejects(lstat(ownScratch), { code: "ENOENT" });
  assert.ok((await lstat(otherScratch)).isDirectory());
  assert.equal(await readFile(join(corpus, "document.md"), "utf8"), "authored bytes\n");
});

void test("uninstall removes the folder of sent images beside the default and a configured fleet state file", async () => {
  const { root } = await scratch();
  const environment = { HOME: join(root, "home") };
  const paths = resolveHostInstallPaths(environment, "local-node");
  const fleetState = join(root, "elsewhere", "fleet.json");
  const folders = [join(paths.cairnState, "fleet-revocation.json.sent-images"), `${fleetState}.sent-images`];
  for (const folder of folders) await mkdir(folder, { recursive: true });
  const plan = await planState(await stateLayout(paths, environment, process.platform, [], process.execPath, [], false, [], { fleetState }));
  for (const folder of folders) assert.ok(plan.remove.includes(folder), folder);
});

void test("uninstall removes what a host restore kept beside its own files, and names each one that it kept at a configured place", async () => {
  const { root } = await scratch();
  const environment = { HOME: join(root, "home") };
  const paths = resolveHostInstallPaths(environment, "local-node");
  const elsewhere = join(root, "elsewhere"), fleetState = join(elsewhere, "fleet.json"), roster = join(elsewhere, "roster.json");
  const gone = [`${paths.configPath}.changed-1`, `${paths.publisherConfigPath}.changed-1`, join(paths.cairnState, "fleet-revocation.json.changed-2"), join(paths.cairnState, "fleet-revocation.json.operator-asks.changed-1.sent-images", "picture"),
    `${roster}.changed-1`, `${fleetState}.machine-reports.json.changed-1`, join(`${fleetState}.operator-asks.changed-1.sent-images`, "picture")];
  const named = [`${fleetState}.changed-1`, `${fleetState}.operator-asks.changed-1`, `${fleetState}.operator-asks.changed-1-wal`, join(elsewhere, "agent-parent-links.json.changed-1")];
  const theirs = [`${paths.configPath}.changed-by-me`, join(elsewhere, "notes.changed-1")];
  for (const path of [...gone, ...named, ...theirs]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "");
  }
  const plan = await planState(await stateLayout(paths, environment, process.platform, [], process.execPath, [paths.configPath, paths.publisherConfigPath], false, [], { fleetState, roster }));
  const removed = (path: string) => plan.remove.some((each) => each === path || path.startsWith(join(each, "/")));
  for (const path of gone) assert.ok(removed(path), path);
  for (const path of named) assert.ok(!removed(path) && plan.kept.some((kept) => kept.path === path && kept.removable === true), path);
  for (const path of theirs) assert.ok(!removed(path) && !plan.kept.some((kept) => kept.path === path), path);
});

void test("uninstall removes a move's plan and yes with a cut-off write of each, and no look-alike", async () => {
  const { root } = await scratch();
  const environment = { HOME: join(root, "home") };
  const paths = resolveHostInstallPaths(environment, "local-node");
  const stage = ".123.0b9d0f6e-2f0c-4a56-9a52-0d6a5b0c7e11.tmp";
  const own = ["host-move.json", "host-move-yes.json", "host-move-view.json", `host-move.json${stage}`, `host-move-yes.json${stage}`, `host-move-view.json${stage}`];
  const personal = ["host-move.json.backup", `my-host-move.json${stage}`];
  await mkdir(paths.cairnState, { recursive: true });
  for (const name of [...own, ...personal]) await writeFile(join(paths.cairnState, name), "{}\n");
  const plan = await planState(await stateLayout(paths, environment, process.platform, [], process.execPath, [], false, []));
  for (const name of own) assert.ok(plan.remove.includes(join(paths.cairnState, name)), name);
  for (const name of personal) assert.ok(!plan.remove.includes(join(paths.cairnState, name)), name);
});

void test("uninstall removes the journals of runs that go on after a break", async () => {
  const { root } = await scratch();
  const environment = { HOME: join(root, "home") };
  const journal = resolveProgramRunPath("role-move", environment);
  await mkdir(dirname(journal), { recursive: true });
  await writeFile(journal, "{}\n");
  const plan = await planState(await stateLayout(resolveHostInstallPaths(environment, "local-node"), environment, process.platform, [], process.execPath, [], false, []));
  assert.ok(plan.remove.includes(dirname(journal)));
});

async function scratch() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cairn-uninstall-state-"));
  roots.push(root);
  const corpus = join(root, "corpus");
  await mkdir(join(corpus, ".git"), { recursive: true });
  await writeFile(join(corpus, "document.md"), "authored bytes\n");
  const tree = join(root, "state", "connector");
  await mkdir(tree, { recursive: true });
  await writeFile(join(tree, "fleet-mode.json"), "{}\n");
  return { root, corpus, tree };
}

void test("CAI-3707: a linked corpus parent without scratch does not abort uninstall planning", async () => {
  const { root } = await scratch();
  const parent = join(root, "moved");
  const linked = join(root, "linked");
  await mkdir(join(parent, "authoring"), { recursive: true });
  await linkDirectory(parent, linked);
  const environment = { HOME: join(root, "home") };
  const paths = resolveHostInstallPaths(environment, "local-node");
  await mkdir(paths.cairnState, { recursive: true });
  await writeFile(paths.corpusBootstrapPath, JSON.stringify({ root: join(linked, "authoring"), nodeId: "local-node" }));
  await assert.doesNotReject(async () => planState(await stateLayout(paths, environment, process.platform, [], process.execPath, [], false, [])));
  const scratchPath = join(parent, ".cairn-corpus-sync-local-node");
  await mkdir(scratchPath);
  const layout = () => stateLayout(paths, environment, process.platform, [], process.execPath, [], false, []);
  assert.ok((await planState(await layout())).remove.includes(scratchPath));
  await mkdir(join(parent, ".git"));
  const kept = (await planState(await layout())).kept.find(({ path }) => path === scratchPath);
  assert.match(kept?.reason ?? "", /Git checkout or worktree retained/u);
  assert.equal(kept?.removable, true);
});

void test("CAI-3156: a link to a checkout inside a Cairn folder is removed as a link and the checkout is unchanged", async () => {
  const { corpus, tree } = await scratch();
  await linkDirectory(corpus, join(tree, "corpus-link"));
  const plan = await planState({ entries: [{ path: tree, kind: "tree" }], folders: [], protectedRoots: [], kept: [] });
  assert.deepEqual(plan.remove, [tree]);
  await applyState(plan.remove, [], () => undefined);
  await assert.rejects(lstat(tree), { code: "ENOENT" });
  assert.equal(await readFile(join(corpus, "document.md"), "utf8"), "authored bytes\n");
});

void test("CAI-3156: a checkout that appears inside a planned tree after planning stops the removal and survives", async () => {
  const { tree } = await scratch();
  const plan = await planState({ entries: [{ path: tree, kind: "tree" }], folders: [], protectedRoots: [], kept: [] });
  await mkdir(join(tree, "late-clone", ".git"), { recursive: true });
  await writeFile(join(tree, "late-clone", "document.md"), "late bytes\n");
  await assert.rejects(applyState(plan.remove, [], () => undefined), /Git checkout or agent login retained/u);
  assert.equal(await readFile(join(tree, "late-clone", "document.md"), "utf8"), "late bytes\n");
  // Control: without the late checkout the same plan removes the tree.
  const fresh = await scratch();
  await applyState((await planState({ entries: [{ path: fresh.tree, kind: "tree" }], folders: [], protectedRoots: [], kept: [] })).remove, [], () => undefined);
  await assert.rejects(lstat(fresh.tree), { code: "ENOENT" });
});

void test("CAI-3156: a Cairn folder holding files Cairn did not write is kept and named, never removed", async () => {
  const { root, tree } = await scratch();
  const folder = join(root, "state");
  await writeFile(join(folder, "operator-notes.txt"), "not Cairn's\n");
  const plan = await planState({ entries: [{ path: tree, kind: "tree" }], folders: [{ path: folder }], protectedRoots: [], kept: [] });
  assert.deepEqual(plan.remove, [tree]);
  assert.deepEqual(plan.kept, [{ path: folder, reason: "files remain there" }]);
  await applyState(plan.remove, [], () => undefined);
  assert.equal(await readFile(join(folder, "operator-notes.txt"), "utf8"), "not Cairn's\n");
});

void test("CAI-3156: an agent login named as a protected root inside a planned tree is kept", async () => {
  const { tree } = await scratch();
  const login = join(tree, "codex-home");
  await mkdir(login);
  await writeFile(join(login, "auth.json"), "login bytes\n");
  const plan = await planState({ entries: [{ path: tree, kind: "tree" }], folders: [], protectedRoots: [login], kept: [] });
  assert.ok(plan.kept.some((kept) => kept.path === login));
  await applyState(plan.remove, [login], () => undefined);
  assert.equal(await readFile(join(login, "auth.json"), "utf8"), "login bytes\n");
  await assert.rejects(lstat(join(tree, "fleet-mode.json")), { code: "ENOENT" });
});

void test("CAI-3738: an unclosed corpus-sync run folder is removed with its bare private.git; one holding another checkout, and a bare repository elsewhere, are kept", async () => {
  const { root, tree } = await scratch();
  const runName = "run-a9bc00f2-1d2e-4f50-8a6b-0c1d2e3f4a5b-vqAogp";
  const syncScratch = join(root, "state", ".cairn-corpus-sync-local-node");
  const elsewhere = join(tree, runName, "private.git");
  const holding = join(syncScratch, runName.replace("vqAogp", "7E8Gsa"));
  for (const bare of [join(syncScratch, runName, "private.git"), elsewhere, join(holding, "private.git")]) {
    await mkdir(join(bare, "objects"), { recursive: true });
    await writeFile(join(bare, "HEAD"), "ref: refs/heads/main\n");
  }
  await mkdir(join(holding, "project", ".git"), { recursive: true });
  const plan = await planState({ entries: [{ path: syncScratch, kind: "tree" }, { path: tree, kind: "tree" }], folders: [], protectedRoots: [], kept: [] });
  assert.ok(plan.kept.some(({ path }) => path === elsewhere) && plan.kept.some(({ path }) => path === join(holding, "project")));
  assert.ok(plan.remove.includes(join(syncScratch, runName)));
  await applyState(plan.remove, [], () => undefined);
  await assert.rejects(lstat(join(syncScratch, runName)), { code: "ENOENT" });
  assert.ok((await lstat(join(holding, "project", ".git"))).isDirectory());
  assert.equal(await readFile(join(elsewhere, "HEAD"), "utf8"), "ref: refs/heads/main\n");
});

void test("uninstall removes Cairn's agy settings folder and nothing else of agy's", async () => {
  const { root } = await scratch();
  const environment = { HOME: join(root, "home") };
  const paths = resolveHostInstallPaths(environment, "local-node");
  const data = join(paths.home, ".gemini", "antigravity-cli");
  await mkdir(join(data, "cairn-acp", "log"), { recursive: true });
  await mkdir(join(data, "conversations"), { recursive: true });
  await writeFile(join(data, "settings.json"), "{}");
  const plan = await planState(await stateLayout(paths, environment, process.platform, [], process.execPath, [], false, []));
  assert.deepEqual(plan.remove.filter(path => path.includes(".gemini")), [join(data, "cairn-acp")]);
});

void test("a linked agy home keeps only Cairn's folder in it, and the rest is still uninstalled", async () => {
  const { root } = await scratch();
  const environment = { HOME: join(root, "home") };
  const paths = resolveHostInstallPaths(environment, "local-node");
  const elsewhere = join(root, "dotfiles");
  const folder = join(paths.home, ".gemini", "antigravity-cli", "cairn-acp");
  const connector = join(paths.cairnState, "connector");
  await mkdir(connector, { recursive: true });
  await mkdir(join(elsewhere, "antigravity-cli"), { recursive: true });
  await linkDirectory(elsewhere, join(paths.home, ".gemini"));
  const plan = async () => planState(await stateLayout(paths, environment, process.platform, [], process.execPath, [], false, []));
  const without = await plan();
  assert.ok(without.remove.includes(connector));
  assert.deepEqual(without.kept.filter(kept => kept.path === folder), []);
  await mkdir(join(elsewhere, "antigravity-cli", "cairn-acp"));
  const linked = await plan();
  assert.ok(linked.remove.includes(connector));
  assert.deepEqual(linked.remove.filter(path => path.includes("cairn-acp")), []);
  assert.deepEqual(linked.kept.filter(kept => kept.path === folder).map(kept => kept.reason), [`symlinked uninstall path ${join(paths.home, ".gemini")}`]);
  // A link to itself cannot be opened at all; Windows reports it as missing.
  await rm(join(paths.home, ".gemini"), { recursive: true });
  await linkDirectory(join(paths.home, ".gemini"), join(paths.home, ".gemini"));
  const unopened = await plan();
  assert.ok(unopened.remove.includes(connector));
  assert.equal(unopened.kept.filter(kept => kept.path === folder).length, process.platform === "win32" ? 0 : 1);
});


void test("uninstall removes each hostname's person-check latch", async () => {
  const { root } = await scratch();
  const environment = { HOME: join(root, "home") };
  const paths = resolveHostInstallPaths(environment, "local-node");
  await mkdir(paths.cairnState, { recursive: true });
  const latches = ["a", "b"].map(value => join(paths.cairnState, PERSON_CHECK_WEB_LATCH_PREFIX + value.repeat(64)));
  const staged = `${latches[0]}.${process.pid}.${randomUUID()}.tmp`;
  const stageLookalike = latches[0] + ".tmp.notes";
  latches.push(staged);
  for (const latch of latches) await writeFile(latch, "");
  const note = join(paths.cairnState, PERSON_CHECK_WEB_LATCH_PREFIX + "notes");
  const directory = join(paths.cairnState, PERSON_CHECK_WEB_LATCH_PREFIX + "c".repeat(64));
  await writeFile(note, "my note");
  await writeFile(stageLookalike, "my stage note");
  await mkdir(directory);
  const layout = await stateLayout(paths, environment, process.platform, [], process.execPath, [], false, []);
  const plan = await planState(layout);
  for (const latch of latches) assert.ok(plan.remove.includes(latch));
  await applyState(plan.remove, layout.protectedRoots, () => undefined);
  for (const latch of latches) await assert.rejects(lstat(latch), { code: "ENOENT" });
  assert.equal(await readFile(note, "utf8"), "my note");
  assert.equal(await readFile(stageLookalike, "utf8"), "my stage note");
  assert.ok((await lstat(directory)).isDirectory());
});
