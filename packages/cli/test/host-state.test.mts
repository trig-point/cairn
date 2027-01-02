import { MERGE_STOPS_SWITCH_TABLE, liftSchema } from "@cairn/contract/lifted-stops";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { CONNECTOR_UPLINK_PATH, DIRECTOR_RESET_NOTICE_SENDER, fleetParentRefFromWire, fleetParentRefKey, LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_PATH, LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX, MESSAGE_KEPT_MS, PERSON_CHECK_LATCH_FILE_NAME, PERSON_CHECK_WAIT_MS, PERSON_CHECK_WEB_LATCH_PREFIX, PROTOCOL_VERSION_MAX, SIDECAR_AUTH_SUBPROTOCOL, type AskOperation } from "@cairn/contract";
import { CONNECTOR_PROTOCOL_VERSION, LANE_UPLINK_PATH, machineSubprotocols, type RawAgentSnapshot } from "@cairn/contract/fleet";
import { configSchema } from "@cairn/contract/config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { DESIGN_DECISION_PROOFS_SUFFIX, DIRECTOR_INBOX_STAGING_PREFIX, HOST_STATE, HOST_STATE_LEFT_ALONE, hostStatePath, MERGE_READINESS_ANSWERS_TABLE, unlistedHostState } from "@cairn/contract/host-state-list";
import { takeReservationLock } from "@cairn/critic-harness";
import { buildHostInstallConfig, buildInstallConfig, resolveInstallLockPath } from "@cairn/contract/install-config";
import { HOST_STATE_RESTORE_READY, HOST_STATE_RESTORE_WAIT_EXIT_CODE } from "@cairn/contract/config-values";
import { recordOpenMove, resolveHostRecordPaths } from "@cairn/contract/host-record";
import { readRunningInstall, tryTakeRunLock } from "@cairn/host-service";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { putTaskXml, readTaskXml, runScript, withSharedPowerShell } from "@cairn/host-service";
import { composeSidecar, hostInboxStorage, nodeRevocationStateFilesystem, openAsks, openInbox, openOperatorRulings, openPersonCheckStore, reconcileAskImages, runClientHello, TrackedWorkStore, trackedWorkStorePath, upgradeLaneAttempts } from "@cairn/sidecar";
import { WebSocket } from "ws";
import { registeredAgents, runHostStateCommand } from "../src/host-state-command.ts";
import { HERDR_WENT_BACK, hostStateFiles, RESTORE_INTERRUPTED_CHANGED_EXIT_CODE, restoreHostState, saveHostState, type HostStatePaths, type HostSystem } from "../src/host-state.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";

