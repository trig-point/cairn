import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { serializeConfig } from "@cairn/contract/config-writer";
import { HOST_STATE, HOST_STATE_LEFT_ALONE, hostStatePath } from "@cairn/contract/host-state-list";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { runScript, withSharedPowerShell } from "@cairn/host-service";
import { runHostStateCommand } from "../src/host-state-command.ts";
import { saveHostState, type HostStatePaths, type HostSystem } from "../src/host-state.ts";

const query = (path: string, sql: string) => {
  const database = new DatabaseSync(path);
  try { return database.prepare(sql).all().map((row) => ({ ...row })); } finally { database.close(); }
};
const run = (path: string, sql: string): void => {
  const database = new DatabaseSync(path);
  try { database.exec(sql); } finally { database.close(); }
};

function layout(root: string) {
  const folders = ["state", "connector", "config", "publisher", "notify", "launcher", "commands", "herdr"] as const;
  const paths: HostStatePaths = { fleetStatePath: join(root, "state", "fleet-revocation.json"),
    // On a real host the account's state folder is the state folder.
    roots: { ...Object.fromEntries(folders.map((name) => [name, join(root, name)])), account: join(root, "state"), history: join(root, "history", "reviews.db"),
      roster: join(root, "moved", "my-roster.json"), besideRoster: join(root, "moved"), models: join(root, "registry", "my-models.env") } };
  const live = (name: string, also?: string): string => {
    const entry = HOST_STATE.find((candidate) => candidate.name === name);
    assert.ok(entry, name);
    const path = normalize(hostStatePath(entry.root, { ...paths.roots, fleet: paths.fleetStatePath }[entry.root]!, also ?? entry.path));
    return entry.kind === "folder" ? join(path, "inside", "file") : path.replace("*", "1");
  };
  return { paths, live };
}

/** A store as a hard stop leaves it: its table and row are only in the WAL. */
function leaveInWal(path: string): void {
  const database = new DatabaseSync(path);
  database.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE kept (words TEXT); INSERT INTO kept VALUES ('old')");
  const files = [path, `${path}-wal`].map((each) => [each, readFileSync(each)] as const);
  database.close();
  for (const [each, bytes] of files) writeFileSync(each, bytes);
}

/** One file for every entry of the list. Made once and copied, because each new store waits for the disk. */
function makeFiles(root: string): string {
  const { live } = layout(root);
  for (const { name, kind, also = [] } of HOST_STATE) {
    mkdirSync(dirname(live(name)), { recursive: true });
    if (kind === "sqlite") leaveInWal(live(name));
    else for (const path of [live(name), ...also.map((each) => live(name, each))]) writeFileSync(path, `old ${basename(path)}`);
  }
  writeFileSync(live("fleet-registry"), JSON.stringify({ version: 1, generation: 1, revokedHashes: [], admitted: [] }));
  writeFileSync(live("install-record"), JSON.stringify({ services: Object.fromEntries(["cairn.herdr", "cairn.sidecar"].map((taskName) => [taskName, { target: { kind: "windows-task", taskName }, recorded: [] }])) }));
  return root;
}
const template = makeFiles(mkdtempSync(join(tmpdir(), "host-state-template-")));
after(() => { rmSync(template, { recursive: true, force: true }); });

/** A host with those files, two tasks, one user variable and a release link. */
function host(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "host-state-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(template, root, { recursive: true });
  const { paths, live } = layout(root);
  const tasks = new Map([["cairn.herdr", "<Task>old</Task>"], ["cairn.sidecar", "<Task>old</Task>"], ["other.task", "<Task>other</Task>"]]);
  const system: HostSystem = {
    readTasks: (names) => Promise.resolve(Object.fromEntries([...tasks].filter(([name]) => names.includes(name)))),
    variable: (name) => Promise.resolve({ value: name === "HERDR_SOCKET_PATH" ? "old" : undefined }),
    readRelease: () => "cairn-old",
  };
  const lines: string[] = [];
  const output = { print: (line: string) => { lines.push(line); }, warn: (line: string) => { lines.push(line); } };
  return { root, live, lines, tasks, folder: join(root, "set"), host: { paths, system, output, machine: { nodeId: "host-a", computer: "computer-a" } } };
}

