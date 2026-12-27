import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { HOST_STATE } from "@cairn/contract/host-state-list";
import { withSharedPowerShell } from "@cairn/host-service";
import { saveHostState, type HostStatePaths, type HostSystem } from "../src/host-state.ts";

const query = (path: string, sql: string) => {
  const database = new DatabaseSync(path);
  try { return database.prepare(sql).all().map((row) => ({ ...row })); } finally { database.close(); }
};
/** Every table with its rows. */
const contents = (path: string) => query(path, "SELECT name FROM sqlite_master WHERE type = 'table'").map(({ name }) => [name, query(path, `SELECT * FROM "${String(name)}"`)]);
const run = (path: string, sql: string): void => {
  const database = new DatabaseSync(path);
  try { database.exec(sql); } finally { database.close(); }
};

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
  const { live } = layout(root);
  for (const { name, kind, also = [] } of HOST_STATE) {
    mkdirSync(dirname(live(name)), { recursive: true });
    if (kind === "sqlite") run(live(name), "PRAGMA journal_mode = WAL; CREATE TABLE kept (words TEXT); INSERT INTO kept VALUES ('old')");
    else for (const path of [live(name), ...also.map((each) => join(dirname(live(name)), basename(each)))]) writeFileSync(path, `old ${name}`);
  }
  writeFileSync(live("fleet-registry"), JSON.stringify({ version: 1, generation: 1, revokedHashes: [], admitted: [] }));
  writeFileSync(live("install-record"), JSON.stringify({ services: Object.fromEntries(["cairn.herdr", "cairn.sidecar"].map((taskName) => [taskName, { target: { kind: "windows-task", taskName } }])) }));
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
  return { live, lines, folder: join(root, "set"), host: { paths, system, output, machine: { nodeId: "host-a", computer: "computer-a" } } };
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
  for (const { name, kind, linked } of HOST_STATE.filter((entry) => entry.name !== "review-history")) {
    const file = set.files.find((each) => each.live === live(name));
    assert.ok(file, `${name} is not in the set`);
    const path = join(folder, file.saved);
    if (kind === "sqlite") assert.deepEqual(contents(path), contents(live(name)), name);
    else assert.deepEqual(readFileSync(path), readFileSync(live(name)), name);
    assert.equal(file.sha256 === null, linked === true, name);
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

await Promise.all(cases);
}));