const query = (path: string, sql: string) => {
  const database = new DatabaseSync(path);
  try { return database.prepare(sql).all().map((row) => ({ ...row })); } finally { database.close(); }
};
/** Every table with its rows, those in the WAL included. */
const contents = (path: string) => query(path, "SELECT name FROM sqlite_master WHERE type = 'table'").map(({ name }) => [name, query(path, `SELECT * FROM "${String(name)}"`)]);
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
async function until(done: () => boolean): Promise<void> {
  const end = Date.now() + BACKUP_TEST_HANG_CEILING_MILLISECONDS;
  while (!done()) {
    if (Date.now() > end) return;
    await new Promise((resolve) => { setImmediate(resolve); });
  }
}
const STAYS = "Nothing was changed. To stay on this release, start Cairn's tasks.";
const over = (folder: string): string => `To put the saved files back and keep the changed ones beside them, where Cairn does not read them, run: cairn host-state restore "${folder}" --replace-changed`;
const NOT_STARTED = "Cairn is not started. In PowerShell: 'cairn.sidecar' | ForEach-Object { Enable-ScheduledTask -TaskPath '\\' -TaskName $_; Start-ScheduledTask -TaskPath '\\' -TaskName $_ }";
/** Changes the tables too, so the store cannot stay. */
const reshape = (path: string): void => { run(path, "ALTER TABLE kept ADD COLUMN added TEXT; UPDATE kept SET words = 'new'"); };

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
function leaveInWal(path: string, extraSql = ""): void {
  const database = new DatabaseSync(path);
  database.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE kept (words TEXT); INSERT INTO kept VALUES ('old'); ${extraSql}`);
  const files = [path, `${path}-wal`].map((each) => [each, readFileSync(each)] as const);
  database.close();
  for (const [each, bytes] of files) writeFileSync(each, bytes);
}

/** One file for every entry of the list. Made once and copied, because each new store waits for the disk. */
function makeFiles(root: string): string {
  const { paths, live } = layout(root);
  for (const { name, kind, also = [] } of HOST_STATE) {
    mkdirSync(dirname(live(name)), { recursive: true });
    if (kind !== "sqlite") for (const path of [live(name), ...also.map((each) => live(name, each))]) writeFileSync(path, `old ${basename(path)}`);
  }
  writeFileSync(paths.fleetStatePath, registry(["host-a"]));
  writeFileSync(live("install-record"), JSON.stringify({ services: Object.fromEntries(["cairn.herdr", "cairn.sidecar"].map((taskName) => [taskName, { target: { kind: "windows-task", taskName }, recorded: [] }])) }));
  const store = TrackedWorkStore.open(trackedWorkStorePath(paths.fleetStatePath));
  assert.equal(store.kind, "opened");
  if (store.kind === "opened") store.store.close();
  openAsks(live("operator-asks")).close();
  openOperatorRulings(paths.fleetStatePath).close();
  openInbox(live("director-inbox")).close();
  upgradeLaneAttempts(live("lane-attempts"));
  for (const { name, kind } of HOST_STATE) {
    if (kind === "sqlite" && !existsSync(live(name))) {
      leaveInWal(live(name), name === "review-history" ? "CREATE TABLE store_meta (key TEXT, value TEXT); INSERT INTO store_meta VALUES ('schema_revision', '5')" : "");
    }
  }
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
  const variables = new Map([["HERDR_SOCKET_PATH", "old"]]);
  const link: { release: string | undefined; problem?: string } = { release: "cairn-old" }, agents = ["claude", "codex"], off = new Set<string>(), running = new Set<string>();
  const system: HostSystem = {
    readTasks: (names) => Promise.resolve(Object.fromEntries([...tasks].filter(([name]) => names.includes(name)))),
    putTasks: (put, gone, disable) => {
      for (const [name, xml] of Object.entries(put)) { tasks.set(name, xml); off.delete(name); }
      for (const name of gone) tasks.delete(name);
      for (const name of disable) off.add(name);
      return Promise.resolve();
    },
    running: (names) => Promise.resolve(names.filter((name) => running.has(name))),
    variable: (name, change) => {
      if (change.action === "set") variables.set(name, change.value);
      if (change.action === "delete") variables.delete(name);
      return Promise.resolve({ value: variables.get(name) });
    },
    registeredAgents: () => Promise.resolve({ found: [...agents], unread: [] }),
    readRelease: () => link.release,
    releaseProblem: () => link.problem,
    switchRelease: (release) => { link.release = release; return Promise.resolve(); },
  };
  const lines: string[] = [];
  const output = { print: (line: string) => { lines.push(line); }, warn: (line: string) => { lines.push(line); } };
  return { root, paths, live, tasks, off, running, variables, link, agents, lines, folder: join(root, "set"), host: { paths, system, output, machine: { nodeId: "host-a", computer: "computer-a" }, program: "cairn" } };
}

// Each case has its own folder, so they overlap; one PowerShell session serves them all.
void test("host state", { concurrency: 5 }, (suite) => withSharedPowerShell(async () => {
const cases: Promise<void>[] = [];
cases.push(suite.test("an inbox backup restores without bringing expired mail or closed notices back", async context => {
  const { live, lines, folder, host: saved } = host(context);
  const path = live("director-inbox");
  const ref = { kind: "cairn", node: "host-a", value: randomUUID() } as const;
  const writer = { ...ref, value: randomUUID() };
  const old = () => new Date(Date.now() - MESSAGE_KEPT_MS - 24 * 60 * 60_000);
  const owner = { ref };
  const notice = { subjectLaneRef: writer, noticeKind: "turn", completionIdentity: { generation: 1, sequence: 1 }, text: "Turn ended" };
  let database = openInbox(path);
  const inbox = hostInboxStorage(() => database, error => assert.fail(String(error)), old);
  const sent = inbox.send(owner, { id: randomUUID(), senderRef: writer, written: "--parent", text: "Already read", question: false },
    { box: "lanes", priority: "normal", senderName: "writer", senderMachine: ref.node });
  assert.equal(sent.kind, "committed");
  const waiting = inbox.upsertNotice(owner, notice);
  assert.equal(waiting.kind, "stored");
  const handled = inbox.upsertNotice(owner, { ...notice, noticeKind: "other-turn" });
  assert.equal(handled.kind, "stored");
  inbox.ack(owner, [{ store: "orchestrator", id: sent.receipt.entryId }, { store: "orchestrator", id: handled.id }]);
  database.close();
  assert.equal(await saveHostState(saved, folder), 0);
  database = openInbox(path);
  inbox.ack(owner, [{ store: "orchestrator", id: waiting.id }]);
  const current = hostInboxStorage(() => database, error => assert.fail(String(error)));
  assert.equal(current.purge().kind, "purged");
  database.close();
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(query(path, "SELECT id FROM inbox_entries"), []);
  assert.deepEqual(query(path, "SELECT id FROM inbox_receipts"), []);
  database = openInbox(path);
  try { assert.equal(current.upsertNotice(owner, notice).kind, "replayed"); }
  finally { database.close(); }
}));

cases.push(suite.test("a restore resumes after it installed an inbox prepared by retention", async context => {
  const { root, live, lines, folder, variables, host: saved } = host(context);
  const path = live("director-inbox");
  const ref = { kind: "cairn", node: "host-a", value: randomUUID() } as const;
  const writer = { ...ref, value: randomUUID() };
  const old = () => new Date(Date.now() - MESSAGE_KEPT_MS - 24 * 60 * 60_000);
  const owner = { ref };
  const finishNotice = (sequence: number) => {
    const database = openInbox(path);
    try {
      const inbox = hostInboxStorage(() => database, error => assert.fail(String(error)), old);
      const notice = inbox.upsertNotice(owner, { subjectLaneRef: writer, noticeKind: "turn", completionIdentity: { generation: 1, sequence }, text: "Expired" });
      assert.equal(notice.kind, "stored");
      inbox.ack(owner, [{ store: "orchestrator", id: notice.id }]);
    } finally { database.close(); }
  };
  finishNotice(1);
  assert.equal(await saveHostState(saved, folder), 0);
  finishNotice(2);
  const before = createHash("sha256").update(readFileSync(path)).digest("hex");
  const backupHash = createHash("sha256").update(readFileSync(join(folder, "director-inbox"))).digest("hex");
  variables.set("HERDR_SOCKET_PATH", "new");
  const system = { ...saved.system, variable: (...args: Parameters<HostSystem["variable"]>) => {
    if (args[1].action !== "read") throw new Error("Restore stopped at settings");
    return saved.system.variable(...args);
  } };
  assert.equal(await restoreHostState({ ...saved, system }, folder), 1);
  assert.ok(lines.some(line => line.includes("Restore stopped at settings")));
  const prepared = readFileSync(path);
  const installed = createHash("sha256").update(prepared).digest("hex");
  assert.notEqual(installed, before);
  assert.notEqual(installed, backupHash);
  run(path, "INSERT INTO host_notices VALUES ('arrived during interruption')");
  assert.equal(await restoreHostState(saved, folder), RESTORE_INTERRUPTED_CHANGED_EXIT_CODE);
  assert.ok(lines.some(line => line.includes("Changed since this restore stopped") && line.includes(path)));
  writeFileSync(path, prepared);
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(query(path, "SELECT id FROM inbox_entries"), []);
  assert.deepEqual(query(path, "SELECT sequence FROM inbox_notices"), [{ sequence: 2 }]);
  assert.equal(variables.get("HERDR_SOCKET_PATH"), "old");
  assert.deepEqual(leftovers(root), []);
}));

cases.push(suite.test("guarded restore carries the completion of a notice posted and purged after the save", async context => {
  const { live, lines, folder, host: saved } = host(context);
  const path = live("director-inbox");
  rmSync(path);
  const versionZero = new DatabaseSync(path);
  try { versionZero.exec(readFileSync(new URL("../../sidecar/test/stores/director-inbox-v0.sql", import.meta.url), "utf8")); }
  finally { versionZero.close(); }
  assert.equal(await saveHostState(saved, folder), 0);
  const ref = { kind: "cairn", node: "host-a", value: randomUUID() } as const;
  const owner = { ref };
  const sessionOwner = { ref: { kind: "session", node: ref.node, value: randomUUID() } } as const;
  const notice = { subjectLaneRef: { ...ref, value: randomUUID() }, noticeKind: "turn", completionIdentity: { generation: 1, sequence: 1 }, text: "New turn" };
  let at = new Date(Date.now() - MESSAGE_KEPT_MS - 24 * 60 * 60_000);
  let database = openInbox(path);
  const inbox = hostInboxStorage(() => database, error => assert.fail(String(error)), () => at);
  try {
    const posted = inbox.upsertNotice(sessionOwner, notice);
    assert.equal(posted.kind, "stored");
    assert.equal(inbox.bindAlias({ ...owner, provenAlias: sessionOwner.ref }).kind, "bound");
    inbox.ack(owner, [{ store: "orchestrator", id: posted.id }]);
    at = new Date();
    assert.equal(inbox.purge().kind, "purged");
    assert.deepEqual(database.prepare("SELECT id FROM inbox_entries").all(), []);
  } finally { database.close(); }
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  database = openInbox(path);
  try {
    assert.equal(inbox.upsertNotice(owner, notice).kind, "replayed");
    assert.equal(inbox.upsertNotice(sessionOwner, notice).kind, "replayed");
    assert.equal(inbox.upsertNotice(owner, { ...notice, completionIdentity: { generation: 1, sequence: 2 } }).kind, "stored");
  } finally { database.close(); }
}));

cases.push(suite.test("guarded restore keeps new and replacement notices that are still pending", async context => {
  const { live, lines, folder, host: saved } = host(context);
  const path = live("director-inbox");
  const ref = { kind: "cairn", node: "host-a", value: randomUUID() } as const;
  const sessionRef = { kind: "session", node: ref.node, value: randomUUID() } as const;
  const owner = { ref }, sessionOwner = { ref: sessionRef };
  const turn = { subjectLaneRef: { ...ref, value: randomUUID() }, noticeKind: "turn", completionIdentity: { generation: 1, sequence: 1 }, text: "First turn" };
  let at = new Date("2026-12-30T10:00:00.000Z");
  let database = openInbox(path);
  const inbox = hostInboxStorage(() => database, error => assert.fail(String(error)), () => at);
  const first = inbox.upsertNotice(owner, turn);
  assert.equal(first.kind, "stored");
  database.close();
  assert.equal(await saveHostState(saved, folder), 0);
  database = openInbox(path);
  at = new Date("2026-12-30T10:01:00.000Z");
  const replacement = { ...turn, text: "Replacement turn", completionIdentity: { generation: 1, sequence: 2 } };
  const afterSave = { ...turn, noticeKind: "follow-up", text: "Arrived after the save" };
  const updated = inbox.upsertNotice(owner, replacement);
  const fresh = inbox.upsertNotice(sessionOwner, afterSave);
  assert.equal(updated.kind, "stored");
  assert.equal(fresh.kind, "stored");
  assert.equal(inbox.bindAlias({ ...owner, provenAlias: sessionRef }).kind, "bound");
  assert.equal(inbox.read(owner, "lanes").kind, "page");
  assert.equal(inbox.setWakeProblem(owner, [{ store: "orchestrator", id: fresh.id }], "Wake pending").kind, "saved");
  const pending = inbox.openEntries(owner, "lanes");
  assert.equal(pending.kind, "open");
  database.close();
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  database = openInbox(path);
  try {
    const open = inbox.openEntries(owner, "lanes");
    assert.equal(open.kind, "open");
    const fields = (entries: typeof open.entries) => entries.map(item => ({
      ...item.entry,
      ...item.store === "orchestrator" ? { seq: undefined } : {},
    }));
    assert.deepEqual(open.entries.map(item => item.entry.id), [updated.id, fresh.id]);
    assert.deepEqual(fields(open.entries), fields(pending.entries));
    assert.equal(inbox.upsertNotice(owner, replacement).kind, "replayed");
    assert.equal(inbox.upsertNotice(owner, afterSave).kind, "replayed");
  } finally { database.close(); }
}));

cases.push(suite.test("replace-changed restores a page-damaged inbox and keeps its bytes beside the replacement", async context => {
  const { live, lines, folder, host: saved } = host(context);
  const path = live("director-inbox");
  assert.equal(await saveHostState(saved, folder), 0);
  const [table] = query(path, "SELECT rootpage FROM sqlite_schema WHERE name = 'inbox_notices'");
  const [pragma] = query(path, "PRAGMA page_size");
  const page = Number(pragma?.page_size), offset = (Number(table?.rootpage) - 1) * page;
  assert.ok(page > 0 && offset > 0);
  const damaged = readFileSync(path).fill(255, offset, offset + page);
  assert.ok(damaged.length >= offset + page);
  writeFileSync(path, damaged);
  run(path, "PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;");
  assert.throws(() => query(path, "SELECT * FROM inbox_notices"), /malformed/u);
  assert.equal(await restoreHostState(saved, folder, true), 0, lines.join("\n"));
  assert.ok(lines.some(line => line.includes("Could not carry over live inbox notices and completion marks")));
  assert.deepEqual(readFileSync(`${path}.changed-1`), damaged);
  assert.deepEqual(query(path, "PRAGMA quick_check"), [{ quick_check: "ok" }]);
}));

cases.push(suite.test("guarded restore keeps the bytes of an inbox with an invalid pending notice", async context => {
  const { live, lines, folder, host: saved } = host(context);
  const path = live("director-inbox");
  assert.equal(await saveHostState(saved, folder), 0);
  const ref = { kind: "cairn", node: "host-a", value: randomUUID() } as const;
  const db = openInbox(path);
  try {
    const inbox = hostInboxStorage(() => db, error => assert.fail(String(error)));
    assert.equal(inbox.upsertNotice({ ref }, { subjectLaneRef: { ...ref, value: randomUUID() }, noticeKind: "turn",
      completionIdentity: { generation: 1, sequence: 1 }, text: "A turn finished" }).kind, "stored");
    db.exec("UPDATE inbox_entries SET posted_at = 'invalid timestamp'");
  } finally { db.close(); }
  const damaged = readFileSync(path);
  assert.deepEqual(query(path, "PRAGMA quick_check"), [{ quick_check: "ok" }]);
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.ok(lines.some(line => line.includes("Could not carry over live inbox notices and completion marks")));
  assert.deepEqual(readFileSync(`${path}.changed-1`), damaged);
  assert.deepEqual(query(path, "SELECT * FROM inbox_entries"), []);
}));

cases.push(suite.test("guarded restore keeps unread reset notices and their confirmation links", async context => {
  const { live, lines, folder, host: saved } = host(context);
  const path = live("director-inbox");
  const director = { kind: "cairn", node: "host-a", value: randomUUID() } as const;
  const owner = fleetParentRefKey(fleetParentRefFromWire(director));
  const postReset = (key: string, text: string) => {
    const id = randomUUID(), database = openInbox(path);
    try {
      database.prepare("INSERT INTO entries (id, director, ask_key, record) VALUES (?, ?, ?, ?)").run(id, owner, randomUUID(),
        JSON.stringify({ id, director, sender: { ...director, value: DIRECTOR_RESET_NOTICE_SENDER }, postedAt: new Date().toISOString(),
          body: { kind: "message", text, from: { name: "Cairn", machine: director.node } }, acknowledgedAt: null, askId: null }));
      database.prepare("INSERT INTO host_notices VALUES (?)").run(key);
      database.prepare("INSERT INTO reset_notice_entries VALUES (?, ?, 0)").run(key, id);
    } finally { database.close(); }
    return id;
  };
  const first = postReset("first-reset", "Reset reported");
  assert.equal(await saveHostState(saved, folder), 0);
  run(path, "UPDATE entries SET record = json_set(record, '$.body.text', 'Reset confirmed'); UPDATE reset_notice_entries SET confirmed = 1");
  const second = postReset("second-reset", "Reset reported after save");
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(query(path, `SELECT id, json_extract(record, '$.body.text') AS text FROM entries WHERE unread = 1 ORDER BY sequence`),
    [{ id: first, text: "Reset confirmed" }, { id: second, text: "Reset reported after save" }]);
  assert.deepEqual(query(path, "SELECT key, entry_id, confirmed FROM reset_notice_entries ORDER BY key"),
    [{ key: "first-reset", entry_id: first, confirmed: 1 }, { key: "second-reset", entry_id: second, confirmed: 0 }]);
  assert.deepEqual(query(path, "SELECT key FROM host_notices ORDER BY key"), [{ key: "first-reset" }, { key: "second-reset" }]);
}));

cases.push(suite.test("restore prefers the newer inbox moved aside during an earlier attempt", async context => {
  const { live, lines, folder, variables, host: saved } = host(context);
  const path = live("director-inbox");
  const ref = { kind: "cairn", node: "host-a", value: randomUUID() } as const;
  const owner = { ref };
  const turn = { subjectLaneRef: { ...ref, value: randomUUID() }, noticeKind: "turn", completionIdentity: { generation: 1, sequence: 1 }, text: "Turn ended" };
  const post = (inboxPath: string, sequence: number): void => {
    const db = openInbox(inboxPath);
    try {
      const inbox = hostInboxStorage(() => db, error => assert.fail(String(error)));
      assert.equal(inbox.upsertNotice(owner, { ...turn, completionIdentity: { generation: 1, sequence } }).kind, "stored");
    } finally { db.close(); }
  };
  post(path, 1);
  assert.equal(await saveHostState(saved, folder), 0);
  post(path, 2);
  run(path, "INSERT INTO entries (id, director, ask_key, record) VALUES ('accepted', 'director', 'ask', '{}')");
  variables.set("HERDR_SOCKET_PATH", "new");
  const system = { ...saved.system, variable: (...args: Parameters<HostSystem["variable"]>) => {
    if (args[1].action !== "read") throw new Error("Restore stopped at settings");
    return saved.system.variable(...args);
  } };
  assert.equal(await restoreHostState({ ...saved, system }, folder, true), 1);
  assert.equal(existsSync(`${path}.changed-1`), true);
  renameSync(path, `${path}.original`);
  post(`${path}.original`, 3);
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(query(path, "SELECT sequence FROM inbox_notices"), [{ sequence: 3 }]);
}));

cases.push(suite.test("undoing an update keeps the live open pull list and its additive readiness answers", async (context) => {
  const { live, lines, folder, host: saved, link } = host(context);
  const readiness = live("readiness"), proofs = live("design-decision-proofs");
  run(readiness, "CREATE TABLE open_pulls (number INTEGER); INSERT INTO open_pulls VALUES (1); PRAGMA user_version = 1;");
  run(proofs, "CREATE TABLE proofs (merge_commit_sha TEXT)");
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  link.release = "cairn-new";
  run(readiness, `CREATE TABLE ${MERGE_READINESS_ANSWERS_TABLE} (generation INTEGER);
    INSERT INTO ${MERGE_READINESS_ANSWERS_TABLE} VALUES (2); INSERT INTO open_pulls VALUES (2)`);
  run(proofs, "INSERT INTO proofs VALUES ('squash')");
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.equal(link.release, "cairn-old");
  assert.deepEqual(query(readiness, "SELECT * FROM open_pulls ORDER BY number"), [{ number: 1 }, { number: 2 }]);
  assert.deepEqual(query(readiness, `SELECT * FROM ${MERGE_READINESS_ANSWERS_TABLE}`), [{ generation: 2 }]);
  assert.deepEqual(query(proofs, "SELECT merge_commit_sha FROM proofs"), [{ merge_commit_sha: "squash" }]);
}));
cases.push(suite.test("undo keeps live lifts and both stops switches across the additive table", async (context) => {
  const { live, lines, folder, host: saved, link } = host(context);
  const stops = live("lifted-stops");
  run(stops, "CREATE TABLE lifts (id INTEGER); CREATE TABLE start_stops_switch (enabled INTEGER);");
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  link.release = "cairn-new";
  run(stops, `CREATE TABLE ${MERGE_STOPS_SWITCH_TABLE} (repository_id INTEGER PRIMARY KEY, enabled INTEGER);
    INSERT INTO ${MERGE_STOPS_SWITCH_TABLE} VALUES (42, 1); INSERT INTO lifts VALUES (1); INSERT INTO start_stops_switch VALUES (1);`);
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(query(stops, `SELECT * FROM ${MERGE_STOPS_SWITCH_TABLE}`), [{ repository_id: 42, enabled: 1 }]);
  assert.equal(await saveHostState(saved, folder + "-reverse"), 0, lines.join("\n"));
  run(stops, `DROP TABLE ${MERGE_STOPS_SWITCH_TABLE}; INSERT INTO lifts VALUES (2); INSERT INTO start_stops_switch VALUES (0);`);
  assert.equal(await restoreHostState(saved, folder + "-reverse"), 0, lines.join("\n"));
  assert.deepEqual(query(stops, "SELECT * FROM lifts ORDER BY id"), [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(query(stops, "SELECT * FROM start_stops_switch ORDER BY rowid"), [{ enabled: 1 }, { enabled: 0 }]);
}));
cases.push(suite.test("update undo and re-upgrade preserve readable design refusals and lift revocations", async context => {
  const { live, lines, folder, host: saved, link } = host(context), starts = live("readiness-starts"), stops = live("lifted-stops");
  run(starts, "CREATE TABLE readiness_starts (reasons TEXT NOT NULL); PRAGMA user_version = 1;");
  run(stops, "CREATE TABLE lifts (record TEXT NOT NULL) STRICT");
  link.release = "cairn-8a8d58b";
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  link.release = "cairn-new";
  run(starts, `INSERT INTO readiness_starts VALUES ('[{"kind":"wait","where":"description","words":"Use the proxy conflicts with use the direct API","decisionId":"muse"}]')`);
  const lift = { id: "lift", subject: { kind: "start", connectionId: "work", issueId: "muse" }, ticket: "CAI-7618", by: "operator", why: "Approved", at: "2026-12-30T00:00:00Z",
    reasons: [{ reason: { kind: "design-decision", decisionId: "muse", line: "use the direct API", evidenceHash: "proof" }, text: "Use the proxy" }] };
  run(stops, `INSERT INTO lifts VALUES ('${JSON.stringify(lift)}')`);
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.equal(link.release, "cairn-8a8d58b");
  assert.deepEqual(query(starts, `SELECT user_version, json_extract(reasons, '$[0].kind') AS kind, json_extract(reasons, '$[0].words') AS words FROM readiness_starts, pragma_user_version`),
    [{ user_version: 1, kind: "wait", words: "Use the proxy conflicts with use the direct API" }]);
  assert.equal(await saveHostState(saved, folder + "-again"), 0, lines.join("\n"));
  run(stops, `UPDATE lifts SET record = json_set(record, '$.takenBack', json('{"by":"operator","at":"2026-12-31T00:00:00Z"}'))`);
  link.release = "cairn-new";
  assert.deepEqual(query(starts, "SELECT json_extract(reasons, '$[0].decisionId') AS decision FROM readiness_starts"), [{ decision: "muse" }]);
  assert.deepEqual(liftSchema.parse(JSON.parse(String(query(stops, "SELECT record FROM lifts")[0]?.record))), { ...lift, takenBack: { by: "operator", at: "2026-12-31T00:00:00Z" } });
}));
cases.push(suite.test("update and undo keep decision candidates written on either release", async context => {
  const { paths, lines, folder, host: saved, link } = host(context);
  const proofs = paths.fleetStatePath + DESIGN_DECISION_PROOFS_SUFFIX;
  run(proofs, "CREATE TABLE follows_readings (record TEXT NOT NULL) STRICT; INSERT INTO follows_readings VALUES ('before update')");
  assert.equal(await saveHostState({ ...saved, forUpdate: true }, folder), 0, lines.join("\n"));
  const manifest = JSON.parse(readFileSync(join(folder, "set.json"), "utf8")) as { files: { live: string }[] };
  assert.ok(manifest.files.some(file => file.live === proofs));
  link.release = "cairn-new";
  assert.deepEqual(query(proofs, "SELECT record FROM follows_readings"), [{ record: "before update" }]);
  run(proofs, "INSERT INTO follows_readings VALUES ('after update')");
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.equal(link.release, "cairn-old");
  assert.deepEqual(query(proofs, "SELECT record FROM follows_readings ORDER BY rowid"), [{ record: "before update" }, { record: "after update" }]);
}));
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
      if (kind === "sqlite") assert.deepEqual(contents(path), contents(place), name);
      else assert.deepEqual(readFileSync(path), readFileSync(place), place);
      assert.equal(file.sha256, linked === true ? null : digest, place);
    }
  }
}));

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
      writeFileSync(live(name), `new ${basename(live(name))}`);
    }
  }
  writeFileSync(live("install-record"), JSON.stringify({ services: { "cairn.extra": { target: { kind: "windows-task", taskName: "cairn.extra" }, recorded: [] } } }));
  const [added, ownPicture] = [join(root, "state", "launchers", "cairn.extra.ps1"), join(dirname(live("images")), "sent after the save")];
  for (const path of [added, ownPicture]) writeFileSync(path, "");
  tasks.set("cairn.sidecar", "<Task>new</Task>").set("cairn.extra", "<Task>new</Task>");
  variables.set("HERDR_SOCKET_PATH", "new").set("HERDR_CONFIG_PATH", "new");
  link.release = "cairn-new";
  lines.length = 0;

  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(words(), entries.map(({ name, kind, after: rule }) => {
    const word = rule === "stays" || rule === "kept" ? "new" : "old";
    return [name, kind === "sqlite" ? [{ words: word }] : `${word} ${basename(live(name))}`];
  }));
  assert.deepEqual([existsSync(added), existsSync(ownPicture)], [false, true]);
  assert.deepEqual([Object.fromEntries(tasks), Object.fromEntries(variables), link], [{ "cairn.herdr": "<Task>old</Task>", "cairn.sidecar": "<Task>old</Task>", "other.task": "<Task>other</Task>" }, { HERDR_SOCKET_PATH: "old" }, { release: "cairn-old" }]);
  assert.deepEqual(leftovers(root), []);
  assert.match(lines.at(-5) ?? "", /^Put back: .*\bconfig, config-before-upgrade\b.*\.$/u);
  assert.equal(lines.at(-4), "Tasks and settings put back: cairn.sidecar, cairn.extra, HERDR_SOCKET_PATH, HERDR_CONFIG_PATH.");
  assert.equal(lines.at(-3), "Removed what the update added: service-launchers.", "Herdr's task did not change, so nobody is asked to restart it");
  assert.equal(new Set(hostStateFiles(paths).map(({ entry }) => entry.name)).size, HOST_STATE.length);
}));

cases.push(suite.test("a way back never writes the saved messages back, also over a changed form or a missing file", async (context) => {
  for (const change of [reshape, (path: string) => { rmSync(path); }]) {
    const { live, lines, folder, host: saved } = host(context);
    const messages = live("agent-messages");
    assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
    change(messages);
    const left = existsSync(messages) ? contents(messages) : "missing";
    assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
    assert.deepEqual(existsSync(messages) ? contents(messages) : "missing", left, lines.join("\n"));
  }
  // Messages sent after a restore stopped are not changes to it.
  const { live, lines, folder, host: saved } = smallHost(context, ["agent-messages"]), templates = live("lane-templates");
  assert.equal(await saveHostState(saved, folder), 0);
  rmSync(templates);
  writeFileSync(live("config"), "{}");
  assert.equal(await restoreHostState(stoppingAfter(saved, templates), folder), 1);
  run(live("agent-messages"), "UPDATE kept SET words = 'sent since'");
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(query(live("agent-messages"), "SELECT words FROM kept"), [{ words: "sent since" }]);
}));

cases.push(suite.test("a file that stays goes back, and is named, when the update changed its form or it is missing", async (context) => {
  const { root, live, lines, folder, host: saved } = host(context);
  const settings = (resume: boolean) => `[session]\nresume_agents_on_restore = ${String(resume)}\n`;
  const record = live("model-settings", ".installed.json");
  writeFileSync(live("agent-identities"), '{"version":1,"records":{}}');
  writeFileSync(record, '{"version":1}');
  writeFileSync(live("herdr-config"), settings(true));
  const herdrBackup = live("herdr-config", "config.toml.cairn-member-restore.json");
  rmSync(herdrBackup);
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
  writeFileSync(herdrBackup, "{}");
  rmSync(live("lane-templates"));
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(["agent-identities", "model-settings", "herdr-config", "lane-templates"].map((name) => readFileSync(live(name), "utf8")),
    ['{"version":1,"records":{}}', "old my-models.env", settings(true), "old lane-templates.json"]);
  assert.deepEqual(["terminals", "sender-identity"].map((name) => query(live(name), "SELECT words FROM kept")), [[{ words: "old" }], [{ words: "old" }]]);
  assert.deepEqual([existsSync(`${live("terminals")}-wal`), existsSync(herdrBackup)], [false, false]);
  assert.deepEqual(lines.filter((line) => !/^(?:Put back|Removed)/u.test(line)).sort(), [
    ...["agent-identities", "herdr-config", "model-settings", "sender-identity", "terminals"].map((name) => `${name} went back. The update changed its form.`),
    "lane-templates was missing. The saved one is used.", "Sent images were not checked. They have no checksum.", NOT_STARTED].sort());
  assert.deepEqual(leftovers(root), []);
}));

cases.push(suite.test("a restore removes or names what came after the save, and names what it cannot repair", async (context) => {
  const { live, agents, lines, folder, host: saved } = host(context);
  const absent = ["glossary", "operator-asks", "webhooks", "credentials"];
  for (const name of absent) for (const side of ["", "-wal", "-shm"]) rmSync(live(name) + side, { force: true });
  const record = JSON.parse(readFileSync(live("install-record"), "utf8")) as object;
  writeFileSync(live("install-record"), JSON.stringify({ ...record, releaseLink: { intended: join("releases", "cairn-half") } }));
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  for (const name of absent) writeFileSync(live(name), "");
  agents.pop();
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(absent.map((name) => existsSync(live(name))), [false, true, true, true]);
  assert.deepEqual(lines.filter((line) => !line.startsWith("Put back:")), [
    "Removed what the update added: glossary.", "Came after the save, not removed: operator-asks, webhooks, credentials.", "Sent images were not checked. They have no checksum.",
    "Cairn's MCP server is gone from codex. Run cairn setup to add it.", "An install of cairn-half had not finished before the save.", NOT_STARTED]);
}));

cases.push(suite.test("a corpus that was set up after the save blocks the restore, a corpus folder that an install wrote does not", async (context) => {
  const { live, tasks, lines, folder, host: saved } = host(context);
  const config = (corpus: object) => JSON.stringify({ corpus });
  writeFileSync(live("config"), config({}));
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  tasks.set("cairn.sidecar", "<Task>new</Task>");
  const setUp = config({ authoringRoot: "a", canonicalNodeId: "host-a" });
  writeFileSync(live("config"), setUp);
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 2);
  assert.deepEqual([lines, readFileSync(live("config"), "utf8"), tasks.get("cairn.sidecar")], [["Restore blocked by changes in config.", STAYS, over(folder)], setUp, "<Task>new</Task>"]);
  writeFileSync(live("config"), config({ authoringRoot: "a" }));
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.equal(readFileSync(live("config"), "utf8"), config({}));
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
    assert.equal(await restoreHostState({ ...saved, machine }, folder), 4);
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

cases.push(suite.test("a restore that finds a held file, or a set with a part missing, changes nothing", async (context) => {
  const { live, tasks, off, lines, folder, host: saved } = host(context);
  assert.equal(await saveHostState(saved, folder), 0);
  writeFileSync(live("config"), "new config");
  tasks.set("cairn.sidecar", "<Task>new</Task>");
  const renamer = { renameTemporaryDocument: (from: string, to: string) => to === live("config") ? Promise.reject(new Error("EBUSY")) : nodeRevocationStateFilesystem.renameTemporaryDocument(from, to) };
  await assert.rejects(restoreHostState({ ...saved, renamer }, folder), /^Error: config is held by another program\.$/u);
  const setFile = join(folder, "set.json"), whole = JSON.parse(readFileSync(setFile, "utf8")) as Record<string, unknown>;
  for (const part of ["paths", "machine", "files", "tasks", "variables", "release", "absent", "registered", "unlisted"]) {
    writeFileSync(setFile, JSON.stringify({ ...whole, [part]: undefined }));
    assert.equal(await restoreHostState(saved, folder), 4, part);
    assert.equal(lines.at(-1), "The folder holds no complete saved set.", part);
  }
  assert.deepEqual([readFileSync(live("config"), "utf8"), tasks.get("cairn.sidecar"), [...off], existsSync(join(folder, "restore-plan.json"))], ["new config", "<Task>new</Task>", [], false]);
  // An earlier run that stopped at its first change may have switched the tasks off.
  writeFileSync(setFile, JSON.stringify(whole));
  assert.equal(await restoreHostState({ ...saved, system: { ...saved.system, putTasks: () => Promise.reject(new Error("stopped")) } }, folder), 1);
  const afterwards = ["An earlier run of this restore stopped. Nothing more was changed, and Cairn's tasks may be off.", `Run it again: cairn host-state restore "${folder}"`];
  lines.length = 0;
  assert.equal(await restoreHostState({ ...saved, renamer }, folder), 1);
  assert.deepEqual(lines, ["config is held by another program.", ...afterwards]);
  writeFileSync(setFile, JSON.stringify({ ...whole, version: 2 }));
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 4);
  assert.deepEqual(lines, ["The folder holds no complete saved set.", afterwards[0], `Keep "${folder}" as it is and get help.`]);
  writeFileSync(setFile, JSON.stringify(whole));
  rmSync(live("credentials"));
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 2);
  assert.deepEqual(lines, ["Restore blocked by changes in credentials: file.", `${live("credentials")} was deleted since. The saved one would come back.`, afterwards[0], over(folder)]);
  assert.equal(await restoreHostState(saved, folder, true), 0, lines.join("\n"));
  assert.deepEqual([readFileSync(live("config"), "utf8"), [...off], existsSync(live("credentials"))], ["old config.json", [], true]);
}));

/** A host with only the stores a case needs: opening each of them takes its time. */
function smallHost(context: TestContext, stores: readonly string[]) {
  const each = host(context);
  for (const { name, kind } of HOST_STATE) if (kind === "sqlite" && !stores.includes(name)) for (const side of ["", "-wal", "-shm"]) rmSync(each.live(name) + side, { force: true });
  return each;
}

/** A restore whose changes can stop: `when` counts them, and nothing works after the stop. */
function stopping({ host: saved, off, live }: ReturnType<typeof host>, when: number, after: boolean) {
  let count = 0, stopped = false;
  const done: string[] = [];
  const change = async (work: () => Promise<unknown>): Promise<void> => {
    count += 1;
    if (!stopped && (count < when || count === when && after)) await work();
    stopped ||= count >= when;
    if (stopped) throw new Error("stopped");
  };
  const { system } = saved;
  const whileOff = (work: () => Promise<unknown>) => change(() => { assert.deepEqual([...off], ["cairn.sidecar"], "Cairn cannot start by itself"); return work(); });
  const commands = dirname(live("command"));
  return { done: () => count, order: done, host: { ...saved,
    renamer: { renameTemporaryDocument: (from: string, to: string) => {
      const move = () => { done.push(to); return nodeRevocationStateFilesystem.renameTemporaryDocument(from, to); };
      return from === to ? Promise.resolve() : dirname(to) === commands ? change(() => { assert.deepEqual([...off], [], "the tasks are on before a command goes back"); return move(); }) : whileOff(move);
    } },
    system: { ...system, putTasks: (...each: Parameters<HostSystem["putTasks"]>) => change(() => { done.push("tasks"); return system.putTasks(...each); }),
      switchRelease: (release: string) => whileOff(() => { done.push("release"); return system.switchRelease(release); }),
      variable: async (...each: Parameters<HostSystem["variable"]>) => { if (each[1].action !== "read") await whileOff(() => { done.push("variable"); return system.variable(...each); }); return system.variable(each[0], { action: "read" }); } } } };
}

/** The record of an install that also added `added`. */
const withService = (added: string): string => JSON.stringify({ services: Object.fromEntries(["cairn.herdr", "cairn.sidecar", added].map((taskName) => [taskName, { target: { kind: "windows-task", taskName }, recorded: [] }])) });

/** A host, an `update` that changes one of everything that goes back, and the `state` to compare. */
function updatable(context: TestContext) {
  const each = smallHost(context, ["tracked-work", "terminals", "review-places"]), { root, live, tasks, off, variables, link, lines, folder } = each;
  const added = join(dirname(live("service-launchers")), "added.ps1");
  const commands = ["cairn.cmd", "cairn", "cairn.mjs"].map((name) => join(dirname(live("command")), name));
  const update = (): void => {
    for (const name of ["config", "publisher-config"]) writeFileSync(live(name), `new ${name}`);
    for (const path of commands) writeFileSync(path, "new command");
    for (const name of ["terminals", "review-places"]) reshape(live(name));
    rmSync(live("lane-templates"));
    writeFileSync(added, "");
    writeFileSync(live("install-record"), withService("cairn.extra"));
    tasks.set("cairn.sidecar", "<Task>new</Task>").set("cairn.herdr", "<Task>new</Task>").set("cairn.extra", "<Task>extra</Task>");
    variables.set("HERDR_SOCKET_PATH", "new");
    link.release = "cairn-new";
    lines.length = 0;
  };
  const state = () => [...[...["config", "publisher-config", "lane-templates"].map((name) => live(name)), ...commands].map((path) => readFileSync(path, "utf8")),
    ...["terminals", "review-places"].map((name) => query(live(name), "SELECT * FROM kept")), existsSync(added), Object.fromEntries(tasks), [...off], Object.fromEntries(variables), link.release,
    leftovers(root), readdirSync(folder).filter((name) => name.includes("plan"))];
  return { each, update, state, commands };
}

cases.push(suite.test("a restore stopped before or after any of its changes ends the same and says the same when it runs again", async (context) => {
  const { each, update, state, commands } = updatable(context), { lines, folder, host: saved } = each;
  assert.equal(await saveHostState(saved, folder), 0);
  const before = [...state()];
  update();
  const whole = stopping(each, Infinity, false);
  assert.equal(await restoreHostState(whole.host, folder), 0, lines.join("\n"));
  const said = [...lines];
  assert.deepEqual(state(), before);
  assert.deepEqual(said.slice(-2), [HERDR_WENT_BACK, NOT_STARTED]);
  const last = whole.done(), tasksOn = whole.order.lastIndexOf("tasks") + 1;
  assert.deepEqual([whole.order.length, whole.order.slice(tasksOn - 2)], [last, ["release", "tasks", ...commands]], "the commands go back last, cairn.mjs last of all");
  assert.ok(last > 10, `only ${String(last)} changes`);
  const changes = Array.from({ length: last }, (_, index) => index + 1);
  // The plan is saved again after the first change and around the tasks; elsewhere "after" is "before the next".
  for (const [when, after] of [...changes.map((when) => [when, false] as const), ...[1, tasksOn - 1, tasksOn, last].map((when) => [when, true] as const)]) {
    update();
    assert.equal(await restoreHostState(stopping(each, when, after).host, folder), 1);
    const tasks = when === 1 || when === tasksOn ? "may be off" : when < tasksOn ? "are off" : "are registered again";
    assert.deepEqual(lines, ["The restore stopped halfway: stopped", `Cairn's tasks ${tasks}.`, `Run it again: cairn host-state restore "${folder}"`], String(when));
    assert.equal(readFileSync(commands.at(-1)!, "utf8") === "new command", !(when === last && after), "only the new command knows this restore");
    assert.ok(commands.every((path) => existsSync(path)), "the command always starts");
    lines.length = 0;
    assert.equal(await restoreHostState(saved, folder), 0, `${String(when)} ${String(after)}: ${lines.join("\n")}`);
    assert.deepEqual([lines, state()], [said, before], `stopped ${after ? "after" : "before"} change ${String(when)}`);
  }
}));

