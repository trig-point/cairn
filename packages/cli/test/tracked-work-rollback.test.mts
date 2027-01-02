import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fleetParentRefFromWire, fleetParentRefKey } from "@cairn/contract";
import { resolveConfigFilePath, resolveFleetStateLockPaths, resolveFleetStatePath } from "@cairn/contract/config";
import { DIRECTOR_INBOX_SUFFIX } from "@cairn/contract/host-state-list";
import { serializeConfig } from "@cairn/contract/config-writer";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { createNodeRevocationStateFilesystem, DurableRevocationStore, hostInboxStorage, openAsks, openInbox, openOperatorRulings, operatorAskDisposition, reconcileAskImages, TrackedWorkStore, trackedWorkHoldPath, trackedWorkStorePath, UNNAMED_STATE_HOLDER } from "@cairn/sidecar";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { checkUnchanged, restoreStores, TRACKED_WORK_REFRESH_EXCLUSIONS } from "../src/tracked-work-rollback.ts";
import { runTrackedWorkCommand } from "../src/tracked-work-command.ts";

const versionOneDump = readFileSync(new URL("../../sidecar/test/stores/tracked-work-store-v1.sql", import.meta.url), "utf8");
const inboxVersionZero = readFileSync(new URL("../../sidecar/test/stores/director-inbox-v0.sql", import.meta.url), "utf8");
const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const withDatabase = <Result,>(path: string, work: (database: DatabaseSync) => Result): Result => {
  const database = new DatabaseSync(path);
  try { return work(database); } finally { database.close(); }
};

function leftByHardStop(path: string, side: string, work: (database: DatabaseSync) => void): void {
  const files = withDatabase(path, (database) => { work(database); return [readFileSync(path), readFileSync(`${path}${side}`)] as const; });
  writeFileSync(path, files[0]);
  writeFileSync(`${path}${side}`, files[1]);
}

function insertAsk(database: DatabaseSync, id: string): void {
  database.prepare("INSERT INTO asks SELECT ?, COALESCE(MIN(position), 0) - 1, json_object('id', ?) FROM asks").run(id, id);
}

async function fixture(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tracked-work-rollback-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const configPath = resolveConfigFilePath(environment);
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, serializeConfig(buildInstallConfig({ role: "member", nodeId: "member", uplinkUrl: "ws://127.0.0.1:1/uplink", environment }), configPath));
  const statePath = resolveFleetStatePath(undefined, environment);
  const storePath = trackedWorkStorePath(statePath);
  const asksPath = `${statePath}.operator-asks`;
  mkdirSync(dirname(storePath), { recursive: true });
  withDatabase(storePath, (database) => database.exec(`${versionOneDump}; PRAGMA user_version = 1`));
  const asks = openAsks(asksPath);
  try { insertAsk(asks, "ask-1"); } finally { asks.close(); }
  const run = async (...args: string[]) => {
    const lines: string[] = [];
    return { code: await runTrackedWorkCommand(args, { environment, print: (line) => lines.push(line), warn: (line) => lines.push(line) }), lines };
  };
  return { run, root, storePath, asksPath, statePath, folder: join(root, "backup"), live: () => [sha256(storePath), sha256(asksPath)] };
}

void test("the restore exclusion list contains only the approved refresh entries", () => {
  assert.deepEqual(Object.keys(TRACKED_WORK_REFRESH_EXCLUSIONS).sort(), [
    "board_commits", "board_entries", "board_orders", "board_recorded", "deploy_sources", "handled_releases", "keel_notices", "mirrors", "notice_hours", "observations", "outside_tickets", "pr_check_episodes", "pr_check_wakes", "ready_waits", "refresh_counter", "release_commits", "release_repositories", "required_checks", "ticket_move_workflows", "ticket_moves", "ticket_requirements", "tracked_initiatives.name", "tracked_items.canonical_project_id", "tracked_items.initiative_id",
  ]);
});