// Each case has its own folder, so they overlap; one PowerShell session serves them all.
void test("host state", { concurrency: 5 }, (suite) => withSharedPowerShell(async () => {
const cases: Promise<void>[] = [];
cases.push(suite.test("a saved set holds every file on the list, and the tasks, variables and release link", async (context) => {
  const { live, lines, folder, host: saved } = host(context);
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  assert.match(lines.join("\n"), /^Saved \d+ files, [\d.]+ MB\.$/u);
  const set = JSON.parse(readFileSync(join(folder, "set.json"), "utf8")) as { machine: unknown; files: { live: string; saved: string; sha256: string | null }[]; tasks: unknown; variables: unknown; release: unknown };
  assert.deepEqual([set.machine, set.tasks, set.variables, set.release], [saved.machine,
    { "cairn.herdr": "<Task>old</Task>", "cairn.sidecar": "<Task>old</Task>" }, { HERDR_SOCKET_PATH: "old", HERDR_CONFIG_PATH: null }, "cairn-old"]);
  // The review history has its own case.
  for (const { name, kind, linked, also = [] } of HOST_STATE.filter((entry) => entry.name !== "review-history")) {
    for (const place of [live(name), ...also.map((each) => live(name, each))]) {
      const file = set.files.find((each) => each.live === place);
      assert.ok(file, `${place} is not in the set`);
      const path = join(folder, file.saved), digest = createHash("sha256").update(readFileSync(path)).digest("hex");
      if (kind === "sqlite") assert.deepEqual(query(path, "SELECT words FROM kept"), [{ words: "old" }], name);
      else assert.deepEqual(readFileSync(path), readFileSync(place), place);
      assert.equal(file.sha256, linked === true ? null : digest, place);
    }
  }
}));

cases.push(suite.test("a listed file that is not there is in the set by name, and a missing store is printed", async (context) => {
  const { live, lines, folder, host: saved } = host(context);
  for (const name of ["tracked-work", "webhooks", "config-before-upgrade", "images"]) {
    for (const side of ["", "-wal", "-shm"]) rmSync(live(name) + side, { force: true });
  }
  const paths = { ...saved.paths, roots: { ...saved.paths.roots, notify: undefined } } as unknown as HostStatePaths;
  assert.equal(await saveHostState({ ...saved, paths }, folder), 0, lines.join("\n"));
  assert.deepEqual((JSON.parse(readFileSync(join(folder, "set.json"), "utf8")) as { absent: string[] }).absent, ["tracked-work", "webhooks", "images", "config-before-upgrade"]);
  assert.equal(lines[1], "Not there, not saved: tracked-work, webhooks", "a place that this host does not have is not a missing one");
}));

cases.push(suite.test("a set inside Cairn's own folders is refused", async (context) => {
  const { root, lines, host: saved } = host(context);
  for (const inside of [join(root, "state"), join(root, "connector", "deep", "set")]) assert.equal(await saveHostState(saved, join(inside, "set")), 1);
  assert.deepEqual(lines, Array(2).fill("The folder must be outside Cairn's own folders."));
  assert.equal(await saveHostState(saved, join(root, "state-sets")), 0, "a name that only starts like one is fine");
}));

cases.push(suite.test("a failed save whose folder cannot be removed says both", async (context) => {
  const { root, folder, host: saved } = host(context);
  let held: DatabaseSync | undefined;
  const readTasks = (): Promise<never> => {
    // Windows keeps an open file; elsewhere the parent folder refuses.
    if (process.platform === "win32") (held = new DatabaseSync(join(folder, "held"))).exec("CREATE TABLE held (one)");
    else chmodSync(root, 0o500);
    return Promise.reject(new Error("the task reader failed."));
  };
  try { await assert.rejects(saveHostState({ ...saved, system: { ...saved.system, readTasks } }, folder), /^Error: the task reader failed\. The unfinished set is still there: E/u); }
  finally {
    held?.close();
    chmodSync(root, 0o700);
  }
}));

cases.push(suite.test("the review history is saved only when this build changes its schema", async (context) => {
  for (const historyChangedFrom of [["5"], ["2"], []]) {
    const { live, folder, host: saved } = host(context);
    run(live("review-history"), "CREATE TABLE store_meta (key TEXT, value TEXT); INSERT INTO store_meta VALUES ('schema_revision', '5')");
    assert.equal(await saveHostState({ ...saved, historyChangedFrom }, folder), 0);
    assert.equal(existsSync(join(folder, "review-history")), historyChangedFrom.includes("5"));
  }
}));

cases.push(suite.test("a save refuses a store that another program still holds, and leaves no folder", async (context) => {
  const { live, folder, host: saved } = host(context);
  const holder = new DatabaseSync(live("sender-identity"));
  try {
    holder.prepare("SELECT words FROM kept").all();
    await assert.rejects(saveHostState(saved, folder), /^Error: sender-identity is still open in another program\.$/u);
  } finally { holder.close(); }
  assert.equal(existsSync(folder), false);
}));

cases.push(suite.test("a key folder's lock is not saved", async (context) => {
  const { live, lines, folder, host: saved } = host(context);
  writeFileSync(join(dirname(dirname(live("linear-webhooks"))), "write.sqlite"), "a lock");
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(readdirSync(folder, { recursive: true }).filter((name) => String(name).endsWith("write.sqlite")), []);
}));

cases.push(suite.test("a path on neither list is named, and one that stays alone is not", async (context) => {
  const { root, lines, folder, host: saved } = host(context);
  const unknown = ["state/new-store.sqlite", "state/fleet-revocation.json.new-store", "connector/new-folder/file", "launcher/tools/newtool/file"];
  for (const path of [...unknown, "state/agent-usage.json", "state/review-runs/run/file", "state/setup-cloudflare/node/credentials.json", "connector/claude-agent-profiles/node/file", "launcher/tools/releases/cairn-new/file"]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "12345");
  }
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  const { unlisted } = JSON.parse(readFileSync(join(folder, "set.json"), "utf8")) as { unlisted: { path: string; bytes: number; modifiedAt: number }[] };
  const expected = unknown.map((path) => `${root.replaceAll("\\", "/")}/${path.replace(/\/file$/u, "")}`).sort();
  assert.deepEqual(unlisted.map(({ path }) => path).sort(), expected);
  assert.ok(unlisted.every(({ bytes, modifiedAt }) => bytes === 5 && modifiedAt > 0));
  assert.equal(lines[1], `Not on Cairn's list, not saved: ${unlisted.map(({ path }) => path).join(", ")}`);
}));

cases.push(suite.test("no file has two answers", () => {
  const both = HOST_STATE.filter((entry) => HOST_STATE_LEFT_ALONE.some(({ root, path }) => {
    const [before, after] = path.split("*");
    return root === entry.root && (after === undefined ? entry.path === path || entry.path.startsWith(`${path}/`) : entry.path.startsWith(before!) && entry.path.endsWith(after));
  }));
  // Everything else in Herdr's folder is Herdr's.
  assert.deepEqual(both.map(({ name }) => name), ["herdr-config"]);
}));

cases.push(suite.test("a save that cannot read a part stops, names it and leaves no folder", async (context) => {
  const broken: Record<string, (each: ReturnType<typeof host>) => HostStatePaths | undefined> = {
    "publisher-config cannot be read": ({ host: { paths }, root }) => ({ ...paths, roots: { ...paths.roots, publisher: `${root}/\0` } }),
    "names tasks that are not there: cairn.sidecar": ({ tasks }) => { tasks.delete("cairn.sidecar"); return undefined; },
    "The install record cannot be read (SyntaxError).": ({ live }) => { writeFileSync(live("install-record"), "a-secret-key"); return undefined; },
  };
  for (const [message, breakIt] of Object.entries(broken)) {
    const each = host(context), paths = breakIt(each) ?? each.host.paths;
    await assert.rejects(saveHostState({ ...each.host, paths }, each.folder), (error: Error) => error.message.includes(message) && !error.message.includes("secret"), message);
    assert.equal(existsSync(each.folder), false, message);
  }
}));

cases.push(suite.test("the command follows the config's own places and the release link", async (context) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "host-state-command-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), LOCALAPPDATA: join(root, "local"), MODELS_ENV: join(root, "registry", "my-models.env") };
  const configPath = join(root, "config", "cairn", "config.json"), roster = join(root, "moved", "my-roster.json");
  const release = join(root, "local", "Cairn", "tools", "releases", `cairn-${"a".repeat(40)}`), link = join(dirname(release), "current");
  const moved = [roster, join(root, "moved", "agent-identities.json"), environment.MODELS_ENV, `${environment.MODELS_ENV}.installed.json`];
  for (const path of [configPath, join(root, "state", "cairn", "here"), join(release, "here"), ...moved]) mkdirSync(dirname(path), { recursive: true });
  for (const path of moved) writeFileSync(path, "old");
  const config = buildInstallConfig({ role: "member", nodeId: "host-a", uplinkUrl: "ws://127.0.0.1:1/uplink", environment });
  writeFileSync(configPath, serializeConfig({ ...config, fleet: { ...config.fleet, dispatchRosterPath: roster } }, configPath));
  symlinkSync(release, link, "junction");
  const save = async (name: string) => {
    const lines: string[] = [], print = (line: string) => { lines.push(line); };
    // It runs from a folder that is no release, as a build under test does.
    const code = await runHostStateCommand(["save", join(root, name)], { environment, platform: process.platform, repositoryRoot: root, print, warn: print });
    return { code, said: lines.join("\n") };
  };
  // The second task was planned by an install that stopped before it registered it.
  const [made, planned] = [`cairn-test-${randomUUID()}`, `cairn-test-${randomUUID()}`];
  const service = (taskName: string, recorded: unknown) => ({ target: { kind: "windows-task", taskName }, recorded });
  writeFileSync(join(root, "state", "cairn", "install-record.json"), JSON.stringify({ services: { made: service(made, []), planned: service(planned, null) } }));
  if (process.platform === "win32") {
    const task = async (script: string) => { assert.ok("answer" in await runScript(undefined, "test-task", `${script} | Out-Null; Emit @{ done = $true }`)); };
    await task(`Register-ScheduledTask -TaskPath '\\' -TaskName '${made}' -Description 'saved by a test' -Action (New-ScheduledTaskAction -Execute 'cmd.exe')`);
    context.after(() => task(`Unregister-ScheduledTask -TaskPath '\\' -TaskName '${made}' -Confirm:$false`));
  }
  const first = await save("first");
  assert.equal(first.code, 0, first.said);
  const set = JSON.parse(readFileSync(join(root, "first", "set.json"), "utf8")) as { files: { live: string }[]; release: string | null; tasks: Record<string, string> };
  assert.deepEqual(moved.filter((path) => !set.files.some(({ live }) => live === path)), []);
  assert.equal(set.release, process.platform === "win32" ? release : null);
  if (process.platform !== "win32") return;
  assert.deepEqual(Object.keys(set.tasks), [made]);
  assert.match(set.tasks[made]!, /<Task [\s\S]*saved by a test[\s\S]*cmd\.exe/u);
  // An earlier link that was moved aside, and a first one that never got into place.
  for (const left of ["aside", "next"]) {
    renameSync(existsSync(link) ? link : `${link}.aside`, `${link}.${left}`);
    const stopped = await save(left);
    assert.equal(stopped.code, 1);
    assert.match(stopped.said, /A switch to another release stopped halfway/u);
    assert.equal(existsSync(join(root, left)), false);
  }
}));

await Promise.all(cases);
}));