cases.push(suite.test("the way that a stopped restore names over changed files ends the same after every step, and keeps those files", async (context) => {
  const { each, update, state, commands } = updatable(context), { live, tasks, link, lines, folder, host: saved } = each;
  assert.equal(await saveHostState(saved, folder), 0);
  const before = [...state()], changed = [live("config-before-upgrade"), live("config"), live("terminals"), commands.at(-1)!], credential = live("credentials");
  update();
  const whole = stopping(each, Infinity, false);
  assert.equal(await restoreHostState(whole.host, folder), 0);
  for (let when = 2; when <= whole.order.lastIndexOf("tasks") + 1; when += 1) {
    update();
    assert.equal(await restoreHostState(stopping(each, when, false).host, folder), 1);
    const afterFiles = when > whole.order.lastIndexOf("tasks");
    // Somebody installs a third release, which stops halfway, and takes a credential away.
    if (!afterFiles) {
      for (const path of changed) writeFileSync(path, "somebody's");
      rmSync(credential);
      link.release = "cairn-third";
      writeFileSync(live("install-record"), withService("cairn.third"));
      tasks.set("cairn.third", "<Task>third</Task>");
      lines.length = 0;
      assert.equal(await restoreHostState(saved, folder), 3, String(when));
      assert.equal(lines.at(-1), over(folder));
      // The way itself can stop too, also at its first change.
      assert.equal(await restoreHostState(stopping(each, when % 2 === 0 ? 1 : 4, false).host, folder, true), 1);
      lines.length = 0;
    }
    assert.equal(await restoreHostState(saved, folder), 0, `${String(when)}: ${lines.join("\n")}`);
    if (!afterFiles) {
      for (const path of changed) {
        assert.ok(lines.includes(`${path} was changed since. It is kept as ${path}.changed-1`), `${String(when)} ${path}`);
        assert.equal(readFileSync(`${path}.changed-1`, "utf8"), "somebody's");
        rmSync(`${path}.changed-1`);
      }
      rmSync(`${live("install-record")}.changed-1`);
      assert.ok(lines.includes(`${credential} was deleted since. The saved one is back.`));
      assert.ok(existsSync(credential));
    }
    assert.deepEqual(state(), before, `stopped before change ${String(when)}`);
  }
}));

