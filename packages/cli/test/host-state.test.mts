import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test, type TestContext } from "node:test";
import { HOST_STATE } from "@cairn/contract/host-state-list";
import { withSharedPowerShell } from "@cairn/host-service";
import { openAsks, openInbox, openOperatorRulings, TrackedWorkStore, trackedWorkStorePath, upgradeLaneAttempts } from "@cairn/sidecar";
import { runHostStateCommand } from "../src/host-state-command.ts";
import { HERDR_WENT_BACK, hostStateFiles, restoreHostState, saveHostState, type HostStatePaths, type HostSystem } from "../src/host-state.ts";

const query = (path: string, sql: string) => {
  const database = new DatabaseSync(path);
  try { return database.prepare(sql).all().map((row) => ({ ...row })); } finally { database.close(); }
};
const run = (path: string, sql: string): void => {
  const database = new DatabaseSync(path);
  try { database.exec(sql); } finally { database.close(); }
};
const lane = (requestId: string, phase: string) => JSON.stringify({
  request: { requestId, nodeId: "host-a", name: requestId, kind: "codex" }, principal: "principal", digest: "digest", id: requestId, phase });
const leftovers = (root: string) => readdirSync(root, { recursive: true }).filter((name) => /\.(?:restore|original)$/u.test(String(name)));
const registry = (nodes: readonly string[], generation = 1) => JSON.stringify({
  version: 2, generation, admitted: nodes.map((nodeId) => ({ nodeId, secretHash: `hash-of-${nodeId}`, credentialGeneration: 1 })), revokedHashes: [],
});

function layout(root: string) {
  const folders = ["state", "connector", "config", "publisher", "notify", "launcher"] as const;
  const paths: HostStatePaths = { fleetStatePath: join(root, "state", "fleet-revocation.json"),
    roots: { ...Object.fromEntries(folders.map((name) => [name, join(root, name)])), history: join(root, "history", "reviews.db") } };
  const live = (name: string): string => {
    const entry = HOST_STATE.find((candidate) => candidate.name === name);
    assert.ok(entry, name);
    const path = entry.root === "fleet" ? paths.fleetStatePath + entry.path : join(paths.roots[entry.root]!, entry.path);
    return entry.kind === "folder" ? join(path, "inside", "file") : path.replace("*", "1");
  };
  return { paths, live };
}

/** One file for every entry of the list. Made once and copied, because each new store waits for the disk. */
function makeFiles(root: string): string {
  const { paths, live } = layout(root);
  for (const { name, kind } of HOST_STATE) {
    mkdirSync(dirname(live(name)), { recursive: true });
    if (kind !== "sqlite") writeFileSync(live(name), `old ${name}`);
  }
  writeFileSync(paths.fleetStatePath, registry(["host-a"]));
  writeFileSync(live("install-record"), JSON.stringify({ services: Object.fromEntries(["cairn.herdr", "cairn.sidecar"].map((taskName) => [taskName, { target: { kind: "windows-task", taskName } }])) }));
  const store = TrackedWorkStore.open(trackedWorkStorePath(paths.fleetStatePath));
  assert.equal(store.kind, "opened");
  if (store.kind === "opened") store.store.close();
  openAsks(live("operator-asks")).close();
  openOperatorRulings(paths.fleetStatePath).close();
  openInbox(live("director-inbox")).close();
  upgradeLaneAttempts(live("lane-attempts"));
  for (const { name, kind } of HOST_STATE) if (kind === "sqlite" && !existsSync(live(name))) run(live(name), "PRAGMA journal_mode = WAL; CREATE TABLE kept (words TEXT); INSERT INTO kept VALUES ('old')");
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
  const tasks = new Map([["cairn.herdr", "<Task>old</Task>"], ["cairn.sidecar", "<Task>old</Task>"]]);
  const variables = new Map([["HERDR_SOCKET_PATH", "old"]]);
  const link = { release: "cairn-old" };
  const system: HostSystem = {
    readTasks: (names) => Promise.resolve(Object.fromEntries([...tasks].filter(([name]) => names.includes(name)))),
    putTasks: (put, gone) => { for (const [name, xml] of Object.entries(put)) tasks.set(name, xml); for (const name of gone) tasks.delete(name); return Promise.resolve(); },
    variable: (name, change) => {
      if (change.action === "set") variables.set(name, change.value);
      if (change.action === "delete") variables.delete(name);
      return Promise.resolve({ value: variables.get(name) });
    },
    readRelease: () => link.release,
    switchRelease: (release) => { link.release = release; return Promise.resolve(); },
  };
  const lines: string[] = [];
  const output = { print: (line: string) => { lines.push(line); }, warn: (line: string) => { lines.push(line); } };
  return { root, paths, live, tasks, variables, link, lines, folder: join(root, "set"), host: { paths, system, output } };
}

