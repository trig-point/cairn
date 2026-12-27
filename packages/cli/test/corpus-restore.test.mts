import assert from "node:assert/strict";
import filesystem, { appendFile, cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { createBootstrapTemplate } from "@cairn/corpus-core";
import { NodeCorpusWriteLock } from "@cairn/corpus-core/backup-inputs";
import { assertWriteAuthorized, shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { linkDirectory } from "../../../test-support/symlink.mts";
import type { CorpusInitContext } from "../src/corpus-context.ts";
import { createCorpusWriteOperations, inspectCorpusInitialization, runCorpusCommand } from "../src/corpus-init.ts";
import { runCorpusRestoreCommand } from "../src/corpus-restore-command.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import type { BreakPoint, RestoreWork } from "./support/corpus-restore-worker.mts";
import { finishTests, test } from "./support/shared-test-powershell.mts";

const NODE_ID = "new-host";
const WRITTEN = new Date("2026-03-04T05:06:07.000Z");
const DOCUMENTS = {
  "aidb-conventions.md": "The conventions of an older Cairn.\n",
  "_global/acme/project/2026-03-04-plan.md": "# A plan\n",
  "_global/acme/project/Å long näme.md": "Umlauts and a space.\n",
  "_inbox/waiting.md": "Not read yet.\n",
  "_knowledge/identity.jsonl": "{}\n",
  "_topics/.gitkeep": "",
};
// The command serves macOS and Windows; on Linux the tests stand in for macOS, since Linux lacks its exclusive rename.
const platform = process.platform === "linux" ? "darwin" : process.platform;
// Each native move on Windows starts a PowerShell, so only the cases about the move itself use it there.
const standIn = (nativeMove: boolean) => process.platform === "linux" || (process.platform === "win32" && !nativeMove) ? { move: rename } : {};

type Machine = Readonly<{ root: string; backup: string; environment: NodeJS.ProcessEnv; paths: ReturnType<typeof resolveHostInstallPaths>; context: CorpusInitContext; output: string[] }>;

async function withMachine(body: (machine: Machine) => Promise<void>, nativeMove = false): Promise<void> {
  const previousHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const root = await realpath(await privateTempDirectory(join(tmpdir(), "cairn-restore-")));
  try {
    const home = join(root, "home");
    const backup = join(root, "backup drive", "corpus");
    const environment = { ...(process.platform === "win32" ? { ...windowsChildVariables(process.env), USERPROFILE: home } : {}), PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
    await mkdir(home);
    for (const [path, text] of Object.entries(DOCUMENTS)) await put(join(backup, path), text);
    const output: string[] = [];
    const context: CorpusInitContext = { environment, platform, repositoryRoot: join(root, "release"), print: line => { output.push(line); },
      writeOperations: createCorpusWriteOperations(platform), probeNodeVersion: () => Promise.resolve(process.version), ...standIn(nativeMove) };
    await body({ root, backup, environment, paths: resolveHostInstallPaths(environment, NODE_ID), context, output });
  } finally {
    for (const [name, value] of Object.entries(previousHome)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  await utimes(path, WRITTEN, WRITTEN);
}

/** What the host install leaves before it makes the corpus. */
async function install({ paths, environment, context }: Machine, host = shortHostname()): Promise<void> {
  await put(join(context.repositoryRoot, "packages", "mcp", "dist", "server.mjs"), "export {};\n");
  const domain = ["example", "test"].join(".");
  const config = buildHostInstallConfig({ nodeId: NODE_ID, browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`, tunnelName: "fixture-tunnel",
    reviewResearchHostNodeId: NODE_ID, environment, repositoryRoot: context.repositoryRoot, nodeProgram: process.execPath, connectorLabel: ["fixture", "connector"].join(".") });
  await savePrivate(context, paths.configPath, serializeConfig(config, paths.configPath));
  await savePrivate(context, paths.publisherConfigPath, publisherText(paths, host));
}

/** The empty corpus setup made, without the checks of corpus init. */
async function installEmpty(machine: Machine): Promise<void> {
  await install(machine);
  for (const file of createBootstrapTemplate().files) await put(join(machine.paths.authoringRoot, file.path), file.text);
}

function publisherText(paths: Machine["paths"], host: string): string {
  return `${JSON.stringify({ corpusHome: paths.corpusHome, fetchIntervalMinutes: 5, freshnessWindowMinutes: 15, canonical: { host, authoringRoot: paths.authoringRoot } }, null, 2)}\n`;
}

async function savePrivate({ writeOperations }: CorpusInitContext, path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await rm(path, { force: true });
  await writeOperations!.writeNewFile(path, text);
}

const restore = (machine: Machine, folder = machine.backup) => runCorpusRestoreCommand([folder], machine.context);

/** Every file and folder below `folder` with its bytes, date and identity; the locks are left out, because taking one writes it. */
async function contents(folder: string): Promise<unknown[]> {
  const found: unknown[] = [];
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (/lock\.db/u.test(entry.name)) continue;
    const metadata = await lstat(path, { bigint: true });
    found.push([path.slice(folder.length), metadata.ino, entry.isFile() ? [metadata.mtimeNs, await readFile(path, "utf8")] : null]);
  }
  return found.sort((left, right) => String((left as string[])[0]).localeCompare(String((right as string[])[0])));
}

async function texts(folder: string): Promise<Record<string, string>> {
  const found = new Map<string, string>();
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile()) found.set(path.slice(folder.length + 1).replaceAll("\\", "/"), await readFile(path, "utf8"));
  }
  return Object.fromEntries(found);
}

async function assertRestored({ paths, environment, output }: Machine, documents: Record<string, string> = DOCUMENTS): Promise<void> {
  assert.deepEqual(await texts(paths.authoringRoot), documents, output.join("\n"));
  assert.deepEqual((await readdir(dirname(paths.authoringRoot))).filter(name => name.startsWith(".cairn-corpus-")), []);
  const record = JSON.parse(await readFile(paths.corpusBootstrapPath, "utf8")) as Record<string, unknown>;
  const { dev, ino } = await lstat(paths.authoringRoot, { bigint: true });
  assert.deepEqual([record.root, record.device, record.inode, record.completed], [paths.authoringRoot, String(dev), String(ino), true]);
  await assertWriteAuthorized(paths.authoringRoot, environment);
}

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

void test("a backup becomes the corpus of a machine that has none, and corpus init then takes it over", options, () => withMachine(async machine => {
  const { backup, context, output, paths } = machine;
  const before = await contents(backup);
  const steps: string[] = [];
  const progress = { write: (text: string) => { steps.push(text); }, isTerminal: false };
  assert.equal(await restore({ ...machine, context: { ...context, progress } }), 0, output.join("\n"));
  assert.ok(steps.includes("cairn: Copying 6 files (0s)\n"), steps.join(""));
  assert.deepEqual(output, [`Corpus ready: ${paths.authoringRoot} (6 files)`, "Next: cairn setup"]);
  await install(machine);
  assert.equal(await runCorpusCommand(["init"], context), 0, output.join("\n"));
  await assertRestored(machine);
  assert.equal(await inspectCorpusInitialization(context), true);
  const plan = await lstat(join(paths.authoringRoot, "_global/acme/project/2026-03-04-plan.md"));
  assert.equal(plan.mtime.getTime(), WRITTEN.getTime());
  if (process.platform !== "win32") assert.deepEqual([plan.mode & 0o777, (await lstat(join(paths.authoringRoot, "_knowledge"))).mode & 0o777], [0o600, 0o700]);
  assert.deepEqual(await contents(backup), before);
}, true));

void test("a backup replaces the empty corpus setup made, names this host as its writer, and a second run changes nothing", options, () => withMachine(async machine => {
  const { context, environment, output, paths } = machine;
  await install(machine);
  assert.equal(await runCorpusCommand(["init"], context), 0, output.join("\n"));
  await savePrivate(context, paths.publisherConfigPath, publisherText(paths, "lost-host"));
  await assert.rejects(assertWriteAuthorized(paths.authoringRoot, environment), { reason: "NOT_CANONICAL_HOST" });
  assert.equal(await restore(machine), 0, output.join("\n"));
  await assertRestored(machine);
  assert.equal(await inspectCorpusInitialization(context), true);
  const corpus = await contents(paths.authoringRoot);
  assert.equal(await restore(machine), 0, output.join("\n"));
  assert.deepEqual(await contents(paths.authoringRoot), corpus);
}, true));

void test("a corpus folder put back by hand is accepted where it stands, and only when named", options, () => withMachine(async machine => {
  const { backup, context, output, paths } = machine;
  await install(machine);
  assert.equal(await runCorpusCommand(["init"], context), 0, output.join("\n"));
  await rename(paths.authoringRoot, join(machine.root, "gone"));
  await cp(backup, paths.authoringRoot, { recursive: true });
  assert.equal(await runCorpusCommand(["init"], context), 1);
  assert.match(output.at(-1)!, /CORPUS_CHECKOUT_IDENTITY_CHANGED/u);
  const corpus = await contents(paths.authoringRoot);
  assert.equal(await restore(machine, paths.authoringRoot), 0, output.join("\n"));
  await assertRestored(machine);
  assert.deepEqual(await contents(paths.authoringRoot), corpus);
  assert.equal(await inspectCorpusInitialization(context), true);
}));

void test("a corpus path that goes through a link is recorded the way corpus init reads it", options, () => withMachine(async machine => {
  const { context, output, paths } = machine;
  await mkdir(join(machine.root, "other disk", "cairn"), { recursive: true });
  await linkDirectory(join(machine.root, "other disk"), join(machine.root, "alias"));
  const linked = { ...paths, authoringRoot: join(machine.root, "alias", "cairn", "corpus") };
  await install({ ...machine, paths: linked });
  const config = JSON.parse(await readFile(paths.configPath, "utf8")) as { corpus: object };
  await savePrivate(context, paths.configPath, JSON.stringify({ ...config, corpus: { ...config.corpus, authoringRoot: linked.authoringRoot } }));
  assert.equal(await restore(machine), 0, output.join("\n"));
  assert.equal(await runCorpusCommand(["init"], context), 0, output.join("\n"));
  assert.deepEqual(await texts(join(machine.root, "other disk", "cairn", "corpus")), DOCUMENTS);
}));

const REFUSALS: readonly Readonly<{ name: string; prepare: (machine: Machine) => Promise<string | void>; says: RegExp }>[] = [
  { name: "the corpus holds other documents", prepare: ({ paths }) => put(join(paths.authoringRoot, "_global", "mine.md"), "Mine.\n"), says: /already holds documents, such as _global\/mine\.md\. Nothing was changed\./u },
  { name: "a document was edited after a restore", prepare: async machine => {
    assert.equal(await restore(machine), 0);
    await appendFile(join(machine.paths.authoringRoot, "_inbox", "waiting.md"), "Read now.\n");
  }, says: /already holds documents/u },
  { name: "the folder is missing", prepare: ({ root }) => Promise.resolve(join(root, "nowhere")), says: /nowhere can't be opened\./u },
  { name: "the folder is not a corpus", prepare: ({ backup }) => Promise.resolve(dirname(backup)), says: /is not a corpus: it has no _global folder\./u },
  { name: "a file is named _global", prepare: async ({ root }) => {
    await put(join(root, "files", "_global"), "A file.\n");
    return join(root, "files");
  }, says: /is not a corpus: it has no _global folder\./u },
  { name: "the backup holds only the template", prepare: async ({ root }) => {
    for (const file of createBootstrapTemplate().files) await put(join(root, "empty", file.path), file.text);
    return join(root, "empty");
  }, says: /holds no documents\./u },
  { name: "the backup is a member's copy", prepare: ({ backup }) => put(join(backup, ".snapshot.json"), "{}\n"), says: /is a member's read-only copy/u },
  { name: "the corpus folder is a member's copy", prepare: ({ paths }) => put(join(paths.authoringRoot, ".snapshot.json"), "{}\n"), says: /authoring is a member's read-only copy\. Move it away first\./u },
  { name: "the backup lies inside the corpus folder", prepare: async ({ backup, paths }) => {
    await cp(backup, join(paths.authoringRoot, "old"), { recursive: true });
    return join(paths.authoringRoot, "old");
  }, says: /lie inside each other/u },
  { name: "the corpus config names another folder", prepare: async machine => {
    await install(machine);
    await savePrivate(machine.context, machine.paths.publisherConfigPath, publisherText({ ...machine.paths, authoringRoot: join(machine.root, "elsewhere") }, shortHostname()));
  }, says: /names another corpus folder/u },
  { name: "a file stands at the corpus path", prepare: ({ paths }) => put(paths.authoringRoot, "A file.\n"), says: /authoring can't hold the corpus: it is a file or a link\./u },
  { name: "an older install left its record", prepare: ({ context, paths }) => savePrivate(context, paths.corpusBootstrapPath, '{"version":2}'), says: /An older install left/u },
  { name: "the machine is a member", prepare: async machine => {
    await install(machine);
    const config = JSON.parse(await readFile(machine.paths.configPath, "utf8")) as { corpus: object };
    await savePrivate(machine.context, machine.paths.configPath, JSON.stringify({ ...config, corpus: { ...config.corpus, canonicalNodeId: "the-host" } }));
  }, says: /This machine is a member\. Run this on the host\./u },
];

void test("a refusal says why in a sentence and changes nothing", options, async context => {
  for (const { name, prepare, says } of REFUSALS) await context.test(name, () => withMachine(async machine => {
    const folder = await prepare(machine) ?? machine.backup;
    const before = [await contents(dirname(machine.backup)), await contents(machine.environment.HOME!)];
    assert.equal(await restore(machine, folder), 1);
    assert.match(machine.output.at(-1)!, says);
    const after = [await contents(dirname(machine.backup)), await contents(machine.environment.HOME!)];
    // Taking the install lock makes the state folder it lies in.
    const made = new Set(["/state", "/state/cairn", "\\state", "\\state\\cairn"]);
    const known = new Set(before[1]!.map(entry => (entry as string[])[0]));
    assert.deepEqual([after[0], after[1]!.filter(entry => known.has((entry as string[])[0]) || !made.has((entry as string[])[0]!))], before);
  }));
});

void test("a link in the backup is refused by name", { ...options, skip: process.platform === "win32" ? "making a link needs a privilege" : false }, () => withMachine(async machine => {
  await symlink(join(machine.root, "home"), join(machine.backup, "_global", "elsewhere"));
  assert.equal(await restore(machine), 1);
  assert.match(machine.output.at(-1)!, /_global\/elsewhere is a link, and a corpus can't hold one\./u);
  await assert.rejects(lstat(machine.paths.authoringRoot), { code: "ENOENT" });
}));

const EMPTY = Object.fromEntries(createBootstrapTemplate().files.map(file => [file.path, file.text]));
/** What the corpus path may hold after a break: the empty corpus from before, nothing, or every document. */
const BREAKS: Readonly<Record<BreakPoint, Record<string, string> | undefined>> = {
  "second-file": EMPTY, "before-set-aside": EMPTY, "before-move": undefined, "after-move": DOCUMENTS, "before-record": DOCUMENTS,
};

void test("a run killed at any point leaves the old corpus, none or a whole one, and the next run finishes it", options, async context => {
  for (const [stopAt, left] of Object.entries(BREAKS) as [BreakPoint, Record<string, string> | undefined][]) await context.test(stopAt, () => withMachine(async machine => {
    const { backup, context: init, environment, output, paths } = machine;
    await installEmpty(machine);
    await savePrivate(init, paths.publisherConfigPath, publisherText(paths, "lost-host"));
    const work: RestoreWork = { backup, environment, platform, recordPath: paths.corpusBootstrapPath, stopAt };
    const worker = new Worker(new URL("./support/corpus-restore-worker.mts", import.meta.url), { workerData: work });
    try {
      assert.equal(await new Promise((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); }), stopAt);
    } finally { await worker.terminate(); }
    if (left === undefined) await assert.rejects(lstat(paths.authoringRoot), { code: "ENOENT" });
    else assert.deepEqual(await texts(paths.authoringRoot), left);
    assert.equal(await restore(machine), 0, output.join("\n"));
    await assertRestored(machine);
  }));
});

/** Runs `body` with `change` called once, just before the copy opens its file for the plan. */
async function duringCopy(change: (path: string) => Promise<void>, body: () => Promise<void>): Promise<void> {
  const nativeOpen = filesystem.open;
  filesystem.open = (async (...parameters: Parameters<typeof nativeOpen>) => {
    const path = String(parameters[0]);
    const handle = await nativeOpen(...parameters);
    if (path.includes(".cairn-corpus-restore-") && basename(path) === "2026-03-04-plan.md") await change(path);
    return handle;
  });
  syncBuiltinESMExports();
  try { await body(); } finally { filesystem.open = nativeOpen; syncBuiltinESMExports(); }
}

void test("a copy that doesn't match the backup is thrown away and the empty corpus stays", options, async context => {
  const cases: readonly Readonly<{ name: string; change: (machine: Machine, path: string) => Promise<void>; says: RegExp }>[] = [
    { name: "a file arrives under another name", change: (_machine, path) => rename(path, `${path}.moved`), says: /2026-03-04-plan\.md didn't arrive whole in the copy\. Nothing was changed\./u },
    { name: "a file arrives twice", change: (_machine, path) => cp(path, `${path}.second`), says: /The copy holds 7 files instead of 6\. Nothing was changed\./u },
    { name: "the backup changes meanwhile", change: ({ backup }) => writeFile(join(backup, "_inbox", "new.md"), "Too late.\n"), says: /_inbox\/new\.md changed in .* during the copy\. Nothing was changed\./u },
  ];
  for (const { name, change, says } of cases) await context.test(name, { skip: process.platform === "win32" && name.includes("another name") ? "an open file can't be renamed" : false }, () => withMachine(async machine => {
    await installEmpty(machine);
    const before = await contents(dirname(machine.paths.authoringRoot));
    await duringCopy(path => change(machine, path), async () => { assert.equal(await restore(machine), 1); });
    assert.match(machine.output.at(-1)!, says);
    assert.deepEqual((await contents(dirname(machine.paths.authoringRoot))).filter(entry => !String((entry as string[])[0]).includes("receipt")), before.filter(entry => !String((entry as string[])[0]).includes("receipt")));
  }));
});

void test("the empty corpus comes back when the copy can't be moved in", options, () => withMachine(async machine => {
  const { context, output, paths } = machine;
  await installEmpty(machine);
  const move = context.move ?? rename;
  const blocked: CorpusInitContext = { ...context, move: (source, destination) => source.includes(".cairn-corpus-restore-") ? Promise.reject(new Error("The disk said no.")) : move(source, destination) };
  assert.equal(await runCorpusRestoreCommand([machine.backup], blocked), 1);
  assert.match(output.at(-1)!, /The disk said no\./u);
  assert.deepEqual(await texts(paths.authoringRoot), EMPTY);
}));

/** Runs `body` while no folder with `name` in its path can be removed. */
async function whileOpen(name: string, body: () => Promise<void>): Promise<void> {
  const nativeRemove = filesystem.rm;
  filesystem.rm = (async (...parameters: Parameters<typeof nativeRemove>) => {
    if (String(parameters[0]).includes(name)) throw new Error("It is open.");
    return nativeRemove(...parameters);
  });
  syncBuiltinESMExports();
  try { await body(); } finally { filesystem.rm = nativeRemove; syncBuiltinESMExports(); }
}

const putAside = async ({ paths }: Machine) => (await readdir(dirname(paths.authoringRoot))).filter(name => name.startsWith(".cairn-corpus-empty-")).map(name => join(dirname(paths.authoringRoot), name));

void test("when the empty corpus can't go back either, the message says where it is", options, () => withMachine(async machine => {
  const { context, output, paths } = machine;
  await installEmpty(machine);
  const blocked: CorpusInitContext = { ...context, move: (source, destination) => destination === paths.authoringRoot
    ? Promise.reject(new Error(source.includes("-restore-") ? "CORPUS_MOVE_FAILED:32" : "The disk is gone.")) : rename(source, destination) };
  await whileOpen(".cairn-corpus-restore-", async () => { assert.equal(await runCorpusRestoreCommand([machine.backup], blocked), 1); });
  assert.match(output.at(-2)!, /^Left .*-restore-\w+: It is open\.$/u);
  assert.match(output.at(-1)!, /Something has .*-restore-\w+ open\. Close your agents and run it again\./u);
  const [aside] = await putAside(machine);
  assert.ok(output.at(-1)!.includes(`The old corpus folder is now ${aside}`), output.at(-1));
}));

void test("a folder from an earlier try goes only when this backup holds all of it", options, async context => {
  const cases: readonly Readonly<{ name: string; folder: string; files: Record<string, string>; left?: string }>[] = [
    { name: "a broken copy of this backup", folder: "restore-0a", files: { "aidb-conventions.md": "The conv", "_topics/.gitkeep": "" } },
    { name: "a copy of another backup", folder: "restore-0b", files: { "_global/other.md": "Only here.\n" }, left: "it holds files that aren't in this backup, such as _global/other.md." },
    { name: "a copy that grew", folder: "restore-0c", files: { "_inbox/waiting.md": "Not read yet.\nMore.\n" }, left: "it holds files that aren't in this backup, such as _inbox/waiting.md." },
    { name: "a put-aside corpus with a document", folder: "empty-0d", files: { ...EMPTY, "_inbox/late.md": "Late.\n" }, left: "it holds documents, such as _inbox/late.md." },
  ];
  for (const { name, folder, files, left } of cases) await context.test(name, () => withMachine(async machine => {
    const { output, paths } = machine;
    const earlier = join(dirname(paths.authoringRoot), `.cairn-corpus-${folder}`);
    for (const [path, text] of Object.entries(files)) await put(join(earlier, path), text);
    assert.equal(await restore(machine), 0, output.join("\n"));
    assert.deepEqual(output, [...left === undefined ? [] : [`Left ${earlier}: ${left}`], `Corpus ready: ${paths.authoringRoot} (6 files)`, "Next: cairn setup"]);
    if (left === undefined) await assert.rejects(lstat(earlier), { code: "ENOENT" });
    else assert.deepEqual(await texts(earlier), files);
  }));
});

void test("a folder that can't be removed gets a line and never fails the restore", options, () => withMachine(async machine => {
  const { output } = machine;
  await installEmpty(machine);
  await whileOpen(".cairn-corpus-empty-", async () => {
    for (const run of ["first", "repeat"]) assert.equal(await restore(machine), 0, `${run}: ${output.join("\n")}`);
  });
  const [aside] = await putAside(machine);
  assert.deepEqual(output.filter(line => line.startsWith("Left ")), Array.from({ length: 2 }, () => `Left ${aside}: It is open.`));
  assert.equal(await restore(machine), 0);
  await assertRestored(machine);
}));

void test("a corpus with more documents than the backup is kept whole and counted whole", options, () => withMachine(async machine => {
  const { output, paths } = machine;
  await install(machine);
  const folder = { "_global/Thumbs.db/notes.md": "A folder with a desktop file's name.\n" }, newer = { "_global/newer.md": "Written after the restore.\n" };
  for (const [path, text] of Object.entries(folder)) await put(join(machine.backup, path), text);
  assert.equal(await restore(machine), 0, output.join("\n"));
  for (const [path, text] of Object.entries(newer)) await put(join(paths.authoringRoot, path), text);
  assert.equal(await restore(machine), 0, output.join("\n"));
  assert.equal(output.at(-2), `Corpus ready: ${paths.authoringRoot} (8 files)`);
  await assertRestored(machine, { ...DOCUMENTS, ...folder, ...newer });
}));

void test("a document that lands in the put-aside corpus stays there and is named", options, () => withMachine(async machine => {
  const { context, output } = machine;
  await installEmpty(machine);
  const move = context.move ?? rename;
  const late: CorpusInitContext = { ...context, move: async (source, destination) => {
    await move(source, destination);
    if (destination.includes(".cairn-corpus-empty-")) await put(join(destination, "_inbox", "late.md"), "Late.\n");
  } };
  assert.equal(await runCorpusRestoreCommand([machine.backup], late), 0, output.join("\n"));
  const [aside] = await putAside(machine);
  assert.equal(output[0], `Left ${aside}: it holds documents, such as _inbox/late.md.`);
  assert.deepEqual(await texts(aside!), { ...EMPTY, "_inbox/late.md": "Late.\n" });
}));

void test("when the record can't be written the message names the command that finishes it, even after a file grew", options, () => withMachine(async machine => {
  const { context, output, paths } = machine;
  const full: CorpusInitContext = { ...context, writeOperations: { ...context.writeOperations!, writeNewFile: () => Promise.reject(new Error("The disk is full.")) } };
  assert.equal(await runCorpusRestoreCommand([machine.backup], full), 1);
  assert.equal(output.at(-1), `cairn corpus restore: The corpus is in ${paths.authoringRoot}, but not finished. Run this to finish it: cairn corpus restore "${paths.authoringRoot}" (The disk is full.)`);
  await install(machine);
  await appendFile(join(paths.authoringRoot, "_knowledge", "identity.jsonl"), "{}\n");
  assert.equal(await restore(machine), 1);
  assert.equal(await restore(machine, paths.authoringRoot), 0, output.join("\n"));
  await assertRestored(machine, { ...DOCUMENTS, "_knowledge/identity.jsonl": "{}\n{}\n" });
}));

void test("a document written during the copy keeps its corpus in place", options, () => withMachine(async machine => {
  const { output, paths } = machine;
  await installEmpty(machine);
  await duringCopy(() => put(join(paths.authoringRoot, "_inbox", "just-now.md"), "Written meanwhile.\n"), async () => { assert.equal(await restore(machine), 1); });
  assert.match(output.at(-1)!, /already holds documents, such as _inbox\/just-now\.md/u);
  assert.deepEqual(await texts(paths.authoringRoot), { ...EMPTY, "_inbox/just-now.md": "Written meanwhile.\n" });
}));

void test("the corpus is swapped only while no writer holds the write lock", options, () => withMachine(async machine => {
  const { environment, output, paths } = machine;
  await installEmpty(machine);
  const writer = await new NodeCorpusWriteLock({ env: environment }).acquire("_inbox/slow.md") as { release(): Promise<void> };
  try { assert.equal(await restore(machine), 1); } finally { await writer.release(); }
  assert.match(output.at(-1)!, /holds the corpus write lock/u);
  assert.deepEqual(await texts(paths.authoringRoot), EMPTY);
  assert.equal(await restore(machine), 0, output.join("\n"));
  await assertRestored(machine);
}));

void test("a leftover copy named as the backup is read, never cleared away", options, () => withMachine(async machine => {
  const { backup, paths } = machine;
  const leftover = join(dirname(paths.authoringRoot), ".cairn-corpus-restore-abc123");
  await cp(backup, leftover, { recursive: true, preserveTimestamps: true });
  const before = await contents(leftover);
  assert.equal(await restore(machine, leftover), 0, machine.output.join("\n"));
  assert.deepEqual(await texts(paths.authoringRoot), DOCUMENTS);
  assert.deepEqual(await contents(leftover), before);
}));

void test("without exactly one folder the command prints its usage", options, () => withMachine(async machine => {
  for (const argumentsList of [[], ["--force"], ["one", "two"]]) assert.equal(await runCorpusRestoreCommand(argumentsList, machine.context), 2);
  assert.equal(new Set(machine.output).size, 1);
  assert.match(machine.output[0]!, /cairn corpus restore <folder>/u);
}));

await finishTests();