/** Stops at the first change after `path` is in its place. */
const stoppingAfter = (saved: ReturnType<typeof host>["host"], path: string) => {
  let there = false;
  return { ...saved, renamer: { renameTemporaryDocument: async (from: string, to: string) => {
    if (there && from !== to) throw new Error("stopped");
    await nodeRevocationStateFilesystem.renameTemporaryDocument(from, to);
    there ||= from !== to && to === path;
  } } };
};

cases.push(suite.test("a restore that goes on over changes watches every file that it moves, and keeps each change under a name of its own", async (context) => {
  const each = smallHost(context, []), { live, lines, folder, host: saved } = each, templates = live("lane-templates"), config = live("config");
  assert.equal(await saveHostState(saved, folder), 0);
  rmSync(templates);
  for (const name of ["config", "install-record"]) writeFileSync(live(name), "{}");
  assert.equal(await restoreHostState(stoppingAfter(saved, templates), folder), 1);
  writeFileSync(config, "first");
  lines.length = 0;
  assert.equal(await restoreHostState(stopping(each, 1, false).host, folder, true), 1);
  assert.equal(lines.at(-1), `Run it again: cairn host-state restore "${folder}" --replace-changed`);
  writeFileSync(templates, "my words");
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 3, lines.join("\n"));
  assert.equal(lines[0], `Changed since this restore stopped: ${templates}`);
  assert.equal(await restoreHostState(stoppingAfter(saved, config), folder, true), 1);
  writeFileSync(config, "second");
  assert.equal(await restoreHostState(saved, folder, true), 0, lines.join("\n"));
  assert.deepEqual([templates, `${templates}.changed-1`, config, `${config}.changed-1`, `${config}.changed-2`].map((path) => readFileSync(path, "utf8")),
    ["old lane-templates.json", "my words", "old config.json", "first", "second"]);
}));

cases.push(suite.test("a restore that goes on over changes names what it puts back that the first run did not", async (context) => {
  const each = smallHost(context, []), { live, tasks, variables, lines, folder, host: saved } = each;
  assert.equal(await saveHostState(saved, folder), 0);
  writeFileSync(live("config"), "new config");
  assert.equal(await restoreHostState(stopping(each, 2, false).host, folder), 1);
  rmSync(live("github-access"));
  writeFileSync(live("fleet-mode"), "written since");
  tasks.set("cairn.herdr", "<Task>since</Task>");
  variables.set("HERDR_SOCKET_PATH", "since");
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder, true), 0, lines.join("\n"));
  for (const line of [`${live("github-access")} was deleted since. The saved one is back.`, "Put back: fleet-mode.", "Tasks and settings put back: cairn.herdr, HERDR_SOCKET_PATH.", HERDR_WENT_BACK]) assert.ok(lines.includes(line), `${line}\n\n${lines.join("\n")}`);
}));

cases.push(suite.test("a restore whose files are back puts a lost release link back before the tasks", async (context) => {
  const each = smallHost(context, []), { live, off, link, folder, host: saved } = each;
  assert.equal(await saveHostState(saved, folder), 0);
  writeFileSync(live("config"), "new config");
  assert.equal(await restoreHostState(stopping(each, 4, false).host, folder), 1);
  link.release = undefined;
  assert.equal(await restoreHostState(saved, folder), 0);
  assert.deepEqual([link.release, [...off]], ["cairn-old", []]);
}));

cases.push(suite.test("a restore ends by saying which tasks are off and how Cairn starts, unless it runs", async (context) => {
  const each = smallHost(context, []), { live, tasks, running, lines, folder, host: saved } = each;
  tasks.set("cairn.sidecar", "<Task><Settings>\n<Enabled>false</Enabled></Settings></Task>");
  assert.equal(await saveHostState(saved, folder), 0);
  writeFileSync(live("config"), "new config");
  assert.equal(await restoreHostState(saved, folder), 0);
  assert.deepEqual(lines.slice(-2), ["Switched off at the save, and still off: cairn.sidecar.",
    NOT_STARTED]);
  writeFileSync(live("config"), "new config");
  assert.equal(await restoreHostState(stopping(each, 4, false).host, folder), 1);
  running.add("cairn.sidecar");
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 0);
  assert.ok(!lines.some((line) => /Switched off|not started/u.test(line)), lines.join("\n"));
}));

cases.push(suite.test("a restore names the agents that started after the save, and what it could not read, also when it runs again", async (context) => {
  const each = smallHost(context, ["lane-attempts", "terminals"]), { root, live, lines, folder } = each;
  const claude = join(root, ".claude.json"), saved = { ...each.host, system: { ...each.host.system, registeredAgents: () => registeredAgents({ CLAUDE_CONFIG_DIR: root, CODEX_HOME: root, USERPROFILE: root }) } };
  const gemini = join(root, ".gemini", "config", "mcp_config.json");
  mkdirSync(dirname(gemini), { recursive: true });
  writeFileSync(gemini, JSON.stringify({ mcpServers: { "cairn-corpus": {} } }));
  writeFileSync(claude, JSON.stringify({ mcpServers: { "cairn-corpus": {} } }));
  writeFileSync(join(root, "config.toml"), "[mcp_servers.cairn-corpus]");
  const launched = (name: string, phase: string): string => `INSERT INTO launches (id, node_id, generation, name, kind, launch, management, held, phase) VALUES ('${name}', 'host-a', 1, '${name}', 'claude', '{}', 0, 0, '${phase}');`;
  run(live("lane-attempts"), launched("old-agent", "live"));
  assert.equal(await saveHostState(saved, folder), 0);
  run(live("lane-attempts"), launched("new-agent", "live") + launched("ended-agent", "ended") + launched("cairn-lane-canary", "live"));
  writeFileSync(live("terminals"), "damaged");
  writeFileSync(live("install-record"), "damaged");
  writeFileSync(claude, "damaged");
  rmSync(gemini);
  lines.length = 0;
  assert.equal(await restoreHostState(stopping({ ...each, host: saved }, 5, false).host, folder), 1);
  assert.equal(lines.length, 3, lines.join("\n"));
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 0);
  assert.ok(["Started after the save: new-agent. Their model and effort are no longer known.", "claude's MCP servers cannot be read (SyntaxError).", "The update's install record cannot be read (Error). Tasks it added stay."]
    .every((line) => lines.includes(line)) && lines.some((line) => /^terminals: .+not a database/u.test(line)), lines.join("\n"));
  assert.deepEqual(lines.filter((line) => line.includes("is gone from")), ["Cairn's MCP server is gone from gemini. Run cairn setup to add it."]);
  writeFileSync(gemini, JSON.stringify({ mcpServers: { "cairn-corpus": { disabled: true } } }));
  assert.ok(!(await saved.system.registeredAgents()).found.includes("gemini"));
}));

cases.push(suite.test("a restore names every program that still runs and changes nothing, and goes on once they are stopped", async (context) => {
  const each = smallHost(context, []), { live, tasks, off, running, lines, folder, host: saved } = each;
  assert.equal(await saveHostState(saved, folder), 0);
  writeFileSync(live("install-record"), withService("cairn.connector"));
  tasks.set("cairn.connector", "<Task>added</Task>");
  const refused = async (): Promise<void> => {
    for (const name of ["cairn.sidecar", "cairn.connector", "cairn.herdr"]) running.add(name);
    const before = [readFileSync(live("install-record"), "utf8"), Object.fromEntries(tasks), [...off], readdirSync(folder)];
    assert.equal(await restoreHostState(saved, folder), 1);
    assert.ok(lines.includes("Still running: cairn.sidecar, cairn.connector. Stop them first. Nothing was changed."));
    assert.deepEqual([readFileSync(live("install-record"), "utf8"), Object.fromEntries(tasks), [...off], readdirSync(folder)], before);
    // As the update program leaves it: every task stopped but Herdr's, and still registered.
    running.delete("cairn.sidecar");
    running.delete("cairn.connector");
  };
  await refused();
  assert.equal(await restoreHostState(stopping(each, 2, false).host, folder), 1);
  lines.length = 0;
  await refused();
  assert.deepEqual(lines.slice(1), ["An earlier run of this restore stopped. Nothing more was changed, and Cairn's tasks may be off.", `Run it again: cairn host-state restore "${folder}"`]);
  // What only Cairn's programs write is put back, and does not count as somebody's.
  writeFileSync(live("fleet-mode"), "written since");
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual([[...off], tasks.has("cairn.connector")], [[], false]);
}));

cases.push(suite.test("a stopped restore does not go on over what somebody did since", async (context) => {
  const cases: readonly (readonly [string, (each: ReturnType<typeof host>) => void])[] = [
    ["an installer ran", ({ live }) => { writeFileSync(live("install-record"), "{}"); }],
    ["Cairn ran while a store was aside", ({ live }) => { run(live("tracked-work"), "CREATE TABLE fresh (one)"); }],
    ["Cairn runs or was killed", ({ live }) => { writeFileSync(`${live("tracked-work")}-wal`, "rows"); }],
    ["another release", ({ link }) => { link.release = "cairn-third"; }],
    ["a credential taken away", ({ live }) => { rmSync(live("credentials")); }],
  ];
  for (const [name, change] of cases) {
    const each = smallHost(context, ["tracked-work"]), { root, live, tasks, link, lines, folder, host: saved } = each;
    assert.equal(await saveHostState(saved, folder), 0);
    writeFileSync(live("config"), "new config");
    link.release = "cairn-new";
    assert.equal(await restoreHostState(stopping(each, 3, false).host, folder), 1);
    change(each);
    const files = () => readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).map((path) => [path, readFileSync(path, "hex")]);
    const before = [files(), Object.fromEntries(tasks), link.release];
    lines.length = 0;
    assert.equal(await restoreHostState(saved, folder), 3, name);
    assert.match(lines.join("\n"), /^Changed since this restore stopped: .+\nAn earlier run of this restore stopped\. Nothing more was changed, and Cairn's tasks may be off\.\nTo put .+ --replace-changed$/u, name);
    assert.deepEqual([files(), Object.fromEntries(tasks), link.release], before, name);
    lines.length = 0;
    assert.equal(await restoreHostState(saved, folder, true), 0, `${name}: ${lines.join("\n")}`);
    assert.deepEqual([[...each.off], link.release, readFileSync(live("config"), "utf8"), existsSync(live("credentials"))], [[], "cairn-old", "old config.json", true], name);
    assert.match(lines.join("\n"), / was changed since\. | was deleted since\. /u, name);
  }
}));

cases.push(suite.test("a finished restore leaves the kept store and its result for a later invocation", async (context) => {
  const { live, lines, folder, host: saved } = smallHost(context, ["terminals"]), store = live("terminals");
  assert.equal(await saveHostState({ ...saved, forUpdate: true }, folder), 0);
  const command = live("command"), oldCommand = readFileSync(command, "utf8");
  writeFileSync(command, "new command");
  reshape(store);
  const putTasks: HostSystem["putTasks"] = (put, gone, off) => {
    if (off.length > 0) writeFileSync(store + "-wal", "side file");
    if (Object.keys(put).length > 0) assert.equal(readFileSync(command, "utf8"), oldCommand);
    return saved.system.putTasks(put, gone, off);
  };
  assert.equal(await restoreHostState({ ...saved, system: { ...saved.system, putTasks } }, folder), 0, lines.join("\n"));
  const kept = store + ".changed-1";
  const done = JSON.parse(readFileSync(join(folder, "restore-done.json"), "utf8")) as { completedLines: string[] };
  assert.ok(done.completedLines.some((line) => line.includes(kept)));
  assert.equal(readFileSync(kept + "-wal", "utf8"), "side file");
  lines.length = 0;
  writeFileSync(live("config"), "edited after the restore");
  assert.equal(await restoreHostState(saved, folder), 0);
  assert.deepEqual(lines, ["This restore is already done.", ...done.completedLines]);
  assert.equal(readFileSync(live("config"), "utf8"), "edited after the restore");
  writeFileSync(join(folder, "restore-done.json"), "{}");
  assert.equal(await restoreHostState(saved, folder), 4);
  assert.equal(readFileSync(live("config"), "utf8"), "edited after the restore");
}));