// Each case has its own folder, so they overlap.
void describe("host state", { concurrency: 5 }, () => {
void test("a way back puts every entry of the list back, with its tasks, variables and release link", async (context) => withSharedPowerShell(async () => {
  const { root, paths, live, tasks, variables, link, lines, folder, host: saved } = host(context);
  const words = () => HOST_STATE.filter(({ inPlace }) => inPlace !== true).map(({ name, kind, refuseIfChanged }) =>
    [name, refuseIfChanged === true ? "compared" : kind === "sqlite" ? query(live(name), "SELECT words FROM kept") : readFileSync(live(name), "utf8")]);
  const before = words();
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  assert.match(lines.join("\n"), /^Saved \d+ files, [\d.]+ MB\.$/u);

  const changing = HOST_STATE.filter(({ refuseIfChanged, inPlace, stays, name }) => refuseIfChanged !== true && inPlace !== true && stays !== true && name !== "install-record");
  const holder = new DatabaseSync(live("terminals"));
  holder.exec("INSERT INTO kept VALUES ('only in the WAL')");
  const wal = readFileSync(`${live("terminals")}-wal`);
  holder.close();
  for (const { name, kind } of changing) {
    if (kind === "sqlite") run(live(name), "ALTER TABLE kept ADD COLUMN added TEXT; UPDATE kept SET words = 'new'");
    else {
      // The sidecar removes and adds images; it never rewrites one, and a write in place would reach the saved link too.
      if (name === "images") rmSync(live(name));
      writeFileSync(live(name), `new ${name}`);
    }
  }
  writeFileSync(`${live("terminals")}-wal`, wal);
  writeFileSync(live("install-record"), JSON.stringify({ services: { "cairn.extra": { target: { kind: "windows-task", taskName: "cairn.extra" } } } }));
  const added = [join(root, "state", "launchers", "cairn.extra.ps1"), join(root, "connector", "start-attempts-2.sqlite")];
  for (const path of added) writeFileSync(path, "");
  tasks.set("cairn.sidecar", "<Task>new</Task>").set("cairn.extra", "<Task>new</Task>");
  variables.set("HERDR_SOCKET_PATH", "new").set("HERDR_CONFIG_PATH", "new");
  link.release = "cairn-new";
  lines.length = 0;

  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(words(), before);
  assert.deepEqual(added.map((path) => existsSync(path)), [false, false], "what the failed release added is gone");
  assert.deepEqual([Object.fromEntries(tasks), Object.fromEntries(variables), link], [{ "cairn.herdr": "<Task>old</Task>", "cairn.sidecar": "<Task>old</Task>" }, { HERDR_SOCKET_PATH: "old" }, { release: "cairn-old" }]);
  assert.equal(existsSync(`${live("terminals")}-wal`), false);
  assert.deepEqual(leftovers(root), []);
  assert.equal(lines.includes(HERDR_WENT_BACK), false, "Herdr's task did not change");
  assert.equal(hostStateFiles(paths).length, HOST_STATE.length);
}));

void test("the way back asks for a Herdr restart only when Herdr's own task changed", async (context) => withSharedPowerShell(async () => {
  const { tasks, lines, folder, host: saved } = host(context);
  assert.equal(await saveHostState(saved, folder), 0);
  tasks.set("cairn.herdr", "<Task>new</Task>");
  assert.equal(await restoreHostState(saved, folder), 0);
  assert.equal(tasks.get("cairn.herdr"), "<Task>old</Task>");
  assert.ok(lines.includes(HERDR_WENT_BACK));
}));

void test("the way back refuses before it touches anything when a person's or an agent's words arrived after the save", async (context) => withSharedPowerShell(async () => {
  const cases: readonly (readonly [string, string, (live: (name: string) => string, statePath: string) => void])[] = [
    ["fleet-registry", "Restore blocked by changes in fleet-registry.", (_live, statePath) => { writeFileSync(statePath, registry([], 2)); }],
    ["fleet-registry in another form", "Restore blocked by changes in fleet-registry.", (_live, statePath) => { writeFileSync(statePath, JSON.stringify({ version: 3, machines: [] })); }],
    ["operator-asks", "Restore blocked by changes in operator-asks.asks.", (live) => { run(live("operator-asks"), "INSERT INTO asks VALUES ('new', 1, '{}')"); }],
    ["director-inbox", "Restore blocked by changes in director-inbox.entries.", (live) => { run(live("director-inbox"), "INSERT INTO entries (id, director, ask_key, record) VALUES ('new', 'director', 'key', '{}')"); }],
    ["lane-attempts", "Restore blocked by changes in lane-attempts.lane_attempts.", (live) => { run(live("lane-attempts"), `INSERT INTO lane_attempts VALUES ('new', '${lane("new", "done")}')`); }],
  ];
  for (const [name, refusal, change] of cases) {
    const { paths, live, tasks, link, lines, folder, host: saved } = host(context);
    assert.equal(await saveHostState(saved, folder), 0);
    change(live, paths.fleetStatePath);
    writeFileSync(live("config"), "new config");
    tasks.set("cairn.sidecar", "<Task>new</Task>");
    link.release = "cairn-new";
    lines.length = 0;
    assert.equal(await restoreHostState(saved, folder), 2, name);
    assert.deepEqual(lines, [refusal]);
    assert.deepEqual([readFileSync(live("config"), "utf8"), tasks.get("cairn.sidecar"), link.release], ["new config", "<Task>new</Task>", "cairn-new"], name);
  }
}));

void test("what a start writes by itself does not block the way back", async (context) => withSharedPowerShell(async () => {
  const { paths, live, lines, folder, host: saved } = host(context);
  run(live("lane-attempts"), `INSERT INTO lane_attempts VALUES ('running', '${lane("running", "start")}')`);
  assert.equal(await saveHostState(saved, folder), 0);
  run(live("lane-attempts"), `UPDATE lane_attempts SET state = '${lane("running", "done")}';
    INSERT INTO launches (id, node_id, generation, name, kind, launch, management, held, phase) VALUES ('check', 'host-a', 1, 'check', 'claude', '{}', 0, 0, 'ended')`);
  run(live("director-inbox"), "INSERT INTO aliases VALUES ('director', 'alias')");
  writeFileSync(paths.fleetStatePath, JSON.stringify({ ...JSON.parse(registry(["host-a"])) as object, generation: 9 }));
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(query(live("lane-attempts"), "SELECT state FROM lane_attempts"), [{ state: lane("running", "start") }]);
}));

void test("the review places go back into the same file, and only when the update changed their schema", async (context) => withSharedPowerShell(async () => {
  for (const migrated of [true, false]) {
    const { live, folder, host: saved } = host(context);
    assert.equal(await saveHostState(saved, folder), 0);
    const file = statSync(live("review-places"), { bigint: true });
    run(live("review-places"), `UPDATE kept SET words = 'new'${migrated ? "; PRAGMA user_version = 4" : ""}`);
    assert.equal(await restoreHostState(saved, folder), 0);
    assert.deepEqual(query(live("review-places"), "SELECT words FROM kept"), [{ words: migrated ? "old" : "new" }]);
    const after = statSync(live("review-places"), { bigint: true });
    assert.deepEqual([after.dev, after.ino], [file.dev, file.ino]);
  }
}));

void test("the review history is saved only when this build changes its schema", async (context) => withSharedPowerShell(async () => {
  for (const historyChangedFrom of [["5"], ["2"], []]) {
    const { live, folder, host: saved } = host(context);
    run(live("review-history"), "CREATE TABLE store_meta (key TEXT, value TEXT); INSERT INTO store_meta VALUES ('schema_revision', '5')");
    assert.equal(await saveHostState({ ...saved, historyChangedFrom }, folder), 0);
    assert.equal(existsSync(join(folder, "review-history")), historyChangedFrom.includes("5"));
    assert.equal(await restoreHostState(saved, folder), 0);
    assert.equal(existsSync(live("review-history")), true, "a history that was not saved stays");
  }
}));

void test("a save refuses a store that another program still holds, and leaves no folder", async (context) => withSharedPowerShell(async () => {
  const { live, folder, host: saved } = host(context);
  const holder = new DatabaseSync(live("sender-identity"));
  try {
    holder.prepare("SELECT words FROM kept").all();
    await assert.rejects(saveHostState(saved, folder), /^Error: sender-identity is still open in another program\.$/u);
  } finally { holder.close(); }
  assert.equal(existsSync(folder), false);
}));

void test("a restore that cannot swap one file puts every move back and succeeds when it runs again", async (context) => withSharedPowerShell(async () => {
  const { live, folder, host: saved } = host(context);
  assert.equal(await saveHostState(saved, folder), 0);
  writeFileSync(live("config"), "new config");
  run(live("terminals"), "UPDATE kept SET words = 'new'");
  const { nodeRevocationStateFilesystem } = await import("@cairn/sidecar");
  let refuse = true;
  const renamer = { renameTemporaryDocument: (from: string, to: string) => {
    if (refuse && to === live("config")) { refuse = false; return Promise.reject(new Error("held")); }
    return nodeRevocationStateFilesystem.renameTemporaryDocument(from, to);
  } };
  await assert.rejects(restoreHostState({ ...saved, renamer }, folder), /held/u);
  assert.deepEqual([readFileSync(live("config"), "utf8"), query(live("terminals"), "SELECT words FROM kept")], ["new config", [{ words: "new" }]]);
  assert.equal(await restoreHostState({ ...saved, renamer }, folder), 0);
  assert.deepEqual([readFileSync(live("config"), "utf8"), query(live("terminals"), "SELECT words FROM kept")], ["old config", [{ words: "old" }]]);
}));

void test("a restore killed between its renames goes on when it runs again", async (context) => withSharedPowerShell(async () => {
  const { root, paths, live, folder, host: saved } = host(context);
  assert.equal(await saveHostState(saved, folder), 0);
  writeFileSync(live("config"), "new config");
  writeFileSync(paths.fleetStatePath, registry(["host-a"], 2));
  run(live("terminals"), "UPDATE kept SET words = 'new'");
  const { nodeRevocationStateFilesystem } = await import("@cairn/sidecar");
  for (const lastMove of [paths.fleetStatePath, live("config")]) {
    let dead = false;
    const killed = { renameTemporaryDocument: (from: string, to: string) => {
      dead ||= to === lastMove;
      return dead ? Promise.reject(new Error("killed")) : nodeRevocationStateFilesystem.renameTemporaryDocument(from, to);
    } };
    await assert.rejects(restoreHostState({ ...saved, renamer: killed }, folder), /killed|move each file back by hand/u);
    assert.equal(existsSync(lastMove), false, "the kill leaves this file under its aside name");
  }
  assert.equal(await restoreHostState(saved, folder), 0);
  assert.deepEqual([readFileSync(live("config"), "utf8"), query(live("terminals"), "SELECT words FROM kept")], ["old config", [{ words: "old" }]]);
  assert.deepEqual(leftovers(root), []);
}));

void test("the way back needs only the saved set, also when the failed update left an unreadable config", async (context) => withSharedPowerShell(async () => {
  const { root, paths, live, lines, folder, host: saved } = host(context);
  const written = { ...paths, fleetStatePath: paths.fleetStatePath.replaceAll("\\", "/") };
  assert.equal(await saveHostState({ ...saved, paths: written }, folder), 0, lines.join("\n"));
  writeFileSync(live("config"), "{ half a config");
  const environment = { HOME: root, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root };
  assert.equal(await runHostStateCommand(["restore", folder], { ...saved.output, environment, platform: "linux" }), 0, lines.join("\n"));
  assert.equal(readFileSync(live("config"), "utf8"), "old config");
}));

void test("a key that changed after the save stays, and a missing one comes back", async (context) => withSharedPowerShell(async () => {
  const kept = ["github-access", "linear-connections", "linear-webhooks", "connector-gateway-keys"];
  for (const missing of [false, true]) {
    const { live, lines, folder, host: saved } = host(context);
    assert.equal(await saveHostState(saved, folder), 0);
    const added = kept.map((name) => join(dirname(live(name)), "added"));
    for (const name of kept) {
      if (missing) rmSync(live(name));
      else writeFileSync(live(name), "renewed");
    }
    for (const path of added) writeFileSync(path, "first set up after the save");
    assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
    assert.deepEqual(kept.map((name) => readFileSync(live(name), "utf8")), kept.map((name) => missing ? `old ${name}` : "renewed"));
    assert.deepEqual(added.map((path) => existsSync(path)), kept.map(() => true));
  }
}));

void test("a key file comes back byte for byte, and a key folder's lock is not saved", async (context) => withSharedPowerShell(async () => {
  const { live, lines, folder, host: saved } = host(context);
  const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0xff, 0x00, 0x80, 0x0d, 0x0a]);
  writeFileSync(live("credentials"), bytes);
  const lock = join(dirname(dirname(live("linear-webhooks"))), "write.sqlite");
  writeFileSync(lock, "a lock");
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  writeFileSync(live("credentials"), "new");
  writeFileSync(lock, "a newer lock");
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual([readFileSync(live("credentials")), readFileSync(lock, "utf8")], [bytes, "a newer lock"]);
  assert.deepEqual(readdirSync(folder, { recursive: true }).filter((name) => String(name).endsWith("write.sqlite")), []);
}));

void test("a folder without its last file is no saved set", async (context) => withSharedPowerShell(async () => {
  const { live, lines, folder, host: saved } = host(context);
  assert.equal(await saveHostState(saved, folder), 0);
  rmSync(join(folder, "set.json"));
  writeFileSync(live("config"), "new config");
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 1);
  assert.deepEqual([lines, readFileSync(live("config"), "utf8")], [["The folder holds no complete saved set."], "new config"]);
  assert.equal(await saveHostState(saved, join("relative", randomUUID())), 1);
}));
});
