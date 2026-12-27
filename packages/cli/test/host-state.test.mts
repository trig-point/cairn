import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { HOST_STATE } from "@cairn/contract/host-state-list";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { withSharedPowerShell } from "@cairn/host-service";
import { openAsks, openInbox, openOperatorRulings, TrackedWorkStore, trackedWorkStorePath, upgradeLaneAttempts } from "@cairn/sidecar";
import { runHostStateCommand } from "../src/host-state-command.ts";
import { HERDR_WENT_BACK, hostStateFiles, restoreHostState, saveHostState, type HostStatePaths, type HostSystem } from "../src/host-state.ts";
import { settleStoppedSwap } from "../src/tracked-work-rollback.ts";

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
const registry = (nodes: readonly string[], generation = 1, typedName?: string) => JSON.stringify({
  version: 1, generation, revokedHashes: [],
  admitted: nodes.map((nodeId) => ({ nodeId, secretHash: machineSecretHash(nodeId), credentialGeneration: 1, ...(typedName === undefined ? {} : { operatorMachineName: typedName }) })),
});
/** Changes the tables too, so the store cannot stay. */
const reshape = (path: string): void => { run(path, "ALTER TABLE kept ADD COLUMN added TEXT; UPDATE kept SET words = 'new'"); };

function layout(root: string) {
  const folders = ["state", "account", "connector", "config", "publisher", "notify", "launcher", "commands", "herdr"] as const;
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
  for (const { name, kind, also = [] } of HOST_STATE) {
    mkdirSync(dirname(live(name)), { recursive: true });
    if (kind !== "sqlite") for (const path of [live(name), ...also.map((each) => join(dirname(live(name)), basename(each)))]) writeFileSync(path, `old ${name}`);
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
  const link: { release: string; problem?: string } = { release: "cairn-old" };
  const system: HostSystem = {
    readTasks: (names) => Promise.resolve(Object.fromEntries([...tasks].filter(([name]) => names.includes(name)))),
    putTasks: (put, gone) => { for (const [name, xml] of Object.entries(put)) tasks.set(name, xml); for (const name of gone) tasks.delete(name); return Promise.resolve(); },
    variable: (name, change) => {
      if (change.action === "set") variables.set(name, change.value);
      if (change.action === "delete") variables.delete(name);
      return Promise.resolve({ value: variables.get(name) });
    },
    readRelease: () => link.release,
    releaseProblem: () => link.problem,
    switchRelease: (release) => { link.release = release; return Promise.resolve(); },
  };
  const lines: string[] = [];
  const output = { print: (line: string) => { lines.push(line); }, warn: (line: string) => { lines.push(line); } };
  return { root, paths, live, tasks, variables, link, lines, folder: join(root, "set"), host: { paths, system, output, machine: { nodeId: "host-a", computer: "computer-a" } } };
}

// Each case has its own folder, so they overlap; one PowerShell session serves them all.
void test("host state", { concurrency: 5 }, (suite) => withSharedPowerShell(async () => {
const cases: Promise<void>[] = [];
cases.push(suite.test("a way back puts back what the installer writes, with its tasks, variables and release link, and leaves the rest as it is", async (context) => {
  const { root, paths, live, tasks, variables, link, lines, folder, host: saved } = host(context);
  const entries = HOST_STATE.filter(({ after: rule, inPlace, name }) => rule !== "refuses" && inPlace !== true && name !== "install-record");
  const words = () => entries.map(({ name, kind }) => [name, kind === "sqlite" ? query(live(name), "SELECT words FROM kept") : readFileSync(live(name), "utf8")]);
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  assert.match(lines.join("\n"), /^Saved \d+ files, [\d.]+ MB\.$/u);
  for (const { name, kind } of entries) {
    if (kind === "sqlite") run(live(name), "UPDATE kept SET words = 'new'");
    else {
      // The sidecar removes and adds images; it never rewrites one, and a write in place would reach the saved link too.
      if (name === "images") rmSync(live(name));
      writeFileSync(live(name), `new ${name}`);
    }
  }
  writeFileSync(live("install-record"), JSON.stringify({ services: { "cairn.extra": { target: { kind: "windows-task", taskName: "cairn.extra" } } } }));
  const [added, ownPicture] = [join(root, "state", "launchers", "cairn.extra.ps1"), join(dirname(live("images")), "sent after the save")];
  for (const path of [added, ownPicture]) writeFileSync(path, "");
  tasks.set("cairn.sidecar", "<Task>new</Task>").set("cairn.extra", "<Task>new</Task>");
  variables.set("HERDR_SOCKET_PATH", "new").set("HERDR_CONFIG_PATH", "new");
  link.release = "cairn-new";
  lines.length = 0;

  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(words(), entries.map(({ name, kind, after: rule }) => {
    const word = rule === "stays" ? "new" : "old";
    return [name, kind === "sqlite" ? [{ words: word }] : `${word} ${name}`];
  }));
  assert.deepEqual([existsSync(added), existsSync(ownPicture)], [false, true]);
  assert.deepEqual([Object.fromEntries(tasks), Object.fromEntries(variables), link], [{ "cairn.herdr": "<Task>old</Task>", "cairn.sidecar": "<Task>old</Task>" }, { HERDR_SOCKET_PATH: "old" }, { release: "cairn-old" }]);
  assert.deepEqual(leftovers(root), []);
  assert.match(lines.at(-2) ?? "", /^Put back: .*\bconfig, config-before-upgrade\b.*\.$/u);
  assert.equal(lines.at(-1), "Removed what the update added: service-launchers.", "Herdr's task did not change, so nobody is asked to restart it");
  assert.equal(new Set(hostStateFiles(paths).map(({ entry }) => entry.name)).size, HOST_STATE.length);
}));

cases.push(suite.test("a file that stays goes back, and is named, when the update changed its form or it is missing", async (context) => {
  const { root, live, lines, folder, host: saved } = host(context);
  const settings = (resume: boolean) => `[session]\nresume_agents_on_restore = ${String(resume)}\n`;
  const record = join(dirname(live("model-settings")), "models.env.installed.json");
  writeFileSync(live("agent-identities"), '{"version":1,"records":{}}');
  writeFileSync(record, '{"version":1}');
  writeFileSync(live("herdr-config"), settings(true));
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  const holder = new DatabaseSync(live("terminals"));
  holder.exec("INSERT INTO kept VALUES ('only in the WAL')");
  const wal = readFileSync(`${live("terminals")}-wal`);
  holder.close();
  for (const name of ["terminals", "sender-identity"]) reshape(live(name));
  writeFileSync(`${live("terminals")}-wal`, wal);
  writeFileSync(live("agent-identities"), '{"version":2,"records":{}}');
  writeFileSync(live("model-settings"), "NEW=1");
  writeFileSync(record, '{"version":2}');
  writeFileSync(live("herdr-config"), settings(false));
  rmSync(live("lane-templates"));
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(["agent-identities", "model-settings", "herdr-config", "lane-templates"].map((name) => readFileSync(live(name), "utf8")),
    ['{"version":1,"records":{}}', "old model-settings", settings(true), "old lane-templates"]);
  assert.deepEqual(["terminals", "sender-identity"].map((name) => query(live(name), "SELECT words FROM kept")), [[{ words: "old" }], [{ words: "old" }]]);
  assert.equal(existsSync(`${live("terminals")}-wal`), false);
  assert.deepEqual(lines.filter((line) => !line.startsWith("Put back")).sort(), [
    ...["agent-identities", "herdr-config", "model-settings", "sender-identity", "terminals"].map((name) => `${name} went back. The update changed its form.`),
    "lane-templates was missing. The saved one is used."].sort());
  assert.deepEqual(leftovers(root), []);
}));

cases.push(suite.test("a saved set of another machine, a damaged one and an unknown entry are refused before anything moves", async (context) => {
  const { live, lines, folder, host: saved } = host(context);
  assert.equal(await saveHostState(saved, folder), 0);
  writeFileSync(live("config"), "new config");
  // A stopped restore's file: a refusal must not touch it either.
  writeFileSync(`${live("config")}.original`, "aside");
  const setFile = join(folder, "set.json"), whole = readFileSync(setFile, "utf8");
  const refusal = async (machine = saved.machine): Promise<string> => {
    lines.length = 0;
    assert.equal(await restoreHostState({ ...saved, machine }, folder), 1);
    assert.equal(readFileSync(`${live("config")}.original`, "utf8"), "aside");
    return lines.join("\n");
  };
  assert.equal(await refusal({ nodeId: "host-b", computer: "computer-a" }), "The saved set is from host-a.");
  assert.equal(await refusal({ nodeId: undefined as unknown as string, computer: "computer-b" }), "The saved set is from computer-a.");
  writeFileSync(setFile, whole.replace('"saved":"config"', '"saved":"later-entry"'));
  assert.equal(await refusal(), "This build does not know the saved later-entry.");
  writeFileSync(setFile, whole);
  writeFileSync(join(folder, "config"), "damaged");
  assert.equal(await refusal(), "The saved config is missing or damaged.");
  rmSync(setFile);
  assert.equal(await refusal(), "The folder holds no complete saved set.");
  assert.equal(await saveHostState(saved, join("relative", randomUUID())), 1);
}));

cases.push(suite.test("a way back that needs something busy stops before its first change", async (context) => {
  for (const busy of ["notifications", "review-places", "link"]) {
    const { live, tasks, link, folder, host: saved } = host(context);
    assert.equal(await saveHostState(saved, folder), 0);
    writeFileSync(live("config"), "new config");
    tasks.set("cairn.sidecar", "<Task>new</Task>");
    link.release = "cairn-new";
    if (busy === "link") link.problem = "Not a release folder: cairn-old";
    if (busy === "review-places") run(live(busy), "PRAGMA user_version = 4");
    const holder = busy === "link" ? undefined : new DatabaseSync(live(busy));
    try {
      holder?.exec("BEGIN IMMEDIATE");
      await assert.rejects(restoreHostState(saved, folder), busy === "link" ? /Not a release folder/u : new RegExp(`^StoreBusyError: ${busy} is still open|${busy} is still open in another program`, "u"));
    } finally { holder?.close(); }
    assert.deepEqual([readFileSync(live("config"), "utf8"), tasks.get("cairn.sidecar"), link.release], ["new config", "<Task>new</Task>", "cairn-new"], busy);
  }
}));

cases.push(suite.test("the way back asks for a Herdr restart only when Herdr's own task changed", async (context) => {
  const { live, tasks, lines, folder, host: saved } = host(context);
  assert.equal(await saveHostState(saved, folder), 0);
  tasks.set("cairn.herdr", "<Task>new</Task>");
  writeFileSync(live("config"), "new config");
  const renamer = { renameTemporaryDocument: () => Promise.reject(new Error("held")) };
  await assert.rejects(restoreHostState({ ...saved, renamer }, folder), /held/u);
  assert.equal(tasks.get("cairn.herdr"), "<Task>old</Task>", "the first run put the task back and then failed");
  assert.equal(await restoreHostState(saved, folder), 0);
  assert.equal(tasks.get("cairn.herdr"), "<Task>old</Task>");
  assert.equal(lines.at(-1), HERDR_WENT_BACK);
}));

cases.push(suite.test("the way back refuses before it touches anything when a person's or an agent's words arrived after the save", async (context) => {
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

cases.push(suite.test("what a start writes by itself does not block the way back", async (context) => {
  const { paths, live, lines, folder, host: saved } = host(context);
  run(live("lane-attempts"), `INSERT INTO lane_attempts VALUES ('running', '${lane("running", "start")}')`);
  rmSync(live("director-inbox"));
  assert.equal(await saveHostState(saved, folder), 0);
  // The first read creates the inbox.
  openInbox(live("director-inbox")).close();
  run(live("lane-attempts"), `UPDATE lane_attempts SET state = '${lane("running", "done")}';
    INSERT INTO launches (id, node_id, generation, name, kind, launch, management, held, phase) VALUES ('check', 'host-a', 1, 'check', 'claude', '{}', 0, 0, 'ended')`);
  run(live("director-inbox"), "INSERT INTO aliases VALUES ('director', 'alias')");
  writeFileSync(paths.fleetStatePath, registry(["host-a"], 9, "a typed name"));
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(query(live("lane-attempts"), "SELECT state FROM lane_attempts"), [{ state: lane("running", "start") }]);
  assert.equal(readFileSync(paths.fleetStatePath, "utf8"), registry(["host-a"], 9, "a typed name"), "a machine's typed name stays");
}));

cases.push(suite.test("the review places go back into the same file, and only when the update changed their schema", async (context) => {
  for (const migrated of [true, false]) {
    const { live, folder, host: saved } = host(context);
    assert.equal(await saveHostState(saved, folder), 0);
    const file = statSync(live("review-places"), { bigint: true });
    run(live("review-places"), `UPDATE kept SET words = 'new'${migrated ? "; PRAGMA user_version = 4" : ""}`);
    assert.equal(await restoreHostState(saved, folder), 0);
    assert.deepEqual(query(live("review-places"), "SELECT words FROM kept"), [{ words: migrated ? "old" : "new" }]);
    const after = statSync(live("review-places"), { bigint: true });
    assert.deepEqual([after.dev, after.ino], [file.dev, file.ino]);
    rmSync(live("review-places"));
    assert.equal(await restoreHostState(saved, folder), 0);
    assert.deepEqual(query(live("review-places"), "SELECT words FROM kept"), [{ words: "old" }], "a missing one is written new");
  }
}));

cases.push(suite.test("the review history is saved only when this build changes its schema", async (context) => {
  for (const historyChangedFrom of [["5"], ["2"], []]) {
    const { live, folder, host: saved } = host(context);
    run(live("review-history"), "CREATE TABLE store_meta (key TEXT, value TEXT); INSERT INTO store_meta VALUES ('schema_revision', '5')");
    assert.equal(await saveHostState({ ...saved, historyChangedFrom }, folder), 0);
    assert.equal(existsSync(join(folder, "review-history")), historyChangedFrom.includes("5"));
    assert.equal(await restoreHostState(saved, folder), 0);
    assert.equal(existsSync(live("review-history")), true, "a history that was not saved stays");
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

cases.push(suite.test("a restore that cannot swap one file puts every move back and succeeds when it runs again", async (context) => {
  const { live, link, folder, host: saved } = host(context);
  assert.equal(await saveHostState(saved, folder), 0);
  writeFileSync(live("config"), "new config");
  reshape(live("terminals"));
  const { nodeRevocationStateFilesystem } = await import("@cairn/sidecar");
  writeFileSync(live("command"), "new command");
  let refuse = true;
  const moved: string[] = [];
  const renamer = { renameTemporaryDocument: (from: string, to: string) => {
    moved.push(to);
    if (refuse && to === live("config")) { refuse = false; return Promise.reject(new Error("held")); }
    return nodeRevocationStateFilesystem.renameTemporaryDocument(from, to);
  } };
  await assert.rejects(restoreHostState({ ...saved, renamer }, folder), /held/u);
  assert.deepEqual([readFileSync(live("config"), "utf8"), query(live("terminals"), "SELECT words FROM kept")], ["new config", [{ words: "new" }]]);
  link.release = "cairn-new";
  const system = { ...saved.system, switchRelease: (release: string) => { moved.push("link"); return saved.system.switchRelease(release); } };
  assert.equal(await restoreHostState({ ...saved, system, renamer }, folder), 0);
  assert.equal(moved.lastIndexOf("link") < moved.indexOf(live("command")), true, "the command goes back last, after the link");
  assert.deepEqual([readFileSync(live("config"), "utf8"), query(live("terminals"), "SELECT words FROM kept")], ["old config", [{ words: "old" }]]);
}));

cases.push(suite.test("a restore killed between its renames goes on when it runs again", async (context) => {
  const { root, live, folder, host: saved } = host(context);
  assert.equal(await saveHostState(saved, folder), 0);
  writeFileSync(live("config"), "new config");
  writeFileSync(live("credentials"), "new credentials");
  const added = join(dirname(live("service-launchers")), "added.ps1");
  writeFileSync(added, "");
  reshape(live("terminals"));
  const { nodeRevocationStateFilesystem } = await import("@cairn/sidecar");
  for (const lastMove of [live("config"), live("credentials")]) {
    let dead = false;
    const killed = { renameTemporaryDocument: (from: string, to: string) => {
      dead ||= to === lastMove;
      return dead ? Promise.reject(new Error("killed")) : nodeRevocationStateFilesystem.renameTemporaryDocument(from, to);
    } };
    await assert.rejects(restoreHostState({ ...saved, renamer: killed }, folder), /killed|move each file back by hand/u);
    assert.equal(existsSync(lastMove), false, "the kill leaves this file under its aside name");
  }
  const main = live("corpus-operations"), wal = `${main}-wal`;
  renameSync(main, `${main}.original`);
  writeFileSync(`${wal}.original`, "rows");
  const stopped = { renameTemporaryDocument: (from: string, to: string) => to === wal ? Promise.reject(new Error("killed")) : nodeRevocationStateFilesystem.renameTemporaryDocument(from, to) };
  await assert.rejects(settleStoppedSwap(main, stopped), /killed/u);
  await settleStoppedSwap(main, nodeRevocationStateFilesystem);
  assert.equal(readFileSync(wal, "utf8"), "rows", "a second kill loses no rows");
  // A file that the update added has no saved one to find it by.
  renameSync(added, `${added}.original`);
  assert.equal(await restoreHostState(saved, folder), 0);
  assert.deepEqual([readFileSync(live("config"), "utf8"), query(live("terminals"), "SELECT words FROM kept"), existsSync(added)], ["old config", [{ words: "old" }], false]);
  assert.deepEqual(leftovers(root), []);
}));

cases.push(suite.test("the way back needs only the saved set, also when the failed update left an unreadable config", async (context) => {
  const { root, paths, live, lines, folder, host: saved } = host(context);
  const written = { ...paths, fleetStatePath: paths.fleetStatePath.replaceAll("\\", "/") };
  assert.equal(await saveHostState({ ...saved, paths: written, machine: { nodeId: "host-a", computer: hostname() } }, folder), 0, lines.join("\n"));
  writeFileSync(live("config"), "{ half a config");
  const environment = { HOME: root, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root }, repositoryRoot = root;
  assert.equal(await runHostStateCommand(["restore", folder], { ...saved.output, environment, repositoryRoot, platform: "linux" }), 0, lines.join("\n"));
  assert.equal(readFileSync(live("config"), "utf8"), "old config");
}));

cases.push(suite.test("a key that changed after the save stays, and a missing one comes back", async (context) => {
  const kept = ["github-access", "linear-connections", "linear-webhooks", "connector-gateway-keys"];
  for (const missing of [false, true]) {
    const { live, lines, folder, host: saved } = host(context);
    assert.equal(await saveHostState(saved, folder), 0);
    const added = kept.map((name) => join(dirname(live(name)), "added"));
    for (const name of kept) {
      if (missing) rmSync(live(name));
      else writeFileSync(live(name), "renewed");
    }
    if (!missing) for (const path of added) writeFileSync(path, "first set up after the save");
    assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
    assert.deepEqual(kept.map((name) => readFileSync(live(name), "utf8")), kept.map((name) => missing ? `old ${name}` : "renewed"));
    assert.deepEqual(added.map((path) => existsSync(path)), kept.map(() => !missing));
  }
}));

cases.push(suite.test("a key file comes back byte for byte, and a key folder's lock is not saved", async (context) => {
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

await Promise.all(cases);
}));