cases.push(suite.test("an update restore keeps changed SQLite stores beside the restored files", async (context) => {
  const { live, lines, folder, host } = smallHost(context, ["terminals", "operator-asks"]);
  assert.equal(await saveHostState({ ...host, forUpdate: true }, folder), 0);
  reshape(live("terminals"));
  assert.equal(await restoreHostState(host, folder), 0, lines.join("\n"));
  assert.equal(existsSync(live("terminals") + ".changed-1"), true);
  assert.equal(existsSync(live("operator-asks") + ".changed-1"), false);
}));

cases.push(suite.test("replace changed still refuses an unreadable store when the earlier restore only wrote its plan", async (context) => {
  const each = smallHost(context, ["operator-asks"]), { live, lines, folder, host } = each;
  assert.equal(await saveHostState(host, folder), 0);
  assert.equal(await restoreHostState(stopping(each, 1, false).host, folder), 1);
  const plan = JSON.parse(readFileSync(join(folder, "restore-plan.json"), "utf8")) as { step?: string };
  assert.equal(plan.step, undefined);
  const asks = live("operator-asks");
  run(asks, "PRAGMA user_version = 99");
  lines.length = 0;
  assert.equal(await restoreHostState(host, folder, true), 4);
  assert.ok(lines.some((line) => line.includes("Cannot compare the operator-asks store")), lines.join("\n"));
  assert.equal(existsSync(asks + ".changed-1"), false);
}));

cases.push(suite.test("restore retries one task-list read before making any changes", async (context) => {
  const { folder, host: saved } = smallHost(context, []);
  assert.equal(await saveHostState(saved, folder), 0);
  let reads = 0;
  const readTasks: HostSystem["readTasks"] = (names) => {
    reads += 1;
    return reads === 1 ? Promise.reject(new Error("task disappeared")) : saved.system.readTasks(names);
  };
  assert.equal(await restoreHostState({ ...saved, system: { ...saved.system, readTasks } }, folder), 0);
  assert.equal(reads, 2);
}));

cases.push(suite.test("a restore whose files are back only switches the tasks on, also while Cairn runs again", async (context) => {
  const each = smallHost(context, ["tracked-work"]), { live, tasks, off, link, lines, folder, host: saved } = each;
  assert.equal(await saveHostState(saved, folder), 0);
  writeFileSync(live("config"), "new config");
  const counted = stopping(each, Infinity, false);
  assert.equal(await restoreHostState(counted.host, folder), 0);
  writeFileSync(live("config"), "new config");
  assert.equal(await restoreHostState(stopping(each, counted.done(), false).host, folder), 1);
  link.release = "cairn-third";
  assert.equal(await restoreHostState(saved, folder), 3);
  assert.deepEqual(lines.slice(-3), ["cairn-third was installed after this restore, and it counts.", "An earlier run of this restore stopped. Nothing more was changed, and Cairn's tasks may be off.",
    `If Cairn is off, run that install again. Then delete "${join(folder, "restore-plan.json")}"`]);
  assert.deepEqual([...off], ["cairn.sidecar"]);
  link.release = "cairn-old";
  const running = new DatabaseSync(live("tracked-work"));
  try {
    running.exec("BEGIN IMMEDIATE; UPDATE refresh_counter SET next = 7; COMMIT");
    writeFileSync(live("config"), "a person's config");
    assert.equal(await restoreHostState(saved, folder), 0);
  } finally { running.close(); }
  assert.deepEqual([readFileSync(live("config"), "utf8"), query(live("tracked-work"), "SELECT next FROM refresh_counter"), tasks.get("cairn.sidecar"), [...off]], ["a person's config", [{ next: 7 }], "<Task>old</Task>", []]);
}));

cases.push(suite.test("Herdr's task is not touched, and its restart is asked for only when its launcher or its definition went back", async (context) => {
  const each = smallHost(context, []), { live, tasks, lines, folder, host: saved } = each;
  const launcher = join(dirname(live("service-launchers")), "cairn.herdr.ps1"), touched: string[] = [];
  const system: HostSystem = { ...saved.system, putTasks: (put, gone, disable) => { touched.push(...Object.keys(put), ...gone, ...disable); return saved.system.putTasks(put, gone, disable); } };
  writeFileSync(launcher, "old");
  assert.equal(await saveHostState(saved, folder), 0);
  for (const [text, said] of [["old", false], ["new", true]] as const) {
    tasks.set("cairn.sidecar", "<Task>new</Task>");
    writeFileSync(launcher, text);
    lines.length = 0;
    assert.equal(await restoreHostState({ ...saved, system }, folder), 0);
    assert.equal(lines.includes(HERDR_WENT_BACK), said, text);
  }
  assert.deepEqual([...new Set(touched)], ["cairn.sidecar"]);
}));

cases.push(suite.test("the way back refuses before it touches anything when a person's or an agent's words arrived after the save", async (context) => {
  const cases: readonly (readonly [string, string, (live: (name: string) => string, statePath: string) => void])[] = [
    ["fleet-registry", "Restore blocked by changes in fleet-registry.", (_live, statePath) => { writeFileSync(statePath, registry([], 2)); }],
    ["fleet-registry in another form", "Restore blocked by changes in fleet-registry.", (_live, statePath) => { writeFileSync(statePath, JSON.stringify({ version: 3, machines: [] })); }],
    ["credentials", "Restore blocked by changes in credentials: new-machine.json.", (live) => { writeFileSync(join(dirname(live("credentials")), "new-machine.json"), "{}"); }],
    ["a credential taken away", "Restore blocked by changes in credentials: file.", (live) => { rmSync(live("credentials")); }],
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
    assert.deepEqual([lines[0], ...lines.slice(-2)], [refusal, STAYS, over(folder)]);
    assert.deepEqual([readFileSync(live("config"), "utf8"), tasks.get("cairn.sidecar"), link.release], ["new config", "<Task>new</Task>", "cairn-new"], name);
  }
}));

cases.push(suite.test("a first restore can go on over everything entered after the save: it names each thing before, and keeps each changed file beside the saved one", async (context) => {
  const { root, paths, live, link, lines, folder, host: saved } = host(context);
  const config = (corpus: object) => JSON.stringify({ corpus }), credential = (name: string) => join(dirname(live("credentials")), name);
  writeFileSync(live("config"), config({}));
  writeFileSync(live("lane-templates"), '{"version":1}');
  for (const name of ["changed.json", "gone.json"]) writeFileSync(credential(name), "old");
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  const asks = live("operator-asks"), writer = new DatabaseSync(asks);
  writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO asks VALUES ('new', 1, '{}'); INSERT INTO rail_groups VALUES (1, '[]')");
  const onlyInWal = ["", "-wal"].map((side) => [asks + side, readFileSync(asks + side)] as const);
  writer.close();
  for (const [path, bytes] of onlyInWal) writeFileSync(path, bytes);
  run(live("tracked-work"), "CREATE TABLE fresh (one); CREATE TABLE later (one)");
  // As after the host's own look at a start that it had lost.
  run(live("lane-attempts"), `INSERT INTO lane_attempts VALUES ('new', '${lane("new", "ended")}')`);
  const plain: readonly (readonly [string, string, string])[] = [
    [live("director-inbox"), "damaged ".repeat(100), ""], [paths.fleetStatePath, registry(["host-a", "host-b"], 2), registry(["host-a"])],
    [live("config"), config({ canonicalNodeId: "host-a" }), config({})], [live("lane-templates"), '{"version":2,"words":"mine"}', '{"version":1}'], [credential("changed.json"), "new", "old"],
  ];
  for (const [path, words] of [...plain, [credential("added.json"), "new"] as const]) writeFileSync(path, words);
  rmSync(credential("gone.json"));
  link.release = "cairn-new";
  const kept = [asks, live("tracked-work"), live("lane-attempts"), ...plain.map(([path]) => path)], identity = (path: string) => statSync(path, { bigint: true }).ino, before = kept.map(identity);
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 2);
  assert.deepEqual(lines, [
    "Restore blocked by changes in fleet-registry.", "If the saved machine list comes back, a machine that was removed since can connect again.", "Restore blocked by changes in config.",
    "Restore blocked by changes in credentials: added.json, changed.json, gone.json.", "Restore blocked by changes in tracked-work.fresh.", "Restore blocked by changes in tracked-work.later.",
    "Restore blocked by changes in operator-asks.asks.", "Restore blocked by changes in operator-asks.rail_groups.",
    "Restore blocked: the director-inbox store is damaged (file is not a database)", "Restore blocked by changes in lane-attempts.lane_attempts.",
    `${credential("gone.json")} was deleted since. The saved one would come back.`, STAYS, over(folder)]);
  assert.deepEqual([link.release, ...plain.map(([path]) => readFileSync(path, "utf8")), existsSync(join(folder, "restore-plan.json"))], ["cairn-new", ...plain.map(([, words]) => words), false]);
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder, true), 0, lines.join("\n"));
  assert.deepEqual(kept.map((path) => identity(`${path}.changed-1`)), before, "the same files, so with the same rights");
  for (const line of [...kept.map((path) => `${path} was changed since. It is kept as ${path}.changed-1`), `${credential("gone.json")} was deleted since. The saved one is back.`, `${credential("added.json")} came after the save. It stays.`]) assert.ok(lines.includes(line), `${line}\n\n${lines.join("\n")}`);
  for (const [path, words, old] of plain) assert.deepEqual([readFileSync(`${path}.changed-1`, "utf8"), ...old === "" ? [] : [readFileSync(path, "utf8")]], [words, ...old === "" ? [] : [old]]);
  assert.deepEqual([asks, `${asks}.changed-1`].map((path) => query(path, "SELECT id FROM asks")), [[], [{ id: "new" }]]);
  assert.deepEqual([query(live("lane-attempts"), "SELECT request_id FROM lane_attempts"), query(live("director-inbox"), "SELECT id FROM entries"), readFileSync(credential("gone.json"), "utf8"), readFileSync(credential("added.json"), "utf8"), link.release, leftovers(root)],
    [[], [], "old", "new", "cairn-old", []]);
}));

cases.push(suite.test("a restore from an update hold goes over what the held candidate changed and keeps each file beside", async (context) => {
  const { live, link, lines, folder, host: saved } = host(context);
  const config = (corpus: object) => JSON.stringify({ corpus }), credential = (name: string) => join(dirname(live("credentials")), name);
  writeFileSync(live("config"), config({}));
  writeFileSync(live("lane-templates"), '{"version":1}');
  writeFileSync(credential("changed.json"), "old");
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  writeFileSync(live("config"), config({ canonicalNodeId: "host-a" }));
  writeFileSync(live("lane-templates"), '{"version":2,"words":"mine"}');
  writeFileSync(credential("changed.json"), "new");
  link.release = "cairn-new";
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 2);
  assert.deepEqual([readFileSync(live("config"), "utf8"), link.release], [config({ canonicalNodeId: "host-a" }), "cairn-new"]);
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder, false, true), 0, lines.join("\n"));
  assert.deepEqual([readFileSync(live("config"), "utf8"), readFileSync(live("lane-templates"), "utf8"), readFileSync(credential("changed.json"), "utf8"), link.release],
    [config({}), '{"version":1}', "old", "cairn-old"]);
  for (const path of [live("config"), live("lane-templates"), credential("changed.json")]) {
    assert.ok(lines.includes(`${path} was changed since. It is kept as ${path}.changed-1`), lines.join("\n"));
    assert.ok(existsSync(`${path}.changed-1`));
  }
  assert.deepEqual([live("config"), live("lane-templates"), credential("changed.json")].map((path) => readFileSync(`${path}.changed-1`, "utf8")),
    [config({ canonicalNodeId: "host-a" }), '{"version":2,"words":"mine"}', "new"]);
}));

cases.push(suite.test("a restore from an update hold still refuses unclear, damaged, busy and interrupted state", async (context) => {
  { // Unclear: an empty store cannot be compared, so the hold flag does not go over it.
    const { live, link, lines, folder, host: saved } = smallHost(context, ["operator-asks"]), asks = live("operator-asks");
    assert.equal(await saveHostState(saved, folder), 0);
    writeFileSync(asks, "");
    link.release = "cairn-new";
    lines.length = 0;
    assert.equal(await restoreHostState(saved, folder, false, true), 4);
    assert.match(lines[0] ?? "", /store is empty/u);
    assert.deepEqual([link.release, existsSync(`${asks}.changed-1`), existsSync(join(folder, "restore-plan.json"))], ["cairn-new", false, false]);
  }
  { // Integrity: a damaged saved file refuses before anything moves.
    const { live, link, lines, folder, host: saved } = host(context);
    const config = (corpus: object) => JSON.stringify({ corpus });
    writeFileSync(live("config"), config({}));
    assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
    writeFileSync(live("config"), config({ canonicalNodeId: "host-a" }));
    const set = JSON.parse(readFileSync(join(folder, "set.json"), "utf8")) as { files: readonly { saved: string }[] };
    writeFileSync(join(folder, set.files[0]!.saved), "damaged");
    link.release = "cairn-new";
    lines.length = 0;
    assert.equal(await restoreHostState(saved, folder, false, true), 4);
    assert.match(lines.join("\n"), /missing or damaged/u);
    assert.deepEqual([readFileSync(live("config"), "utf8"), link.release], [config({ canonicalNodeId: "host-a" }), "cairn-new"]);
  }
  { // Busy: a running program stops the restore before its first change.
    const { live, link, running, lines, folder, host: saved } = host(context);
    const config = (corpus: object) => JSON.stringify({ corpus });
    writeFileSync(live("config"), config({}));
    assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
    writeFileSync(live("config"), config({ canonicalNodeId: "host-a" }));
    link.release = "cairn-new";
    running.add("cairn.sidecar");
    lines.length = 0;
    assert.equal(await restoreHostState(saved, folder, false, true), 1);
    assert.ok(lines.includes("Still running: cairn.sidecar. Stop it first. Nothing was changed."), lines.join("\n"));
    assert.deepEqual([readFileSync(live("config"), "utf8"), link.release, existsSync(join(folder, "restore-plan.json"))], [config({ canonicalNodeId: "host-a" }), "cairn-new", false]);
  }
  { // Interrupted: what changed since a stopped restore still refuses with exit 3.
    const each = smallHost(context, ["tracked-work"]), { live, link, folder, host: saved } = each;
    assert.equal(await saveHostState(saved, folder), 0);
    writeFileSync(live("config"), "new config");
    link.release = "cairn-new";
    assert.equal(await restoreHostState(stopping(each, 3, false).host, folder), 1);
    writeFileSync(live("install-record"), "{}");
    assert.equal(await restoreHostState(saved, folder, false, true), 3);
    assert.deepEqual([readFileSync(live("install-record"), "utf8"), link.release], ["{}", "cairn-new"]);
  }
}));