for (const version of [21, 22, 23, 24]) {
  void test(`a ticket move recorded after a version ${version} backup does not block an unchanged-only restore`, async (context) => {
    const { run, storePath, folder } = await fixture(context);
    const migrated = TrackedWorkStore.open(storePath);
    assert.equal(migrated.kind, "opened");
    migrated.store.close();
    withDatabase(storePath, (database) => {
      if (version <= 23) database.exec("DROP TABLE release_commits; DROP TABLE handled_releases; DROP TABLE release_repositories; DROP TABLE deploy_sources; PRAGMA user_version = 23");
      if (version <= 22) database.exec("DROP TABLE pr_check_episodes; DROP TABLE pr_check_wakes; PRAGMA user_version = 22");
      if (version === 21) database.exec("DROP TABLE ticket_moves; DROP TABLE ticket_move_workflows; PRAGMA user_version = 21");
    });
    const backup = await run("backup", folder);
    assert.equal(backup.code, 0);
    assert.match(backup.lines[0]!, new RegExp(`version ${version},`, "u"));
    if (version < 24) {
      const upgraded = TrackedWorkStore.open(storePath);
      assert.equal(upgraded.kind, "opened");
      upgraded.store.close();
    }
    withDatabase(storePath, (database) => database.prepare("INSERT INTO ticket_move_workflows VALUES (?, ?, ?)").run("tracker", "project", "2026-12-05T11:00:00.000Z"));
    withDatabase(storePath, (database) => {
      database.prepare(`INSERT INTO ticket_moves (connection_id, issue_id, trigger, pull_request, project_id, ticket_key, merged_at, revision, kind, outcome)
        VALUES (?, ?, 'merge', ?, ?, ?, ?, ?, 'settled', 'left')`).run("tracker", "issue", '["github","example/project#1"]', "project", "EXAMPLE-1", "2026-12-05T12:00:00.000Z", "1234567");
      database.prepare("INSERT INTO deploy_sources VALUES (?, ?, ?, ?)").run("tracker", "project", "example/project", "2026-12-05T11:00:00.000Z");
      database.prepare("INSERT INTO release_repositories VALUES (?, 1, ?, ?, NULL)").run("example/project", "a".repeat(40), "2026-12-05T11:00:00.000Z");
      database.prepare("INSERT INTO handled_releases VALUES (?, ?, ?, ?)").run("example/project", "rel-1", "2026-12-05T11:00:00.000Z", "a".repeat(40));
      database.prepare("INSERT INTO release_commits VALUES (?, ?, ?)").run("example/project", "rel-1", "a".repeat(40));
    });
    const restored = await run("restore", folder, "--if-unchanged");
    assert.equal(restored.code, 0, restored.lines.join("\n"));
    withDatabase(storePath, (database) => {
      assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, version);
      if (version === 24) {
        assert.equal(database.prepare("SELECT count(*) AS moves FROM ticket_moves").get()?.moves, 0);
        assert.equal(database.prepare("SELECT count(*) AS workflows FROM ticket_move_workflows").get()?.workflows, 0);
        assert.equal(database.prepare("SELECT count(*) AS releases FROM release_commits").get()?.releases, 0);
      }
    });
  });
}

void test("CAI-5651: a rollback puts the version 1 store and the asks back so the previous release opens them", async (context) => {
  const { run, storePath, asksPath, folder, live } = await fixture(context);
  const backedUp = await run("backup", folder);
  assert.deepEqual(backedUp.lines.map((line) => line.replace(/sha256 .*/u, "")), ["Backed up tracked-work: version 1, ", "Backed up operator-asks: version 0, "]);
  const hashes = backedUp.lines.map((line) => line.split("sha256 ")[1]);
  const migrated = TrackedWorkStore.open(storePath);
  if (migrated.kind === "opened") migrated.store.close();
  withDatabase(asksPath, (database) => insertAsk(database, "ask-2"));
  // The previous release accepts only a version 1 store.
  const previousReleaseOpens = () => withDatabase(storePath, (database) => assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 1));
  assert.throws(previousReleaseOpens, /24 !== 1/u);
  assert.deepEqual(await run("restore", folder), { code: 0, lines: [
    `Restored tracked-work: version 24 replaced by version 1, sha256 ${hashes[0]}`,
    `Restored operator-asks: version 0 replaced by version 0, sha256 ${hashes[1]}`,
  ] });
  previousReleaseOpens();
  assert.deepEqual(live(), hashes);
});

void test("CAI-7358: between two version 16 stores a cleared group blocks an unchanged-only restore", async (context) => {
  const { run, storePath, folder } = await fixture(context);
  const migrated = TrackedWorkStore.open(storePath);
  if (migrated.kind === "opened") migrated.store.close();
  // The version before: no column for being tracked on its own.
  withDatabase(storePath, (database) => database.exec(`ALTER TABLE tracked_items DROP COLUMN on_own; ALTER TABLE tracked_initiatives DROP COLUMN added_by;
    UPDATE tracked_items SET initiative_id = 'initiative-1'; PRAGMA user_version = 16`));
  assert.equal((await run("backup", folder)).code, 0);
  withDatabase(storePath, (database) => database.exec("UPDATE tracked_items SET initiative_id = NULL"));
  assert.deepEqual(await run("restore", folder, "--if-unchanged"), { code: 2, lines: ["Restore blocked by changes in tracked-work.tracked_items."] });
});

void test("inbox rollback allows host notices and reads but refuses mail and acknowledgements", async context => {
  const { statePath, folder } = await fixture(context);
  mkdirSync(folder);
  const saved = join(folder, "director-inbox");
  const live = statePath + DIRECTOR_INBOX_SUFFIX;
  withDatabase(saved, database => database.exec(inboxVersionZero));
  copyFileSync(saved, live);
  const lines: string[] = [];
  const check = () => checkUnchanged([{ name: "director-inbox", livePath: live }], folder,
    { print: line => lines.push(line), warn: line => lines.push(line) });
  const database = openInbox(live);
  let open = true;
  context.after(() => { if (open) database.close(); });
  const inbox = hostInboxStorage(() => database, error => assert.fail(String(error)));
  const ref = { kind: "cairn", node: "host", value: randomUUID() } as const;
  const writer = { ...ref, value: randomUUID() };
  const owner = { ref };
  const notice = inbox.upsertNotice(owner, { subjectLaneRef: writer, noticeKind: "turn", completionIdentity: { generation: 1, sequence: 1 }, text: "Turn ended" });
  assert.equal(notice.kind, "stored");
  const noticeTarget = { store: "orchestrator", id: notice.id } as const;
  inbox.read(owner, "lanes");
  inbox.setWakeProblem(owner, [noticeTarget], "Could not wake");
  database.prepare("INSERT INTO host_notices VALUES (?)").run("reset");
  assert.equal(check(), 0, lines.join("\n"));
  const send = inbox.send(owner, { id: randomUUID(), senderRef: writer, written: "--parent", question: false, text: "Keep this" },
    { box: "lanes", priority: "normal", senderName: "writer", senderMachine: ref.node });
  assert.equal(send.kind, "committed");
  assert.equal(check(), 2);
  assert.deepEqual(lines.splice(0), ["Restore blocked by changes in director-inbox.inbox_entries."]);
  database.close();
  open = false;
  copyFileSync(live, saved);
  const reopened = openInbox(live);
  try {
    const updated = hostInboxStorage(() => reopened, error => assert.fail(String(error)));
    const target = { store: "orchestrator", id: send.receipt.entryId } as const;
    updated.read(owner, "lanes");
    updated.setWakeProblem(owner, [target], "Read pending");
    assert.equal(check(), 0, lines.join("\n"));
    updated.ack(owner, [target]);
    assert.equal(check(), 2);
    assert.deepEqual(lines, ["Restore blocked by changes in director-inbox.inbox_entries."]);
  } finally { reopened.close(); }
});