cases.push(suite.test("a restore from an update hold still refuses when an earlier restore stopped before its begun step", async (context) => {
  const each = smallHost(context, ["tracked-work"]), { live, link, lines, folder, host: saved } = each;
  assert.equal(await saveHostState(saved, folder), 0);
  assert.equal(await restoreHostState(stopping(each, 1, false).host, folder), 1);
  assert.ok(existsSync(join(folder, "restore-plan.json")), lines.join("\n"));
  writeFileSync(live("install-record"), "{}");
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder, false, true), 3);
  assert.match(lines.join("\n"), /Changed since this restore stopped/u);
  assert.deepEqual([readFileSync(live("install-record"), "utf8"), link.release], ["{}", "cairn-old"]);
}));

cases.push(suite.test("a restore from an update hold still refuses a fleet registry changed since the save", async (context) => {
  const { paths, live, link, lines, folder, host: saved } = host(context);
  const config = (corpus: object) => JSON.stringify({ corpus });
  writeFileSync(live("config"), config({}));
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  writeFileSync(paths.fleetStatePath, registry([], 2));
  writeFileSync(live("config"), config({ canonicalNodeId: "host-a" }));
  link.release = "cairn-new";
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder, false, true), 2);
  assert.match(lines.join("\n"), /Restore blocked by changes in fleet-registry\./u);
  assert.deepEqual([readFileSync(paths.fleetStatePath, "utf8"), readFileSync(live("config"), "utf8"), link.release, existsSync(join(folder, "restore-plan.json"))],
    [registry([], 2), config({ canonicalNodeId: "host-a" }), "cairn-new", false]);
}));

cases.push(suite.test("a restore from an update hold keeps the bytes of a migrated store whose contents match the saved one", async (context) => {
  const { live, lines, folder, host: saved } = host(context);
  const config = (corpus: object) => JSON.stringify({ corpus });
  writeFileSync(live("config"), config({}));
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  const asks = live("operator-asks");
  run(asks, "CREATE TABLE migrated (one); DROP TABLE migrated;");
  const migrated = readFileSync(asks);
  writeFileSync(live("config"), config({ canonicalNodeId: "host-a" }));
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder, false, true), 0, lines.join("\n"));
  assert.ok(lines.includes(`${asks} was changed since. It is kept as ${asks}.changed-1`), lines.join("\n"));
  assert.ok(readFileSync(`${asks}.changed-1`).equals(migrated));
  assert.deepEqual(query(asks, "SELECT id FROM asks"), []);
}));

cases.push(suite.test("host-state leaves scoped markers on disk and disarms a restored pending web key", async context => {
  const { live, folder, host, lines } = smallHost(context, ["local-person-check"]);
  const path = live("local-person-check");
  const relyingParties = ["localhost", "loopback"];
  const empty = { version: 1, everActive: false, keys: [], events: [] };
  const activatesAt = Date.now() + PERSON_CHECK_WAIT_MS;
  const latches = [];
  const web = new Map<string, typeof empty & { pending: object }>();
  for (const rpId of relyingParties) {
    const digest = createHash("sha256").update(rpId).digest();
    latches.push(join(dirname(path), PERSON_CHECK_WEB_LATCH_PREFIX + digest.toString("hex")));
    web.set(digest.toString("base64url"), { ...empty, pending: {
      key: { id: "key", rpId, publicKey: "key", counter: 0 }, activatesAt,
    } });
  }
  const [pendingLatch, activeLatch] = latches as [string, string];
  const lookalike = join(dirname(path), PERSON_CHECK_WEB_LATCH_PREFIX + "notes");
  const directory = join(dirname(path), PERSON_CHECK_WEB_LATCH_PREFIX + "d".repeat(64));
  mkdirSync(directory);
  writeFileSync(lookalike, "user note");
  writeFileSync(path, JSON.stringify({ ...empty, web: Object.fromEntries(web) }));
  writeFileSync(pendingLatch, String(activatesAt));
  writeFileSync(activeLatch, "");
  assert.equal(await saveHostState(host, folder), 0, lines.join("\n"));
  const unlisted = unlistedHostState(host.paths.roots).map((path) => normalize(path));
  assert.ok(unlisted.includes(lookalike));
  assert.ok(unlisted.includes(directory));
  for (const latch of latches) assert.ok(!unlisted.includes(latch));
  assert.ok(!readdirSync(folder, { recursive: true }).some(name => String(name).includes(PERSON_CHECK_WEB_LATCH_PREFIX)));
  rmSync(path);
  assert.equal(await restoreHostState(host, folder), 0, lines.join("\n"));
  assert.equal(existsSync(pendingLatch), false);
  assert.equal(readFileSync(activeLatch, "utf8"), "");
  const after = () => activatesAt + 1;
  const check = (state: { pending?: unknown; everActive: boolean }) => Promise.resolve([state.pending, state.everActive]);
  assert.deepEqual(await openPersonCheckStore(path, after, undefined, relyingParties[0])(check), [undefined, false]);
  await assert.rejects(openPersonCheckStore(path, after, undefined, relyingParties[1])(check), { name: "DamagedPersonCheckFile" });
}));

cases.push(suite.test("host-state restore preserves an expired web key latch from a pending backup", async context => {
  const { live, folder, host, lines } = smallHost(context, ["local-person-check"]);
  const path = live("local-person-check");
  const rpId = "localhost";
  const digest = createHash("sha256").update(rpId).digest();
  const latch = join(dirname(path), PERSON_CHECK_WEB_LATCH_PREFIX + digest.toString("hex"));
  const activatesAt = Date.now();
  const empty = { version: 1, everActive: false, keys: [], events: [] };
  const pending = { key: { id: "key", rpId, publicKey: "key", counter: 0 }, activatesAt };
  writeFileSync(path, JSON.stringify({ ...empty, web: { [digest.toString("base64url")]: { ...empty, pending } } }));
  writeFileSync(latch, String(activatesAt));
  const open = (now: number) => openPersonCheckStore(path, () => now, undefined, rpId);
  assert.deepEqual(await open(activatesAt - 1)(state => Promise.resolve(state.pending)), pending);
  assert.equal(await saveHostState(host, folder), 0, lines.join("\n"));
  rmSync(path);
  assert.equal(await restoreHostState(host, folder), 0, lines.join("\n"));
  assert.equal(readFileSync(latch, "utf8"), String(activatesAt));
  await assert.rejects(open(activatesAt)(() => assert.fail("expired latch allowed a write")), { name: "DamagedPersonCheckFile" });
}));

cases.push(suite.test("restore puts back a missing person check file and keeps a present one", async (context) => {
  const each = smallHost(context, ["local-person-check"]), { live, folder, host: saved, lines, link: release } = each;
  const path = live("local-person-check"), latch = join(dirname(path), PERSON_CHECK_LATCH_FILE_NAME);
  const active = { version: 1, everActive: true, keys: [{ id: "old", publicKey: "test", rpId: "localhost", counter: 0 }], events: [{ kind: "recovery", at: 10 }], recoveryAt: 10 };
  const backup = { ...active, pending: { key: { ...active.keys[0], id: "new" }, activatesAt: 20 } };
  writeFileSync(path, JSON.stringify(backup));
  if (process.platform !== "win32") chmodSync(path, 0o644);
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  writeFileSync(latch, "");
  writeFileSync(path, "damaged");
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(lines.filter(line => line.includes("local-person-check")), []);
  assert.equal(readFileSync(path, "utf8"), "damaged");

  rmSync(path);
  assert.equal(await restoreHostState(stopping(each, 1, false).host, folder), 1);
  writeFileSync(path, "new live state");
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder, true), 0, lines.join("\n"));
  const keptLines = lines.filter(line => line.includes("local-person-check"));
  assert.equal(readFileSync(path, "utf8"), "new live state");
  assert.ok(!existsSync(`${path}.changed-1`));

  rmSync(path);
  const link = fs.linkSync, copy = fs.copyFileSync;
  let copiedIntoLive = false;
  fs.copyFileSync = (from, to, mode) => {
    copiedIntoLive ||= to === path;
    copy(from, to, mode);
  };
  fs.linkSync = (from, to) => {
    if (to === path) throw Object.assign(new Error("hard links unavailable"), { code: "ENOTSUP" });
    link(from, to);
  };
  syncBuiltinESMExports();
  try { assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n")); }
  finally { fs.linkSync = link; fs.copyFileSync = copy; syncBuiltinESMExports(); }
  const mode = process.platform === "win32" ? undefined : statSync(path).mode & 0o777;
  assert.deepEqual({ keptLines, copiedIntoLive, mode }, {
    keptLines: [`Kept existing ${path}.`], copiedIntoLive: false, mode: process.platform === "win32" ? undefined : 0o600,
  });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), active);
  assert.equal(readFileSync(latch, "utf8"), "");

  rmSync(path);
  release.release = "cairn-new";
  const interrupted = { ...saved, system: { ...saved.system, switchRelease: () => Promise.reject(new Error("stopped after restoring files")) } };
  assert.equal(await restoreHostState(interrupted, folder), 1);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), active);
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.equal(release.release, "cairn-old");

  rmSync(path);
  assert.equal(await restoreHostState(stopping(each, 1, false).host, folder), 1);
  const planPath = join(folder, "restore-plan.json");
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as { back: { live: string }[]; extra: { live: string }[] };
  const savedPersonCheck = plan.back.find(file => file.live === path);
  assert.ok(savedPersonCheck);
  plan.back = plan.back.filter(file => file.live !== path);
  plan.extra.push(savedPersonCheck);
  writeFileSync(planPath, JSON.stringify({ ...plan, step: "begun" }));
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.equal(existsSync(path), false);
}));

cases.push(suite.test("a restore over changes leaves the messages between agents as they are, and never calls them missing", async (context) => {
  for (const change of [reshape, (path: string) => { rmSync(path); }]) {
    const { root, paths, live, lines, folder, host: saved } = smallHost(context, ["agent-messages"]), messages = live("agent-messages");
    assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
    change(messages);
    writeFileSync(paths.fleetStatePath, registry([], 2));
    const state = () => existsSync(messages) ? contents(messages) : "missing", left = state();
    for (const [replaceChanged, code] of [[false, 2], [true, 0]] as const) {
      lines.length = 0;
      assert.equal(await restoreHostState(saved, folder, replaceChanged), code, lines.join("\n"));
      assert.deepEqual(lines.filter((line) => line.includes("agent-messages")), []);
      assert.deepEqual(state(), left);
    }
    assert.deepEqual(readdirSync(root, { recursive: true }).filter((name) => String(name).includes(".changed-")), [join("state", "fleet-revocation.json.changed-1")]);
  }
}));

cases.push(suite.test("a refusal names the changed rows beside a table in another form", async (context) => {
  const { live, lines, folder, host: saved } = smallHost(context, ["operator-rulings", "operator-asks"]);
  assert.equal(await saveHostState(saved, folder), 0);
  run(live("operator-asks"), "CREATE TABLE fresh (one); INSERT INTO asks VALUES ('new', 1, '{}')");
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 2);
  assert.deepEqual(lines, ["Restore blocked by changes in operator-asks.fresh.", "Restore blocked by changes in operator-asks.asks.", STAYS, over(folder)]);
}));

cases.push(suite.test("a picture of an answer after the save lies beside with the kept asks, where the next start doesn't delete it", async (context) => {
  for (const linked of [true, false]) {
    const { root, paths, live, lines, folder, host: saved } = smallHost(context, ["operator-asks", "sender-identity"]), asks = live("operator-asks");
    const images = `${paths.fleetStatePath}.sent-images`, [before, since] = [`ask-${randomUUID()}`, `ask-${randomUUID()}`];
    const answer = (id: string, position: number): void => {
      run(asks, `INSERT INTO asks VALUES ('${id}', ${String(position)}, '{}'); INSERT INTO ask_images VALUES ('${id}', '${id}', 0, 'image/png', 1, 'digest')`);
      mkdirSync(join(images, "ask-answers"), { recursive: true });
      writeFileSync(join(images, "ask-answers", id), id);
    };
    answer(before, 1);
    assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
    answer(since, 2);
    // A sent picture belongs to the message store, which goes back when the update changed its form.
    writeFileSync(join(images, "0123456789ab-1"), "sent");
    reshape(live("sender-identity"));
    lines.length = 0;
    const link = fs.linkSync;
    if (!linked) {
      fs.linkSync = (from, to) => { if (String(to).startsWith(root)) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" }); link(from, to); };
      syncBuiltinESMExports();
    }
    try { assert.equal(await restoreHostState(saved, folder, true), 0, lines.join("\n")); }
    finally { fs.linkSync = link; syncBuiltinESMExports(); }
    const [own, sent] = [`${asks}.changed-1`, `${live("sender-identity")}.changed-1`];
    for (const store of [own, sent]) assert.ok(lines.includes(`Pictures from after the save are kept in ${store}.sent-images`), lines.join("\n"));
    reconcileAskImages(asks);
    reconcileAskImages(own);
    assert.deepEqual(readdirSync(join(images, "ask-answers")), [before], "the next start keeps only what the saved asks name");
    assert.deepEqual(readdirSync(join(`${own}.sent-images`, "ask-answers")), [since]);
    assert.deepEqual([readFileSync(join(`${own}.sent-images`, "ask-answers", since), "utf8"), readFileSync(join(`${sent}.sent-images`, "0123456789ab-1"), "utf8"), leftovers(root)], [since, "sent", []]);
  }
}));

cases.push(suite.test("a first restore over changes keeps each file that it replaces or removes, except what only the host or a release writes", async (context) => {
  const { root, paths, live, lines, folder, host: saved } = smallHost(context, ["review-places"]);
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  const added = join(dirname(live("install-admission")), "new-machine.json");
  const kept = [...["config", "config-before-upgrade", "setup-answers", "tunnel-config", "publisher-config", "install-admission"].map((name) => live(name)), added];
  const others = ["service-launchers", "command", "command-record", "fleet-mode"].map((name) => live(name));
  for (const path of [...kept, ...others]) writeFileSync(path, "edited");
  // Only a typed name is new, so the machines are the same and nothing refuses. The list is in place and stays.
  writeFileSync(paths.fleetStatePath, registry(["host-a"], 1, "my name"));
  reshape(live("review-places"));
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder, true), 0, lines.join("\n"));
  for (const path of kept) {
    assert.ok(lines.includes(`${path} was changed since. It is kept as ${path}.changed-1`), `${path}\n\n${lines.join("\n")}`);
    assert.deepEqual([readFileSync(`${path}.changed-1`, "utf8"), existsSync(path)], ["edited", path !== added]);
  }
  const places = live("review-places");
  assert.deepEqual([places, `${places}.changed-1`].map((path) => query(path, "SELECT words FROM kept")), [[{ words: "old" }], [{ words: "new" }]]);
  assert.match(readFileSync(paths.fleetStatePath, "utf8"), /my name/u);
  assert.deepEqual(readdirSync(root, { recursive: true }).map((name) => join(root, String(name))).filter((path) => path.includes(".changed-")).sort(), [...kept, places].map((path) => `${path}.changed-1`).sort());
  assert.deepEqual(leftovers(root), []);
}));