void test("an older inbox backup reaches migration before the version comparison", async context => {
  const { statePath, folder } = await fixture(context);
  mkdirSync(folder);
  const live = statePath + DIRECTOR_INBOX_SUFFIX;
  const saved = join(folder, "director-inbox");
  openInbox(live).close();
  withDatabase(live, database => database.exec("PRAGMA user_version = 1"));
  withDatabase(saved, database => database.exec("CREATE TABLE entries (id TEXT PRIMARY KEY)"));
  const lines: string[] = [];
  assert.equal(checkUnchanged([{ name: "director-inbox", livePath: live }], folder,
    { print: line => lines.push(line), warn: line => lines.push(line) }), 1);
  assert.match(lines.join("\n"), /Cannot compare the director-inbox store: The inbox is missing tables/u);
});

void test("inbox rollback preserves aliases needed to find saved mail", async context => {
  const { statePath, folder } = await fixture(context);
  mkdirSync(folder);
  const live = statePath + DIRECTOR_INBOX_SUFFIX;
  const cairn = { kind: "cairn", node: "host", value: "owner" } as const;
  const alias = { kind: "session", node: "host", value: "owner-session" } as const;
  const key = (ref: typeof cairn | typeof alias) => fleetParentRefKey(fleetParentRefFromWire(ref));
  const database = openInbox(live);
  database.prepare("INSERT INTO entries (id, director, ask_key, record) VALUES (?, ?, ?, ?)").run("message", key(alias), "ask", "{}");
  database.close();
  copyFileSync(live, join(folder, "director-inbox"));
  const lines: string[] = [];
  const check = () => checkUnchanged([{ name: "director-inbox", livePath: live }], folder,
    { print: line => lines.push(line), warn: line => lines.push(line) });
  withDatabase(live, db => db.exec("INSERT INTO aliases VALUES ('unrelated', 'old-session')"));
  assert.equal(check(), 0);
  withDatabase(live, db => db.prepare("INSERT INTO aliases VALUES (?, ?)").run(key(cairn), key(alias)));
  assert.equal(check(), 2);
  assert.deepEqual(lines, ["Restore blocked by changes in director-inbox.aliases."]);
});

void test("a restore on a machine that is not the host leaves its stores alone", async (context) => {
  const { run, statePath, folder, live } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  const before = live();
  await chmod(dirname(statePath), 0o700);
  await writeFile(join(dirname(statePath), "host-record.json"), JSON.stringify({ version: 1, entries: [{ role: "host", number: 2, machine: "other",
    previousMachine: "member", at: "2027-01-15T18:30:00.000Z", by: "operator", how: "button", outcome: "done" }] }), { mode: 0o600 });
  assert.deepEqual(await run("restore", folder), { code: 1, lines: ["other is host (number 2)."] });
  assert.deepEqual(live(), before);
});

void test("restoring asks from before image answers removes orphaned image files", async (context) => {
  const { run, statePath, folder } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  withDatabase(join(folder, "operator-asks"), database => database.exec("DROP TABLE IF EXISTS ask_images"));
  const imageFolder = join(`${statePath}.sent-images`, "ask-answers");
  await mkdir(imageFolder, { recursive: true });
  await writeFile(join(imageFolder, `ask-${randomUUID()}`), Buffer.from("iVBORw0KGgo=", "base64"));
  assert.equal((await run("restore", folder)).code, 0);
  assert.deepEqual(readdirSync(imageFolder), []);
});

function refreshTrackedProject(storePath: string): void {
  const opened = TrackedWorkStore.open(storePath);
  if (opened.kind !== "opened") return assert.fail(opened.kind);
  try {
    const item = opened.store.item("item-1");
    assert.ok(item);
    const readAt = item.registeredAt;
    const read = opened.store.beginRefresh(item.projectRef, { role: "project" }, readAt, item.itemId);
    if (read.kind !== "begun") return assert.fail(read.kind);
    const result = opened.store.commitRefresh(read.ticket, {
      outcome: "read", readAt, sourceChangedAt: readAt, snapshot: { name: "Tracker", url: "https://localhost/project/tracker" },
    }, { canonicalProjectId: randomUUID() });
    assert.deepEqual(result, { kind: "accepted", filled: true });
  } finally { opened.store.close(); }
}

void test("guarded restore accepts refreshed observations and a canonical project ID fill", async (context) => {
  const { run, storePath, folder, live } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  refreshTrackedProject(storePath);
  assert.equal((await run("restore", folder, "--if-unchanged")).code, 0);
  assert.deepEqual(live(), ["tracked-work", "operator-asks"].map(name => sha256(join(folder, name))));
});

void test("guarded restore refuses a new tracked item after a project refresh", async (context) => {
  const { run, storePath, folder, live } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  refreshTrackedProject(storePath);
  const opened = TrackedWorkStore.open(storePath);
  if (opened.kind !== "opened") return assert.fail(opened.kind);
  try {
    assert.equal(opened.store.register({
      projectRef: { connectionId: "linear-work", externalId: "project-3" },
      words: "Keep this tracked item", tier: "now", doneCheck: { kind: "merged-prs" },
    }).kind, "registered");
  } finally { opened.store.close(); }
  const before = live();
  assert.deepEqual(await run("restore", folder, "--if-unchanged"), {
    code: 2, lines: ["Restore blocked by changes in tracked-work.tracked_items."],
  });
  assert.deepEqual(live(), before);
});

void test("guarded restore refuses a strict edit on the row whose cached ID also changed", async (context) => {
  const { run, storePath, asksPath, folder, live } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  refreshTrackedProject(storePath);
  withDatabase(storePath, (database) => database.exec("UPDATE tracked_items SET words = 'Operator edit' WHERE item_id = 'item-1'"));
  const before = live();
  assert.deepEqual(await run("restore", folder, "--if-unchanged"), {
    code: 2, lines: ["Restore blocked by changes in tracked-work.tracked_items."],
  });
  assert.deepEqual(live(), before);
  assert.equal(existsSync(`${storePath}.restore`) || existsSync(`${asksPath}.restore`), false);
});

void test("CAI-5428: guarded restore refuses to drop an orchestrator named after the backup", async (context) => {
  const { run, storePath, folder, live } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  const opened = TrackedWorkStore.open(storePath);
  if (opened.kind !== "opened") return assert.fail(opened.kind);
  try { assert.deepEqual(opened.store.setOrchestratorName("item-1", "providers-orch"), { kind: "saved" }); } finally { opened.store.close(); }
  const before = live();
  assert.deepEqual(await run("restore", folder, "--if-unchanged"), {
    code: 2, lines: ["Restore blocked by changes in tracked-work.tracked_items."],
  });
  assert.deepEqual(live(), before);
});

void test("CAI-6840: guarded restore puts a backup of the old schema back after the update stored tickets outside the plan and ticket answers", async (context) => {
  const { run, storePath, folder, live } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  const opened = TrackedWorkStore.open(storePath);
  if (opened.kind !== "opened") return assert.fail(opened.kind);
  const outsideSince = "2026-12-24T12:00:00.000Z";
  try {
    assert.equal(opened.store.saveKeelNotices("item-1", [{ issueId: "issue-1", outsideSince, crew: null, toldTimes: 0, directorToldAt: null, lastNoticeAt: null }]).kind, "saved");
    assert.equal(opened.store.saveTicketRequirements("linear-work", new Map([["issue-1", { answer: null, failure: { at: outsideSince, reason: "timeout" } }]])).kind, "saved");
  } finally { opened.store.close(); }
  assert.equal((await run("restore", folder, "--if-unchanged")).code, 0);
  assert.deepEqual(live(), ["tracked-work", "operator-asks"].map(name => sha256(join(folder, name))));
});