cases.push(suite.test("a damaged store that is written in place is kept as it lies there", async (context) => {
  const { live, lines, folder, host: saved } = smallHost(context, ["review-places"]), places = live("review-places");
  assert.equal(await saveHostState(saved, folder), 0);
  writeFileSync(places, "damaged ".repeat(100));
  // Writing into the damaged file itself is another matter; its copy comes first.
  await restoreHostState(saved, folder, true);
  assert.equal(readFileSync(`${places}.changed-1`, "utf8"), "damaged ".repeat(100), lines.join("\n"));
}));

cases.push(suite.test("a first restore over changes that stops at any step ends the same when it runs again, with every kept file whole", async (context) => {
  const each = smallHost(context, ["operator-asks"]), { root, paths, live, tasks, link, lines, folder, host: saved } = each, asks = live("operator-asks");
  const enter = (): void => {
    run(asks, "INSERT INTO asks VALUES ('new', 1, '{}')");
    writeFileSync(paths.fleetStatePath, registry([], 2));
    for (const name of ["credentials", "config", "command"]) writeFileSync(live(name), "new");
    tasks.set("cairn.sidecar", "<Task>new</Task>");
    link.release = "cairn-new";
  };
  const end = () => [query(asks, "SELECT id FROM asks"), query(`${asks}.changed-1`, "SELECT id FROM asks"), ...[paths.fleetStatePath, live("credentials"), live("config")].flatMap((path) => [readFileSync(path, "utf8"), readFileSync(`${path}.changed-1`, "utf8")]),
    readFileSync(live("command"), "utf8"), tasks.get("cairn.sidecar"), [...each.off], link.release, leftovers(root), readdirSync(root, { recursive: true }).filter((name) => String(name).includes(".changed-")).length];
  assert.equal(await saveHostState(saved, folder), 0);
  enter();
  const whole = stopping(each, Infinity, false);
  assert.equal(await restoreHostState(whole.host, folder, true), 0, lines.join("\n"));
  const expected = end();
  assert.deepEqual(expected.slice(0, 8), [[], [{ id: "new" }], registry(["host-a"]), registry([], 2), "old file", "new", "old config.json", "new"]);
  for (let when = 1; when <= whole.done(); when += 1) {
    for (const path of [asks, paths.fleetStatePath, live("credentials"), live("config")]) rmSync(`${path}.changed-1`);
    enter();
    assert.equal(await restoreHostState(stopping(each, when, false).host, folder, true), 1);
    lines.length = 0;
    assert.equal(await restoreHostState(saved, folder, when % 2 === 0), 0, `${String(when)}: ${lines.join("\n")}`);
    assert.deepEqual(end(), expected, `stopped before change ${String(when)}`);
  }
}));

cases.push(suite.test("a store that is open, empty or cannot be compared stops the restore with the option too", async (context) => {
  const damagePage = (path: string): void => { const bytes = readFileSync(path); writeFileSync(path, bytes.fill(255, 4096, 8192)); };
  const cases: readonly (readonly [string, (path: string) => DatabaseSync | undefined, (path: string) => string | undefined])[] = [
    ["damaged and open", (path) => { damagePage(path); const holder = new DatabaseSync(path); holder.exec("BEGIN IMMEDIATE"); return holder; }, () => undefined],
    ["empty", (path) => { writeFileSync(path, ""); return undefined; }, (path) => `The operator-asks store is empty, and what it held is not known: ${path}`],
    ["of another version", (path) => { run(path, "PRAGMA user_version = 99"); return undefined; }, () => "Cannot compare the operator-asks store: Store versions differ."],
  ];
  for (const [name, change, said] of cases) {
    const { live, link, lines, folder, host: saved } = smallHost(context, ["operator-asks"]), asks = live("operator-asks");
    assert.equal(await saveHostState(saved, folder), 0);
    const holder = change(asks), reason = said(asks);
    link.release = "cairn-new";
    try {
      for (const replaceChanged of [false, true]) {
        lines.length = 0;
        if (reason === undefined) await assert.rejects(restoreHostState(saved, folder, replaceChanged), /operator-asks is still open in another program\. Stop Cairn's tasks first\.$/u, name);
        else {
          assert.equal(await restoreHostState(saved, folder, replaceChanged), 4, name);
          assert.deepEqual(lines, [reason, "Nothing was changed.", `Stop every program that uses it and run this again. If it stays, get help, and delete neither that file nor "${folder}".`]);
        }
      }
    } finally { holder?.close(); }
    assert.deepEqual([link.release, existsSync(`${asks}.changed-1`), existsSync(join(folder, "restore-plan.json"))], ["cairn-new", false, false], name);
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

type Asked = (who: "lane" | "operator", operation: AskOperation) => Promise<void>;
/** Runs the real sidecar on this host's files, with a second machine that lists `agents`, until `done`. */
async function runSidecar({ root, paths }: ReturnType<typeof host>, agents: readonly RawAgentSnapshot[], done: () => boolean, act: (ask: Asked) => Promise<void>, access?: { teamDomain: string; audienceTag: string; operatorEmail: string }): Promise<void> {
  const machines = [["host-a", "a"], ["member", "b"]].map(([nodeId, letter]) => ({ nodeId: nodeId!, secret: letter!.repeat(43), credentialPath: join(root, `${nodeId!}.json`) }));
  for (const { credentialPath, ...credential } of machines) writeFileSync(credentialPath, JSON.stringify(credential), { mode: 0o600 });
  const config = buildHostInstallConfig({ nodeId: "host-a", browserOrigin: "https://127.0.0.1", uplinkHostname: "localhost", tunnelName: "test", reviewResearchHostNodeId: "host-a",
    environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") }, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "test-connector" });
  const fleet = config.sidecar.fleet!;
  const sidecar = await composeSidecar(configSchema.parse({ ...config, sidecar: { ...config.sidecar, webBuildDirectory: undefined, port: 0, authToken: "a".repeat(43), access,
    fleet: { ...fleet, machines: machines.map(({ nodeId, credentialPath }) => ({ nodeId, credentialPath })), statePath: paths.fleetStatePath, uplink: { ...fleet.uplink!, port: 0 } } } }), { stateEnvironment: { XDG_STATE_HOME: join(root, "state") } });
  const machine = new WebSocket(`ws://127.0.0.1:${String(sidecar.connectorUplink!.address().port)}${CONNECTOR_UPLINK_PATH}`, [...machineSubprotocols(machines[1]!.secret)]);
  try {
    const send = (frame: object) => { machine.send(JSON.stringify(frame)); };
    machine.on("message", (data: Buffer) => {
      const frame = JSON.parse(data.toString("utf8")) as { type: string; fence?: number };
      if (frame.type !== "connector.fence") return;
      send({ type: "connector.fence.ack", fence: frame.fence, legId: "leg", daemonGeneration: 1 });
      send({ type: "connector.feed", event: { event: "agent.list", agents } });
    });
    await once(machine, "open");
    send({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "a".repeat(40), daemonProtocolVersion: 20, build: "b".repeat(40), capabilities: [] });
    send({ type: "connector.feed.status", status: "feed-available" });
    await until(done);
    await act?.(async (who, operation) => {
      const url = who === "lane" ? `ws://127.0.0.1:${String(sidecar.connectorUplink!.address().port)}${LANE_UPLINK_PATH}`
        : `ws://localhost:${String(sidecar.address.port)}/ws`;
      let protocols: readonly string[] = machineSubprotocols(machines[1]!.secret);
      let origin = "https://127.0.0.1";
      if (who === "operator") {
        const minted = await fetch(`http://127.0.0.1:${String(sidecar.address.port)}${LOCAL_SIGN_IN_CODE_PATH}`, {
          method: "POST", headers: { authorization: `Bearer ${"a".repeat(43)}` },
        });
        assert.equal(minted.status, 200);
        const code = await minted.json() as { code: string; origin: string };
        origin = code.origin;
        const redeemed = await fetch(origin + LOCAL_SIGN_IN_PATH, {
          method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ code: code.code }),
        });
        assert.equal(redeemed.status, 200);
        const { signIn } = await redeemed.json() as { signIn: string };
        protocols = [SIDECAR_AUTH_SUBPROTOCOL, LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX + signIn];
      }
      const socket = new WebSocket(url, [...protocols], { origin });
      try {
        await once(socket, "open");
        await runClientHello(socket, { requestId: "hello", protocolVersions: { min: PROTOCOL_VERSION_MAX, max: PROTOCOL_VERSION_MAX }, capabilities: [], timeoutMilliseconds: BACKUP_TEST_HANG_CEILING_MILLISECONDS });
        const replied = new Promise<{ type: string }>((resolve) => { socket.on("message", (data: Buffer) => {
          const reply = JSON.parse(data.toString("utf8")) as { type: string; requestId?: string };
          if (reply.requestId === operation.action) resolve(reply);
        }); });
        socket.send(JSON.stringify({ type: "operator.ask.request", requestId: operation.action, operation }));
        const reply = await replied;
        assert.equal(reply.type, "operator.ask.result", JSON.stringify(reply));
      } finally { socket.terminate(); }
    });
  } finally {
    machine.terminate();
    await sidecar.close();
  }
}

cases.push(suite.test("a real start of the sidecar and an opened answer between the save and the way back do not block it", async (context) => {
  const each = host(context), { live, lines, folder, host: saved } = each;
  const asks = live("operator-asks"), at = "2026-12-27T08:00:00.000Z";
  const bound = (id: string, name: string, terminal: string): RawAgentSnapshot => ({ terminal_id: terminal, agent_status: "working", agent: "claude", name, pane_id: `pane-${terminal}`, workspace_id: "workspace",
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: id }, cairn_agent_id: id, cairn_agent_id_status: "bound" });
  const [old, successor, running, stuck] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  // The host's own registry and tables first, as on a host that has run before.
  rmSync(each.paths.fleetStatePath);
  const answer = randomUUID();
  // A member can post an answer only when the host can return a public link.
  const fixtureDomain = ["fixture", "example", "invalid"].join(".");
  const access = { teamDomain: fixtureDomain, audienceTag: "a".repeat(64), operatorEmail: `operator@${fixtureDomain}` };
  await runSidecar(each, [], () => true, (ask) => ask("lane", { action: "post-answer", id: answer, crew: "crew", title: "title", question: "question", body: "body" }), access);
  const add = (path: string, table: string, ...values: (string | number)[]): void => {
    const database = new DatabaseSync(path);
    try { database.prepare(`INSERT INTO ${table} VALUES (${values.map(() => "?").join(", ")})`).run(...values); } finally { database.close(); }
  };
  add(asks, "asks", stuck, -1, JSON.stringify({ id: stuck, machine: "member", owner: "sidecar", title: "stuck did not start", body: "Screen not read", startup: { nodeId: "member", agentId: "terminal-stuck", occurrenceId: "earlier" },
    postHash: "a".repeat(64), crew: "crew", options: [], status: "open", createdAt: at, updatedAt: at, answer: null }));
  add(asks, "rail_groups", 1, JSON.stringify([{ id: randomUUID(), name: "Group", expanded: true, memberIds: [old], remembered: [{ id: old, node: "member", name: "agent", replaced: [] }] }]));
  add(asks, "update_runs", "member", "run", "terminal", JSON.stringify({ runId: "run", terminalId: "terminal", nodeId: "member", state: "running", close: "later", wantedBuild: "c".repeat(40) }));
  add(live("lane-attempts"), "lane_attempts", "lane", JSON.stringify({ request: { requestId: "lane", nodeId: "member", name: "lane", kind: "claude" }, id: "lane", principal: "principal", digest: "digest", phase: "live",
    binding: { paneId: "pane-lane", terminalId: "lane", workspaceId: "workspace" }, live: { occurrenceId: "earlier", sessionId: running, confirmed: true } }));
  // Saved as a host from before the roster's table wrote it.
  const earlier = new DatabaseSync(live("lane-attempts"));
  try { earlier.exec("DROP TABLE seen_agents"); } finally { earlier.close(); }
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  const record = (path: string, sql: string) => JSON.parse(String(Object.values(query(path, sql)[0]!)[0])) as { startup?: { occurrenceId: string }; reportedBuild?: string; live?: { occurrenceId: string } };
  const written = () => [
    record(asks, "SELECT record FROM asks").startup?.occurrenceId !== "earlier",
    record(asks, "SELECT record FROM update_runs").reportedBuild !== undefined,
    record(live("lane-attempts"), "SELECT state FROM lane_attempts").live?.occurrenceId !== "earlier",
    String(query(asks, "SELECT record FROM rail_groups")[0]!.record).includes(`"memberIds":["${successor}"]`),
  ];
  const opened = () => query(asks, "SELECT unread, json_extract(record, '$.readAt') IS NOT NULL AS stamped FROM answers");
  await runSidecar(each, [bound(successor, "agent", "successor"), bound(running, "lane", "lane"),
    { terminal_id: "terminal-stuck", agent_status: "idle", agent: "claude", name: "stuck", pane_id: "pane-stuck", workspace_id: "workspace", interactive_ready: false }], () => written().every(Boolean), (ask) => ask("operator", { action: "open-answer", id: answer }));
  assert.deepEqual(written(), [true, true, true, true]);
  assert.deepEqual(opened(), [{ unread: 0, stamped: 1 }]);
  lines.length = 0;
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual(written(), [false, false, false, false]);
  assert.deepEqual(opened(), [{ unread: 1, stamped: 0 }]);
}));

cases.push(suite.test("an inbox entry that was only read or reminded of does not block the way back, an acknowledged one does", async (context) => {
  for (const [field, exitCode] of [["readAt", 0], ["wakeProblem", 0], ["acknowledgedAt", 2]] as const) {
    const { live, lines, folder, host: saved } = host(context);
    run(live("director-inbox"), "INSERT INTO entries (id, director, ask_key, record) VALUES ('entry', 'director', 'key', '{\"words\":\"please look\"}')");
    assert.equal(await saveHostState(saved, folder), 0);
    run(live("director-inbox"), `UPDATE entries SET record = json_set(record, '$.${field}', 'after the save')`);
    assert.equal(await restoreHostState(saved, folder), exitCode, `${field}: ${lines.join("\n")}`);
  }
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
    run(live("review-history"), "DELETE FROM store_meta; INSERT INTO store_meta VALUES ('schema_revision', '5')");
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
    await assert.rejects(saveHostState(saved, folder), /^Error: sender-identity is still open in another program\. Stop Cairn's tasks first\.$/u);
  } finally { holder.close(); }
  assert.equal(existsSync(folder), false);
}));

cases.push(suite.test("the way back needs only the saved set, also when the failed update left an unreadable config", async (context) => {
  const { root, paths, live, lines, folder, host: saved } = host(context);
  const written = { ...paths, fleetStatePath: paths.fleetStatePath.replaceAll("\\", "/") };
  assert.equal(await saveHostState({ ...saved, paths: written, machine: { nodeId: "host-a", computer: hostname() } }, folder), 0, lines.join("\n"));
  writeFileSync(live("config"), "{ half a config");
  const environment = { HOME: root, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root }, repositoryRoot = root;
  assert.equal(await runHostStateCommand(["restore", folder], { ...saved.output, environment, repositoryRoot, platform: "linux" }), 0, lines.join("\n"));
  assert.equal(readFileSync(live("config"), "utf8"), "old config.json");
}));

cases.push(suite.test("a key that changed after the save stays, and a missing one comes back", async (context) => {
  const kept = ["github-access", "linear-connections", "linear-webhooks", "github-apps", "github-workflow-push", "connector-gateway-keys"];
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
    assert.deepEqual(kept.map((name) => readFileSync(live(name), "utf8")), kept.map(() => missing ? "old file" : "renewed"));
    assert.deepEqual(added.map((path) => existsSync(path)), kept.map(() => !missing));
  }
}));

cases.push(suite.test("a key file comes back byte for byte, and a key folder's lock is not saved", async (context) => {
  const { live, lines, folder, host: saved } = host(context);
  const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0xff, 0x00, 0x80, 0x0d, 0x0a]);
  writeFileSync(live("publisher-config"), bytes);
  const lock = join(dirname(dirname(live("linear-webhooks"))), "write.sqlite");
  writeFileSync(lock, "a lock");
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  writeFileSync(live("publisher-config"), "new");
  writeFileSync(lock, "a newer lock");
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  assert.deepEqual([readFileSync(live("publisher-config")), readFileSync(lock, "utf8")], [bytes, "a newer lock"]);
  assert.deepEqual(readdirSync(folder, { recursive: true }).filter((name) => String(name).endsWith("write.sqlite")), []);
}));

cases.push(suite.test("a path on neither list is named, and one that stays alone is not", async (context) => {
  const { root, lines, folder, host: saved } = host(context);
  const unknown = ["state/new-store.sqlite", "state/fleet-revocation.json.new-store", "connector/new-folder/file", "launcher/tools/newtool/file"];
  for (const path of [...unknown, `state/${DIRECTOR_INBOX_STAGING_PREFIX}test/inbox.sqlite`, "state/host-move-view.json", "state/host-move-view.json.123.0b9d0f6e-2f0c-4a56-9a52-0d6a5b0c7e11.tmp", "state/install-record.json.1.id.tmp", "state/install-record.json.original", "config/config.json.restore", "config/config.json.changed-1", "state/fleet-revocation.json.terminals.sqlite.changed-2-wal", "state/fleet-revocation.json.operator-asks.changed-1.sent-images/ask-answers/file", "launcher/tools/launcher.json.original", "state/agent-usage.json", "state/review-runs/run/file", "state/setup-cloudflare/node/credentials.json", "connector/claude-agent-profiles/node/file", "launcher/tools/releases/cairn-new/file"]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "12345");
  }
  assert.equal(await saveHostState(saved, folder), 0, lines.join("\n"));
  const { unlisted } = JSON.parse(readFileSync(join(folder, "set.json"), "utf8")) as { unlisted: { path: string; bytes: number; modifiedAt: number }[] };
  const expected = unknown.map((path) => `${root.replaceAll("\\", "/")}/${path.replace(/\/file$/u, "")}`).sort();
  assert.deepEqual(unlisted.map(({ path }) => path).sort(), expected);
  assert.ok(unlisted.every(({ bytes, modifiedAt }) => bytes === 5 && modifiedAt > 0));
  assert.equal(lines[1], `Not on Cairn's list, not saved: ${unlisted.map(({ path }) => path).join(", ")}`);
  writeFileSync(join(root, unknown[0]!), "123456");
  rmSync(join(root, unknown[2]!));
  writeFileSync(join(root, "state", "later"), "");
  assert.equal(await restoreHostState(saved, folder), 0, lines.join("\n"));
  const said = lines.find((line) => line.includes("not put back"))!.replaceAll(`${root.replaceAll("\\", "/")}/`, "");
  assert.deepEqual(said.replace("Not on Cairn's list, not put back: ", "").split(", ").sort(),
    ["connector/new-folder (changed)", "launcher/tools/newtool (unchanged)", "state/fleet-revocation.json.new-store (unchanged)", "state/later (new)", "state/new-store.sqlite (changed)"]);
}));