function saveBoardPass(storePath: string, minute: number, alsoRegister = false): void {
  const opened = TrackedWorkStore.open(storePath);
  if (opened.kind !== "opened") return assert.fail(opened.kind);
  try {
    const project = { connectionId: "linear-work", externalId: "project-1" };
    const atMs = Date.parse("2026-12-25T12:00:00.000Z") + minute * 60_000;
    assert.deepEqual(opened.store.saveBoardPass({
      atMs, recorded: { project, continues: false, order: [], commits: [{ pullRequest: `o/r#${minute}`, head: "6a11155", readMs: atMs }] }, rulesVersion: 1, setting: 1, ended: [], cleared: [],
      answers: [{
        subject: { kind: "ticket", ref: { connectionId: "linear-work", externalId: `issue-${minute}` } }, ticketKey: `CAI-${minute}`, projects: [project], firstSeenMs: atMs,
        answer: { kind: "step", step: "start-build", target: { ticket: `CAI-${minute}` }, notJudged: [], oldestReadMs: null },
      }],
    }), { kind: "saved" });
    if (alsoRegister) assert.equal(opened.store.register({ projectRef: { ...project, externalId: "project-3" }, words: "Keep this tracked item", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  } finally { opened.store.close(); }
}

void test("a restore brings the board's record back, and a guarded one passes over later entries but not over a project added with them", async (context) => {
  const { run, storePath, folder, live } = await fixture(context);
  saveBoardPass(storePath, 1);
  assert.equal((await run("backup", folder)).code, 0);
  const saved = ["tracked-work", "operator-asks"].map(name => sha256(join(folder, name)));
  saveBoardPass(storePath, 2);
  assert.equal((await run("restore", folder, "--if-unchanged")).code, 0);
  assert.deepEqual(live(), saved);
  const stored = (table: string) => withDatabase(storePath, (database) => database.prepare(`SELECT count(*) AS total FROM ${table}`).get()?.total);
  assert.deepEqual(["board_entries", "board_recorded", "board_orders", "board_commits"].map(stored), [1, 1, 1, 1]);
  saveBoardPass(storePath, 3, true);
  const before = live();
  assert.deepEqual(await run("restore", folder, "--if-unchanged"), { code: 2, lines: ["Restore blocked by changes in tracked-work.tracked_items."] });
  assert.deepEqual(live(), before);
});

void test("guarded restore refuses an asks write held only in the WAL", async (context) => {
  const { run, asksPath, folder, live } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  leftByHardStop(asksPath, "-wal", (database) => {
    database.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
    insertAsk(database, "ask-2");
  });
  const before = live();
  const wal = readFileSync(`${asksPath}-wal`);
  assert.deepEqual(await run("restore", folder, "--if-unchanged"), {
    code: 2, lines: ["Restore blocked by changes in operator-asks.asks."],
  });
  assert.deepEqual(live(), before);
  assert.deepEqual(readFileSync(`${asksPath}-wal`), wal);
  assert.equal(existsSync(`${asksPath}-shm`), false);
});

void test("guarded restore accepts a migration and checkpoint without a logical write", async (context) => {
  const { run, storePath, asksPath, folder, live } = await fixture(context);
  const database = new DatabaseSync(asksPath);
  try {
    database.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
    insertAsk(database, "ask-before-backup");
    assert.equal((await run("backup", folder)).code, 0);
    const before = sha256(asksPath);
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    assert.notEqual(sha256(asksPath), before);
  } finally { database.close(); }
  const migrated = TrackedWorkStore.open(storePath);
  if (migrated.kind !== "opened") return assert.fail(migrated.kind);
  migrated.store.close();
  const saved = [sha256(join(folder, "tracked-work")), sha256(join(folder, "operator-asks"))];
  assert.equal((await run("restore", folder, "--if-unchanged")).code, 0);
  assert.deepEqual(live(), saved);
});

void test("a guarded restore passes over what a killed sidecar had not committed", async (context) => {
  const { run, storePath, folder, live } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  const saved = [sha256(join(folder, "tracked-work")), sha256(join(folder, "operator-asks"))];
  leaveHotJournal(storePath);
  const result = await run("restore", folder, "--if-unchanged");
  assert.equal(result.code, 0, result.lines.join("\n"));
  assert.deepEqual(live(), saved);
  assert.equal(existsSync(`${storePath}-journal`), false);
});

void test("guarded restore names a rulings table created after backup", async (context) => {
  const { run, statePath, folder, live } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  const rulingsPath = `${statePath}.operator-rulings`;
  withDatabase(rulingsPath, (database) => database.exec(`
    CREATE TABLE ruling_store (singleton INTEGER PRIMARY KEY, store_id TEXT NOT NULL, revision INTEGER NOT NULL);
    INSERT INTO ruling_store VALUES (1, 'new-store', 0)`));
  const before = [...live(), sha256(rulingsPath)];
  assert.deepEqual(await run("restore", folder, "--if-unchanged"), {
    code: 2, lines: ["Restore blocked by changes in operator-rulings.ruling_store."],
  });
  assert.deepEqual([...live(), sha256(rulingsPath)], before);
});

void test("CAI-6891: guarded restore accepts an asks store whose directed list nobody changed", async (context) => {
  const { run, asksPath, folder } = await fixture(context);
  // The store as the previous release left it.
  withDatabase(asksPath, database => database.exec("DROP TABLE directed_crews"));
  assert.equal((await run("backup", folder)).code, 0);
  const asks = operatorAskDisposition(asksPath, undefined, true, undefined, undefined, undefined, undefined, { configured: ["build"] });
  try { assert.deepEqual(asks.readDirectedCrews(), ["build"]); } finally { asks.close(); }
  assert.equal((await run("restore", folder, "--if-unchanged")).code, 0);
});

void test("guarded restore replaces a missing live store from the backup", async (context) => {
  const { run, asksPath, folder } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  await rm(asksPath);
  assert.equal((await run("restore", folder, "--if-unchanged")).code, 0);
  assert.equal(sha256(asksPath), sha256(join(folder, "operator-asks")));
});

void test("guarded restore accepts asks and rulings startup migrations", async (context) => {
  const { run, asksPath, statePath, folder, live } = await fixture(context);
  const rulingsPath = `${statePath}.operator-rulings`;
  openOperatorRulings(statePath).close();
  withDatabase(rulingsPath, database => database.exec("DROP TABLE rulings"));
  withDatabase(asksPath, database => {
    insertAsk(database, "ask-2");
    database.exec(`DROP INDEX review_round_claims; DROP TABLE answers;
      UPDATE asks SET record = json_set(record, '$.reviewReceipt', 'saved',
        '$.reviewRound', json_object('repository', 'owner/repo', 'pr', 1, 'round', 1))`);
  });
  assert.equal((await run("backup", folder)).code, 0);
  assert.equal((await run("restore", folder, "--if-unchanged")).code, 0);
  const asks = openAsks(asksPath);
  try {
    assert.equal(asks.prepare("SELECT count(*) AS rewritten FROM asks WHERE json_extract(record, '$.reviewClaimConflict') IS NOT NULL").get()?.rewritten, 2);
  } finally { asks.close(); }
  openOperatorRulings(statePath).close();
  assert.equal((await run("restore", folder, "--if-unchanged")).code, 0);
  assert.deepEqual([...live(), sha256(rulingsPath)], ["tracked-work", "operator-asks", "operator-rulings"].map(name => sha256(join(folder, name))));
});

void test("guarded restore refuses a real ask posted after the asks migration", async (context) => {
  const { run, asksPath, folder, live } = await fixture(context);
  withDatabase(asksPath, database => database.exec("DROP INDEX review_round_claims; DROP TABLE answers"));
  assert.equal((await run("backup", folder)).code, 0);
  const asks = operatorAskDisposition(asksPath, undefined);
  const id = randomUUID();
  try {
    assert.equal(asks.postInboxAsk("member", "owner", "pane", {
      action: "post", id, crew: "build", title: "Keep this decision", body: "Choose the next step", options: ["Continue"],
    }), undefined);
  } finally { asks.close(); }
  const before = live();
  assert.deepEqual(await run("restore", folder, "--if-unchanged"), {
    code: 2, lines: ["Restore blocked by changes in operator-asks.asks."],
  });
  assert.deepEqual(live(), before);
});

void test("guarded restore accepts a transport report written after the backup, and still refuses a new ask beside it", async (context) => {
  const { run, asksPath, folder, live } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  const report = (id: string): void => withDatabase(asksPath, database => { database.prepare("INSERT INTO transport_reports VALUES (?, NULL)").run(id); });
  report("first-outage");
  assert.equal((await run("restore", folder, "--if-unchanged")).code, 0);
  report("second-outage");
  withDatabase(asksPath, database => insertAsk(database, "ask-2"));
  const before = live();
  assert.deepEqual(await run("restore", folder, "--if-unchanged"), {
    code: 2, lines: ["Restore blocked by changes in operator-asks.asks."],
  });
  assert.deepEqual(live(), before);
});

void test("CAI-7645: a new design decisions table and a check's result let the undo through, and a new entry blocks it", async (context) => {
  const { run, asksPath, folder } = await fixture(context);
  withDatabase(asksPath, database => database.exec("DROP TABLE design_decisions; DROP TABLE design_decision_checks"));
  assert.equal((await run("backup", folder)).code, 0);
  openAsks(asksPath).close();
  withDatabase(asksPath, database => database.exec("INSERT INTO design_decision_checks VALUES ('one', 'found', '2027-01-16T00:00:00.000Z')"));
  assert.equal((await run("restore", folder, "--if-unchanged")).code, 0);
  openAsks(asksPath).close();
  withDatabase(asksPath, database => database.exec("INSERT INTO design_decisions VALUES ('one', '{}')"));
  assert.deepEqual(await run("restore", folder, "--if-unchanged"), {
    code: 2, lines: ["Restore blocked by changes in operator-asks.design_decisions."],
  });
});

void test("guarded restore returns exit 1 when the backup schema version is ahead", async (context) => {
  const { run, storePath, folder, live } = await fixture(context);
  const migrated = TrackedWorkStore.open(storePath);
  if (migrated.kind !== "opened") return assert.fail(migrated.kind);
  migrated.store.close();
  assert.equal((await run("backup", folder)).code, 0);
  withDatabase(storePath, (database) => database.exec("PRAGMA user_version = 1"));
  const before = live();
  const result = await run("restore", folder, "--if-unchanged");
  assert.equal(result.code, 1);
  assert.equal(result.lines.length, 1);
  assert.match(result.lines[0] ?? "", /tracked-work.*versions differ/u);
  assert.deepEqual(live(), before);
});

void test("guarded restore removes its scratch copies on refusal", async (context) => {
  const { run, root, storePath, folder } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  withDatabase(storePath, (database) => database.exec("UPDATE tracked_items SET words = 'Post-backup change' WHERE item_id = 'item-1'"));
  const scratchRoot = join(root, "scratch");
  await mkdir(scratchRoot);
  const variable = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const previous = process.env[variable];
  try {
    process.env[variable] = scratchRoot;
    assert.equal(tmpdir(), scratchRoot);
    assert.equal((await run("restore", folder, "--if-unchanged")).code, 2);
    assert.deepEqual(readdirSync(scratchRoot), []);
  } finally {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  }
});

void test("CAI-5651: backup and restore refuse with one line while a sidecar holds the tracked work hold", async (context) => {
  const { run, storePath, folder, live } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  const before = live();
  const hold = await tryTakeRunLock(trackedWorkHoldPath(storePath));
  assert.equal(hold.kind, "held");
  if (hold.kind !== "held") return;
  try {
    const refusal = { code: 1, lines: [`The stores are held by ${UNNAMED_STATE_HOLDER}. Stop it first.`] };
    assert.deepEqual(await run("restore", folder), refusal);
    assert.deepEqual(await run("restore", folder, "--if-unchanged"), refusal);
    assert.deepEqual(await run("backup", `${folder}-second`), refusal);
    assert.equal(existsSync(`${folder}-second`), false);
    assert.deepEqual(live(), before);
  } finally { hold.lock.release(); }
});

void test("CAI-5651: backup and restore refuse while a sidecar holds the fleet state lock and leave it for the next sidecar", async (context) => {
  const { run, statePath, folder, live } = await fixture(context);
  const sidecarLock = () => new DurableRevocationStore({ statePath, command: "cairn sidecar" });
  const { runLockPath, textLockPath } = resolveFleetStateLockPaths(statePath);
  const textLock = `pid ${process.ppid} boot previous-boot\n`;
  writeFileSync(textLockPath, textLock);
  assert.equal((await run("backup", folder)).code, 0);
  const before = live();
  const sidecar = sidecarLock();
  await sidecar.open();
  try {
    const refusal = { code: 1, lines: [`The stores are held by cairn sidecar (pid ${process.pid}). Stop it first.`] };
    assert.deepEqual(await run("restore", folder), refusal);
    assert.deepEqual(await run("restore", folder, "--if-unchanged"), refusal);
    assert.deepEqual(await run("backup", `${folder}-second`), refusal);
    assert.equal(existsSync(`${folder}-second`), false);
    assert.deepEqual(live(), before);
    assert.equal(readFileSync(textLockPath, "utf8"), textLock);
  } finally { await sidecar.close(); }
  assert.equal((await run("restore", folder)).code, 0);
  assert.equal(readFileSync(textLockPath, "utf8"), textLock);
  // The sidecar's own open refuses a run lock the restore kept.
  const next = sidecarLock();
  await next.open();
  await next.close();
  rmSync(runLockPath);
  mkdirSync(runLockPath);
  const unreadable = await run("restore", folder);
  assert.equal(unreadable.code, 1);
  assert.ok(unreadable.lines[0]?.startsWith("Cannot check the stores: "), unreadable.lines.join("\n"));
});

void test("CAI-5651: a backup whose second copy fails prints no receipt and leaves no folder", async (context) => {
  const { run, asksPath, folder } = await fixture(context);
  writeFileSync(asksPath, "not a database");
  const result = await run("backup", folder);
  assert.equal(result.code, 1);
  assert.deepEqual(result.lines.filter((line) => line.startsWith("Backed up")), []);
  assert.equal(existsSync(folder), false);
});

for (const [label, breakAsksStep] of [
  ["staging the asks copy", (asksPath: string) => mkdirSync(`${asksPath}.restore`)],
  ["moving the asks file aside", (asksPath: string) => { mkdirSync(`${asksPath}.original`); writeFileSync(join(`${asksPath}.original`, "occupied"), ""); }],
] as const) {
  void test(`CAI-5651: a restore that fails while ${label} puts both stores back`, async (context) => {
    const { run, storePath, asksPath, folder, live } = await fixture(context);
    assert.equal((await run("backup", folder)).code, 0);
    const migrated = TrackedWorkStore.open(storePath);
    if (migrated.kind === "opened") migrated.store.close();
    withDatabase(asksPath, (database) => insertAsk(database, "ask-2"));
    const before = live();
    breakAsksStep(asksPath);
    const result = await run("restore", folder);
    assert.equal(result.code, 1);
    assert.deepEqual(result.lines.filter((line) => line.startsWith("Restored")), []);
    assert.deepEqual(live(), before);
    assert.deepEqual([`${storePath}.restore`, `${storePath}.original`].filter(existsSync), []);
  });
}

void test("CAI-5651: a recovery rename that a scanner denies once is retried and the original comes back", async (context) => {
  const { run, storePath, asksPath, statePath, folder, live } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  withDatabase(asksPath, (database) => insertAsk(database, "ask-2"));
  const before = live();
  // The asks step fails after tracked work is installed, so recovery has to move its original back.
  mkdirSync(`${asksPath}.original`);
  writeFileSync(join(`${asksPath}.original`, "occupied"), "");
  const deniedOnce: string[] = [];
  const windowsRename = createNodeRevocationStateFilesystem({
    platform: "win32",
    wait: () => Promise.resolve(),
    renameFile: async (from, to) => {
      if (from === `${storePath}.original` && deniedOnce.length === 0) {
        deniedOnce.push(from);
        throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
      }
      await rename(from, to);
    },
  });
  const output = { print: () => undefined, warn: () => undefined };
  // The forward failure surfaces as it is; "Restore failed" would mean a recovery move was left stuck.
  await assert.rejects(restoreStores(statePath, folder, output, windowsRename), (error: Error) => !error.message.startsWith("Restore failed"));
  assert.deepEqual(deniedOnce, [`${storePath}.original`]);
  assert.deepEqual(live(), before);
});

void test("CAI-5651: a restore that cannot remove a leftover original still reports success and warns", async (context) => {
  const { run, asksPath, folder, live } = await fixture(context);
  const backedUp = await run("backup", folder);
  const hashes = backedUp.lines.map((line) => line.split("sha256 ")[1]);
  withDatabase(asksPath, (database) => insertAsk(database, "ask-2"));
  // A directory where a journal file is expected moves aside like a file, but rmSync without recursive refuses to remove it.
  mkdirSync(`${asksPath}-journal`);
  const result = await run("restore", folder);
  assert.equal(result.code, 0);
  assert.deepEqual(result.lines.slice(0, 2).map((line) => line.split(":")[0]), ["Restored tracked-work", "Restored operator-asks"]);
  assert.match(result.lines[2] ?? "", /^Could not remove .*operator-asks-journal\.original/u);
  assert.equal(result.lines.length, 3);
  assert.deepEqual(live(), hashes);
});

void test("CAI-5651: a restore from an incomplete backup folder changes nothing", async (context) => {
  const { run, folder, live } = await fixture(context);
  assert.equal((await run("backup", folder)).code, 0);
  await rm(join(folder, "operator-asks"));
  const before = live();
  assert.deepEqual(await run("restore", folder), { code: 1, lines: ["The backup folder has no operator-asks file."] });
  assert.deepEqual(live(), before);
});

function leaveHotJournal(storePath: string): void {
  // A one-page cache spills the open transaction, which syncs the journal and makes it hot.
  leftByHardStop(storePath, "-journal", (database) => {
    database.exec("PRAGMA cache_size = 1; BEGIN IMMEDIATE");
    const insert = database.prepare("INSERT INTO tracked_items VALUES (?, 'linear-work', ?, ?, 'now', '{}', NULL, '2026-12-14T17:25:00.000Z', 1)");
    for (let row = 0; row < 40; row += 1) insert.run(`uncommitted-${row}`, `uncommitted-${row}`, "x".repeat(1000));
  });
}

void test("ask image cleanup recovers a hot journal before removing orphans", async (context) => {
  const { asksPath, statePath } = await fixture(context);
  const imageFolder = join(`${statePath}.sent-images`, "ask-answers");
  const kept = `ask-${randomUUID()}`;
  await mkdir(imageFolder, { recursive: true });
  await writeFile(join(imageFolder, kept), "kept");
  await writeFile(join(imageFolder, `ask-${randomUUID()}`), "orphan");
  withDatabase(asksPath, database => {
    database.prepare("INSERT INTO ask_images VALUES (?, 'ask-1', 0, 'image/png', 4, '')").run(kept);
  });
  leftByHardStop(asksPath, "-journal", database => {
    database.exec("PRAGMA cache_size = 1; BEGIN IMMEDIATE; DELETE FROM ask_images");
    const insert = database.prepare("INSERT INTO asks VALUES (?, ?, '{}')");
    for (let row = 0; row < 40; row += 1) insert.run(`uncommitted-${row}-${"x".repeat(1000)}`, row + 1);
  });
  reconcileAskImages(asksPath);
  assert.deepEqual(readdirSync(imageFolder), [kept]);
});

void test("CAI-6051: a backup after a hard stop rolls back an interrupted tracked work write and keeps rulings held only in the WAL", async (context) => {
  const { run, storePath, statePath, folder } = await fixture(context);
  const rulingsPath = `${statePath}.operator-rulings`;
  leftByHardStop(rulingsPath, "-wal", (database) => database.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE ruling_store (singleton INTEGER PRIMARY KEY, store_id TEXT NOT NULL, revision INTEGER NOT NULL);
    INSERT INTO ruling_store VALUES (1, 'wal-only-store', 0)`));
  leaveHotJournal(storePath);
  const backedUp = await run("backup", folder);
  assert.deepEqual(backedUp.lines.map((line) => line.replace(/, sha256 .*/u, "")), [
    "Backed up tracked-work: version 1", "Backed up operator-asks: version 0", "Backed up operator-rulings: version 0",
  ]);
  assert.equal(backedUp.code, 0);
  withDatabase(join(folder, "tracked-work"), (database) => {
    assert.deepEqual(database.prepare("SELECT item_id FROM tracked_items ORDER BY item_id").all().map((row) => row.item_id), ["item-1", "item-2"]);
  });
  withDatabase(join(folder, "operator-rulings"), (database) => {
    assert.equal(database.prepare("SELECT store_id FROM ruling_store").get()?.store_id, "wal-only-store");
  });
});

void test("backup and restore preserve the operator rulings store id", async context => {
  const { run, statePath, folder } = await fixture(context);
  const rulingsPath = `${statePath}.operator-rulings`;
  const olderBackup = `${folder}-older`;
  assert.equal((await run("backup", olderBackup)).code, 0);
  assert.equal(existsSync(join(olderBackup, "operator-rulings")), false);
  withDatabase(rulingsPath, database => {
    database.exec("CREATE TABLE ruling_store (singleton INTEGER PRIMARY KEY, store_id TEXT NOT NULL, revision INTEGER NOT NULL)");
    database.exec("INSERT INTO ruling_store VALUES (1, 'original-store', 0)");
  });
  assert.equal((await run("backup", folder)).code, 0);
  withDatabase(rulingsPath, database => database.exec("UPDATE ruling_store SET store_id = 'replacement-store'"));
  assert.equal((await run("restore", folder)).code, 0);
  withDatabase(rulingsPath, database => {
    assert.equal(database.prepare("SELECT store_id FROM ruling_store").get()?.store_id, "original-store");
  });
  const kept = await run("restore", olderBackup);
  assert.equal(kept.code, 0);
  withDatabase(rulingsPath, database => {
    assert.equal(database.prepare("SELECT store_id FROM ruling_store").get()?.store_id, "original-store");
  });
  assert.deepEqual(kept.lines.filter(line => line.includes("operator-rulings")), ["Kept current operator-rulings: not in backup."]);
});

void test("a restore brings the board setting of the backup back, and a guarded one refuses when it was changed since", async (context) => {
  const { run, storePath, folder, live } = await fixture(context);
  const withStore = <Result,>(work: (store: TrackedWorkStore) => Result): Result => {
    const opened = TrackedWorkStore.open(storePath);
    if (opened.kind !== "opened") return assert.fail(opened.kind);
    try { return work(opened.store); } finally { opened.store.close(); }
  };
  const change = (value: object) => withStore((store) => assert.equal(store.changeBoardSetting(value, { kind: "host-command" }).kind, "saved"));
  change({ projects: ["item-1"] });
  assert.equal((await run("backup", folder)).code, 0);
  change({ projects: [] });
  const before = live();
  assert.deepEqual(await run("restore", folder, "--if-unchanged"), { code: 2, lines: ["Restore blocked by changes in tracked-work.board_settings."] });
  assert.deepEqual(live(), before);
  assert.equal((await run("restore", folder)).code, 0);
  assert.deepEqual(withStore((store) => store.boardSetting((error) => assert.fail(String(error))).projects), ["item-1"]);
});