cases.push(suite.test("review files from a completed or running review are listed and strangers beside them are still reported", (context) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "host-state-review-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const roots = {
    state: join(root, "state"),
    account: join(root, "account"),
    connector: join(root, "connector"),
    config: join(root, "config"),
    launcher: join(root, "launcher"),
  };
  const reviewFiles = [
    "account/review-admission/admission.sqlite",
    "account/review-admission/installation.json",
    "account/review-admission/launch.lock",
    "account/review-admission/launch.lock-journal",
    "account/review-admission/seat-credentials-conventions.json",
    "account/review-admission/seat-credentials-opus.json",
    "account/review-admission/seat-credentials-sonnet.json",
    "account/review-admission/seat-credentials-codex-gpt-6.2-sol.json",
    "account/review-admission/seat-credentials-sonnet.json.11111111-1111-4111-8111-111111111111.tmp",
    "account/review-admission/fleet-review-token",
    "account/review-admission/review-11111111-1111-4111-8111-111111111111.lock-journal",
    "account/review-admission/recovery-step-1.json",
    "account/review-admission/recovery-step-1.json.11111111-1111-4111-8111-111111111111.tmp",
    "account/review-admission/calibration-results/step-1/plan.json",
    "account/review-scratch/cairn-review-seat-123-abc/committed-view/file",
    "account/review-credentials/seat-abc/authorization.header",
    "account/review-credentials/seat-abc/route.json",
    "account/.review-admission-abc123/admission.sqlite",
    "account/review-runs/run-1/run.json",
    "account/review-adapter-yo-login.json",
    "account/review-adapter-ask-abc123/body.txt",
    "account/review-round-overrides/round-1.json",
    "state/review-runs/run-2/run.json",
    "state/review-unsent/run-2.json",
    "state/.approach-run-abc123/run.json",
    "connector/judge-handoff/seat-xyz/authorization.header",
    "launcher/atomic-sessions/11111111-1111-4111-8111-111111111111/guardian.exe",
    "config/review/adapter.json",
  ];
  for (const relativePath of reviewFiles) {
    mkdirSync(dirname(join(root, relativePath)), { recursive: true });
    writeFileSync(join(root, relativePath), "fixture");
  }
  mkdirSync(join(root, "state", "no-checkout"), { recursive: true });
  const liveLock = takeReservationLock(join(root, "account", "review-admission"));
  try {
    assert.deepEqual(unlistedHostState(roots), []);
  } finally {
    liveLock.release();
  }
  const strangers = [
    "account/review-admission/stranger.json",
    "account/review-admission/seat-credentials-sonnet.txt",
    "account/review-admission/other.lock",
    "account/review-admission/launch.lock-other",
    "account/review-admission/review-11111111-1111-4111-8111-111111111111.lock-wal",
    "account/stranger-review",
    "state/stranger-dir/file",
    "launcher/stranger-sessions/file",
    "config/review/stranger.json",
  ];
  for (const relativePath of strangers) {
    mkdirSync(dirname(join(root, relativePath)), { recursive: true });
    writeFileSync(join(root, relativePath), "stranger");
  }
  const expected = strangers.map((path) => `${root.replaceAll("\\", "/")}/${path.replace(/\/file$/u, "")}`).sort();
  assert.deepEqual(unlistedHostState(roots).sort(), expected);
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

cases.push(suite.test("retired corpus tasks may be missing at save, are saved when present, and never hide another missing task", async (context) => {
  const recordWith = (names: readonly string[]) => JSON.stringify({
    services: Object.fromEntries(names.map((taskName) => [taskName, { target: { kind: "windows-task", taskName }, recorded: [] }])),
  });
  const missingRetired = [
    { recorded: ["cairn.herdr", "cairn.sidecar", "CAIRN.Corpus-Snapshot"], missing: ["CAIRN.Corpus-Snapshot"], line: "Retired task not there, not saved: CAIRN.Corpus-Snapshot" },
    { recorded: ["cairn.herdr", "cairn.sidecar", "Cairn-Corpus-Sync-host"], missing: ["Cairn-Corpus-Sync-host"], line: "Retired task not there, not saved: Cairn-Corpus-Sync-host" },
    { recorded: ["cairn.herdr", "cairn.sidecar", "cairn.corpus-snapshot", "cairn-corpus-sync-host"], missing: ["cairn.corpus-snapshot", "cairn-corpus-sync-host"], line: "Retired tasks not there, not saved: cairn.corpus-snapshot, cairn-corpus-sync-host" },
  ];
  for (const { recorded, missing, line } of missingRetired) {
    const each = host(context), before = recordWith(recorded);
    writeFileSync(each.live("install-record"), before);
    assert.equal(await saveHostState(each.host, each.folder), 0, each.lines.join("\n"));
    assert.equal(readFileSync(each.live("install-record"), "utf8"), before);
    assert.equal(each.lines.includes(line), true, each.lines.join("\n"));
    const set = JSON.parse(readFileSync(join(each.folder, "set.json"), "utf8")) as { tasks: Record<string, string> };
    assert.deepEqual(Object.keys(set.tasks).sort(), ["cairn.herdr", "cairn.sidecar"]);
    each.tasks.set("cairn.sidecar", "<Task>new</Task>");
    assert.equal(await restoreHostState(each.host, each.folder), 0, each.lines.join("\n"));
    assert.equal(each.tasks.get("cairn.sidecar"), "<Task>old</Task>");
    for (const name of missing) assert.equal(each.tasks.has(name), false, name);
  }
  const presentRetired = host(context);
  writeFileSync(presentRetired.live("install-record"), recordWith(["cairn.herdr", "cairn.sidecar", "cairn.corpus-snapshot"]));
  presentRetired.tasks.set("cairn.corpus-snapshot", "<Task>snapshot</Task>");
  assert.equal(await saveHostState(presentRetired.host, presentRetired.folder), 0, presentRetired.lines.join("\n"));
  assert.equal(presentRetired.lines.some((line) => line.includes("Retired")), false, presentRetired.lines.join("\n"));
  const saved = JSON.parse(readFileSync(join(presentRetired.folder, "set.json"), "utf8")) as { tasks: Record<string, string> };
  assert.equal(saved.tasks["cairn.corpus-snapshot"], "<Task>snapshot</Task>");
  const refused = [
    { recorded: ["cairn.herdr", "cairn.sidecar", "cairn.relay"], drop: [], expected: "The install record names tasks that are not there: cairn.relay." },
    { recorded: ["cairn.herdr", "cairn.sidecar", "cairn.corpus-snapshot"], drop: ["cairn.sidecar"], expected: "The install record names tasks that are not there: cairn.sidecar." },
  ];
  for (const { recorded, drop, expected } of refused) {
    const each = host(context);
    writeFileSync(each.live("install-record"), recordWith(recorded));
    for (const name of drop) each.tasks.delete(name);
    await assert.rejects(saveHostState(each.host, each.folder), (error: Error) => error.message === expected, expected);
    assert.equal(existsSync(each.folder), false, expected);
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
  const missing = `cairn-test-${randomUUID()}`;
  assert.equal(await putTaskXml({}, [missing], [made, missing]), undefined, "a stopped call runs again");
  assert.match(JSON.stringify(await readTaskXml([made])), /<Settings>.*<Enabled>false<\/Enabled>.*<\/Settings>/u);
  assert.equal(await putTaskXml({ [made]: set.tasks[made]! }, []), undefined);
  assert.deepEqual(await readTaskXml([made]), { tasks: { [made]: set.tasks[made] } }, "switched on again, as it was saved");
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

void test("Windows host-state restore refuses after a move checks the locks", async (context) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-restore-move-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const environment = { HOME: root, USERPROFILE: root, XDG_STATE_HOME: join(root, "state"), XDG_CONFIG_HOME: join(root, "config") };
  await recordOpenMove({ role: "gateways", machine: "next", previousMachine: "old", by: "operator", how: "button" }, environment);
  assert.equal(await readRunningInstall(environment, "darwin"), undefined);
  const lines: string[] = [];
  const print = (line: string) => lines.push(line);
  assert.equal(await runHostStateCommand(["restore", join(root, "missing")], { environment, platform: "win32", repositoryRoot: root, warn: print, print }), HOST_STATE_RESTORE_WAIT_EXIT_CODE);
  assert.match(lines.join("\n"), /Gateways are moving to next/u);
  assert.equal(await readRunningInstall(environment, "darwin"), undefined);
});

void test("Windows check-restore confirms admission and distinguishes busy and unreadable locks", async (context) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-check-restore-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const environment = { HOME: root, USERPROFILE: root, XDG_STATE_HOME: join(root, "state"), XDG_CONFIG_HOME: join(root, "config") };
  const lines: string[] = [], print = (line: string) => { lines.push(line); };
  const check = () => runHostStateCommand(["check-restore", join(root, "missing")], { environment, platform: "win32", repositoryRoot: root, print, warn: print });
  assert.equal(await check(), 0);
  assert.deepEqual(lines.splice(0), [HOST_STATE_RESTORE_READY]);
  const path = resolveInstallLockPath(environment);
  const held = await tryTakeRunLock(path);
  assert.equal(held.kind, "held");
  try {
    assert.equal(await check(), HOST_STATE_RESTORE_WAIT_EXIT_CODE);
    assert.match(lines.join("\n"), /Cannot lock the Windows host-state restore/u);
  } finally { held.lock.release(); }
  rmSync(path);
  mkdirSync(path, { mode: 0o700 });
  assert.equal(await check(), 1);
  rmSync(path, { recursive: true });
  await recordOpenMove({ role: "gateways", machine: "next", previousMachine: "old", by: "operator", how: "button" }, environment);
  assert.equal(await check(), HOST_STATE_RESTORE_WAIT_EXIT_CODE);
  assert.match(lines.join("\n"), /Gateways are moving to next/u);
  writeFileSync(resolveHostRecordPaths(environment).recordPath, "{");
  assert.equal(await check(), 1);
});

void test("host-state restore help names --from-update-hold and refuses unknown restore options", async () => {
  const lines: string[] = [], print = (line: string) => { lines.push(line); };
  const context = { environment: {}, platform: "darwin" as const, repositoryRoot: "/unused", print, warn: print };
  assert.equal(await runHostStateCommand(["restore"], context), 64);
  assert.ok(lines.join("\n").includes("[--from-update-hold]"), lines.join("\n"));
  lines.length = 0;
  assert.equal(await runHostStateCommand(["restore", "/unused/set", "--from-update-hold", "--bogus"], context), 64);
  assert.equal(await runHostStateCommand(["restore", "/unused/set", "--from-update-hold", "--from-update-hold"], context), 64);
});
