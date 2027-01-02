import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import fsPromises, { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveFleetStatePath, resolveMachineReportsPath } from "../src/config.ts";
import { nodeConfigWriteOperations } from "../src/config-writer.ts";
import { readOwnerOnlyText } from "../src/fleet-revocation-file.ts";
import { hostStandingProblem, noteAnnouncedGateways, readAnnouncedRole, readGatewayStanding, readGatewayWritesPaused, readHostRefusal, readHostStanding, readMoveRefusal, recordFirstHost, recordMoveOutcome, recordOpenMove, resolveHostRecordPaths, saveRecordCopy, writeHostFault, type HostRecordEntry } from "../src/host-record.ts";

const AT = "2027-01-15T18:30:00.000Z";
const entry = (number: number, machine: string, rest: Partial<HostRecordEntry> = {}): HostRecordEntry =>
  ({ role: "host", number, machine, previousMachine: null, at: AT, by: "operator", how: "button", outcome: "done", ...rest });

const MOVE = { role: "host", machine: "other", previousMachine: "this", by: "operator", how: "button" } as const;
const entriesIn = async (path: string) => (JSON.parse(await readFile(path, "utf8")) as { entries: HostRecordEntry[] }).entries;

void test("move refusal finds fleet reports with the system home when HOME is absent", async (context) => {
  const { environment, recordPath, configPath, save } = await machine(context);
  await save(configPath, { daemon: { nodeId: "this" } });
  await save(recordPath, { version: 1, entries: [entry(1, "this")] });
  await save(resolveMachineReportsPath(resolveFleetStatePath(undefined, environment)), { machines: [
    { nodeId: "peer", credentialGeneration: 1, build: "test", roles: [{ role: "host", number: 2, machine: "other" }] },
  ] });
  const systemHome = context.mock.method(os, "homedir", () => environment.HOME);
  syncBuiltinESMExports();
  try { assert.match(await readMoveRefusal("host", undefined, {}) ?? "", /peer knows other.*number 2/u); }
  finally {
    systemHome.mock.restore();
    syncBuiltinESMExports();
  }
});

async function machine(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-host-record-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const paths = resolveHostRecordPaths(environment);
  await mkdir(join(root, ".local", "state", "cairn"), { recursive: true, mode: 0o700 });
  await mkdir(join(root, ".config", "cairn"), { recursive: true });
  const save = async (path: string, value: unknown, mode = 0o600) => {
    await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
    await chmod(path, mode);
  };
  return { environment, ...paths, configPath: join(root, ".config", "cairn", "config.json"), save };
}

void test("the newest host entry that did not go back decides, and a fault holds until a newer yes for this machine", async (context) => {
  const fault = { version: 1, machine: "other", number: 3, at: AT };
  const rows: ReadonlyArray<Readonly<{ name: string; entries?: HostRecordEntry[]; fault?: object; standing: object }>> = [
    { name: "no file", standing: { kind: "no-entry" } },
    { name: "only gateways", entries: [entry(1, "other", { role: "gateways" })], standing: { kind: "no-entry" } },
    { name: "names this machine", entries: [entry(1, "other"), entry(2, "this")], standing: { kind: "host", number: 2 } },
    { name: "names another machine", entries: [entry(1, "this"), entry(2, "other")], standing: { kind: "other-machine", machine: "other", number: 2 } },
    { name: "a newer gateways entry does not decide the host", entries: [entry(1, "this"), entry(2, "other", { role: "gateways" })], standing: { kind: "host", number: 1 } },
    { name: "open, on the old machine", entries: [entry(1, "this"), entry(2, "other", { outcome: "open" })], standing: { kind: "moving", machine: "other", number: 2 } },
    { name: "open, on the new machine", entries: [entry(2, "this", { outcome: "open" })], standing: { kind: "moving", machine: "this", number: 2 } },
    { name: "started, on the old machine", entries: [entry(1, "this"), entry(2, "other", { outcome: "started" })], standing: { kind: "other-machine", machine: "other", number: 2 } },
    { name: "started, on the new machine", entries: [entry(2, "this", { outcome: "started" })], standing: { kind: "host", number: 2 } },
    { name: "went back, on the old machine", entries: [entry(1, "this"), entry(2, "other", { outcome: "went-back" })], standing: { kind: "host", number: 1 } },
    { name: "went back, on the new machine", entries: [entry(2, "this", { outcome: "went-back" })], standing: { kind: "went-back" } },
    { name: "fault", entries: [entry(3, "this")], fault, standing: { kind: "fault", machine: "other", number: 3 } },
    { name: "fault, newer yes still open", entries: [entry(4, "this", { outcome: "open" })], fault, standing: { kind: "fault", machine: "other", number: 3 } },
    { name: "fault, newer yes for the other machine", entries: [entry(4, "other")], fault, standing: { kind: "fault", machine: "other", number: 3 } },
    { name: "fault, newer yes started here", entries: [entry(4, "this", { outcome: "started" })], fault, standing: { kind: "host", number: 4 } },
    { name: "fault, newer yes for this machine", entries: [entry(4, "this")], fault, standing: { kind: "host", number: 4 } },
  ];
  for (const row of rows) {
    const { environment, recordPath, faultPath, save } = await machine(context);
    if (row.entries !== undefined) await save(recordPath, { version: 1, entries: row.entries });
    if (row.fault !== undefined) await save(faultPath, row.fault);
    assert.partialDeepStrictEqual(await readHostStanding(environment, "this"), row.standing, row.name);
  }
});

void test("an entry decides what a gateway machine runs, and no entry changes nothing", async (context) => {
  const gateways = (number: number, name: string, previousMachine: string, outcome: HostRecordEntry["outcome"]) =>
    entry(number, name, { role: "gateways", previousMachine, outcome });
  const rows: ReadonlyArray<Readonly<{ name: string; entries: HostRecordEntry[]; standing: object }>> = [
    { name: "only a host entry", entries: [entry(1, "other")], standing: { kind: "no-entry" } },
    { name: "open, on the old machine", entries: [gateways(2, "other", "this", "open")], standing: { kind: "serves" } },
    { name: "started, on the old machine", entries: [gateways(2, "other", "this", "started")], standing: { kind: "serves" } },
    { name: "done, on the old machine", entries: [gateways(2, "other", "this", "done")], standing: { kind: "closed", machine: "other", number: 2 } },
    { name: "open, on the new machine", entries: [gateways(2, "this", "other", "open")], standing: { kind: "relay-check" } },
    { name: "started, on the new machine", entries: [gateways(2, "this", "other", "started")], standing: { kind: "serves" } },
    { name: "open, on a third machine", entries: [gateways(2, "new", "old", "open")], standing: { kind: "closed", machine: "old", number: 2 } },
    { name: "went back, on the old machine", entries: [gateways(2, "other", "this", "went-back")], standing: { kind: "serves" } },
    { name: "went back, on the new machine", entries: [gateways(2, "this", "other", "went-back")], standing: { kind: "closed", machine: "other", number: 2 } },
    { name: "went back to an earlier entry", entries: [gateways(2, "other", "this", "done"), gateways(3, "this", "other", "went-back")],
      standing: { kind: "closed", machine: "other", number: 3 } },
  ];
  for (const row of rows) {
    const { environment, recordPath, save } = await machine(context);
    await save(recordPath, { version: 1, entries: row.entries });
    assert.partialDeepStrictEqual(await readGatewayStanding(environment, "this"), row.standing, row.name);
  }
});

void test("the host's numbered word for another machine holds until the record has that move", async (context) => {
  const { environment, recordPath, gatewayFaultPath, save } = await machine(context);
  const gateways = (number: number, name: string) => entry(number, name, { role: "gateways" });
  assert.equal(await noteAnnouncedGateways({ machine: "this", number: 4 }, "this", environment), "agrees");
  await assert.rejects(readFile(gatewayFaultPath), { code: "ENOENT" });
  assert.equal(await noteAnnouncedGateways({ machine: "other", number: 2 }, "this", environment), "stops");
  assert.partialDeepStrictEqual(await readGatewayStanding(environment, "this"), { kind: "closed", machine: "other", number: 2 });
  await save(recordPath, { version: 1, entries: [gateways(3, "this")] });
  assert.deepEqual(await readGatewayStanding(environment, "this"), { kind: "serves" });
  assert.equal(await noteAnnouncedGateways({ machine: "other", number: 2 }, "this", environment), "lower");
  assert.equal(await noteAnnouncedGateways({ machine: "other", number: 3 }, "this", environment), "stops");
  assert.partialDeepStrictEqual(await readGatewayStanding(environment, "this"), { kind: "closed", machine: "other" });
});

void test("the host's word stops an old machine whose record never saw its move end", async (context) => {
  for (const outcome of ["open", "started"] as const) {
    const { environment, recordPath, save } = await machine(context);
    await save(recordPath, { version: 1, entries: [entry(2, "new", { role: "gateways", previousMachine: "this", outcome })] });
    assert.deepEqual(await readGatewayStanding(environment, "this"), { kind: "serves" }, `${outcome}, nothing heard`);
    assert.equal(await noteAnnouncedGateways({ machine: "new", number: 2 }, "this", environment), "stops", outcome);
    assert.partialDeepStrictEqual(await readGatewayStanding(environment, "this"), { kind: "closed", machine: "new" }, outcome);
  }
});

void test("a damaged stop file only adds a stop, so a record that says no still closes", async (context) => {
  const { environment, recordPath, gatewayFaultPath, save } = await machine(context);
  await save(gatewayFaultPath, "");
  for (const [name, expected] of [["other", "closed"], ["this", "unreadable"]] as const) {
    await save(recordPath, { version: 1, entries: [entry(2, name, { role: "gateways" })] });
    assert.equal((await readGatewayStanding(environment, "this")).kind, expected, name);
  }
});

void test("the gateways' machine is announced with its number only once a move to it has started", async (context) => {
  const gateways = (number: number, name: string, rest: Partial<HostRecordEntry> = {}) => entry(number, name, { role: "gateways", ...rest });
  const rows: ReadonlyArray<Readonly<{ name: string; entries?: HostRecordEntry[]; announced: object | undefined }>> = [
    { name: "no file", announced: undefined },
    { name: "only a host entry", entries: [entry(4, "this")], announced: undefined },
    { name: "done", entries: [gateways(2, "old")], announced: { role: "gateways", number: 2, machine: "old" } },
    { name: "open", entries: [gateways(2, "old"), gateways(3, "new", { outcome: "open" })], announced: { role: "gateways", number: 2, machine: "old" } },
    { name: "open, with no earlier entry", entries: [gateways(1, "new", { outcome: "open" })], announced: undefined },
    { name: "started", entries: [gateways(2, "old"), gateways(3, "new", { outcome: "started" })], announced: { role: "gateways", number: 3, machine: "new" } },
    { name: "went back", entries: [gateways(2, "old"), gateways(3, "new", { outcome: "went-back" })], announced: { role: "gateways", number: 2, machine: "old" } },
  ];
  for (const row of rows) {
    const { environment, recordPath, save } = await machine(context);
    if (row.entries !== undefined) await save(recordPath, { version: 1, entries: row.entries });
    assert.deepEqual(await readAnnouncedRole("gateways", environment), row.announced, row.name);
  }
});

void test("a record or fault that cannot be read is an error, never a missing record", async (context) => {
  const damaged: ReadonlyArray<Readonly<{ name: string; record?: unknown; fault?: unknown; mode?: number }>> = [
    { name: "empty", record: "" },
    { name: "unknown key", record: { version: 1, entries: [], extra: true } },
    { name: "repeated number", record: { version: 1, entries: [entry(2, "this"), entry(2, "this")] } },
    { name: "an open entry before a later one", record: { version: 1, entries: [entry(1, "this", { outcome: "open" }), entry(2, "this")] } },
    { name: "damaged fault", record: { version: 1, entries: [entry(1, "this")] }, fault: "{" },
    ...process.platform === "win32" ? [] : [{ name: "open to other accounts", record: { version: 1, entries: [entry(1, "this")] }, mode: 0o644 }],
  ];
  for (const row of damaged) {
    const { environment, recordPath, faultPath, save } = await machine(context);
    await save(recordPath, row.record, row.mode);
    if (row.fault !== undefined) await save(faultPath, row.fault);
    const path = row.fault === undefined ? recordPath : faultPath;
    assert.partialDeepStrictEqual(await readHostStanding(environment, "this"), { kind: "unreadable", path }, row.name);
    await assert.rejects(recordFirstHost("this", environment), Error, row.name);
    if (row.fault !== undefined) continue;
    const before = await readFile(recordPath, "utf8");
    await assert.rejects(recordOpenMove(MOVE, environment), { path: recordPath }, row.name);
    await assert.rejects(recordMoveOutcome({ role: "host", number: 1 }, "started", environment), { path: recordPath }, row.name);
    assert.equal(await readFile(recordPath, "utf8"), before, row.name);
  }
});

void test("setup writes entry 1 once and keeps every entry already there", async (context) => {
  const { environment, recordPath, save } = await machine(context);
  const gateways = entry(1, "other", { role: "gateways" });
  await save(recordPath, { version: 1, entries: [gateways] });
  await recordFirstHost("this", environment);
  const written = await readFile(recordPath, "utf8");
  const [kept, first] = (JSON.parse(written) as { entries: HostRecordEntry[] }).entries;
  assert.deepEqual(kept, gateways);
  assert.partialDeepStrictEqual(first, { role: "host", number: 1, machine: "this", previousMachine: null, how: "setup", outcome: "done" });
  await recordFirstHost("this", environment);
  assert.equal(await readFile(recordPath, "utf8"), written);
  await assert.rejects(recordFirstHost("renamed", environment), { message: "this is host (number 1)." });
});

void test("a home folder behind a link is read, and a linked state folder is not", async (context) => {
  const { environment, recordPath, save } = await machine(context);
  await save(recordPath, { version: 1, entries: [entry(1, "this")] });
  const linkedHome = `${environment.HOME}-link`;
  await symlink(environment.HOME, linkedHome, "junction");
  context.after(() => rm(linkedHome, { force: true }));
  assert.deepEqual(await readHostStanding({ HOME: linkedHome }, "this"), { kind: "host", number: 1, at: AT });
  const folder = join(environment.HOME, ".local", "state", "cairn");
  await rename(folder, `${folder}-moved`);
  await symlink(`${folder}-moved`, folder, "junction");
  assert.partialDeepStrictEqual(await readHostStanding(environment, "this"), { kind: "unreadable", path: recordPath });
});

void test("without a given name the Cairn config names this machine, and the stopped sentence names what a person needs", async (context) => {
  const { environment, recordPath, faultPath, configPath, save } = await machine(context);
  await save(configPath, { daemon: { nodeId: "this" } });
  await save(recordPath, { version: 1, entries: [entry(3, "this")] });
  assert.equal(await readHostRefusal(environment), undefined);
  const sentence = hostStandingProblem(await writeHostFault("other", 3, environment));
  assert.equal(await readHostRefusal(environment), sentence);
  for (const part of ["other", "number 3", faultPath, "troubleshooting.md#this-machine-stopped-as-host"]) assert.ok(sentence.includes(part), part);
  await writeFile(configPath, "damaged");
  for (const entries of [[], [entry(3, "this")]]) {
    await save(recordPath, { version: 1, entries });
    assert.equal(await readHostRefusal(environment), sentence, "a damaged config does not hide the fault");
  }
});

void test("a yes to a move adds one open entry with the role's next number, and the same entry again changes nothing", async (context) => {
  const host = await machine(context);
  const before = [entry(4, "this"), entry(7, "this", { role: "gateways" })];
  await host.save(host.recordPath, { version: 1, entries: before });
  const opened = await recordOpenMove(MOVE, host.environment);
  assert.partialDeepStrictEqual(opened, { ...MOVE, number: 5, outcome: "open" });
  assert.deepEqual(await entriesIn(host.recordPath), [...before, opened]);
  const copy = { ...MOVE, number: opened.number, at: opened.at };
  const fresh = await machine(context);
  for (const { environment, recordPath } of [host, fresh]) {
    assert.deepEqual(await recordOpenMove(copy, environment), opened);
    await recordMoveOutcome({ role: "host", number: 5 }, "started", environment);
    assert.deepEqual(await recordOpenMove(copy, environment), { ...opened, outcome: "started" });
    assert.deepEqual((await entriesIn(recordPath)).at(-1), { ...opened, outcome: "started" });
  }
});

void test("a repeat without a number returns the running move, another person's yes is refused, and after the end it is a new move", async (context) => {
  for (const end of ["done", "went-back"] as const) {
    const { environment, recordPath } = await machine(context);
    const opened = await recordOpenMove(MOVE, environment);
    assert.deepEqual(await recordOpenMove(MOVE, environment), opened);
    await assert.rejects(recordOpenMove({ ...MOVE, by: "someone" }, environment), { message: "Moving host to other (number 1)." });
    if (end === "done") await recordMoveOutcome(opened, "started", environment);
    assert.deepEqual(await recordOpenMove(MOVE, environment), { ...opened, outcome: end === "done" ? "started" : "open" });
    await recordMoveOutcome(opened, end, environment);
    assert.partialDeepStrictEqual(await recordOpenMove(MOVE, environment), { number: 2, outcome: "open" });
    assert.equal((await entriesIn(recordPath)).length, 2);
  }
});

void test("a yes and an outcome ask for the folder flush, and the first host entry does not", async (context) => {
  const { environment } = await machine(context);
  let flushes = 0;
  const operations = { ...nodeConfigWriteOperations, flushFolder: () => { flushes += 1; return Promise.resolve(); } };
  await recordFirstHost("this", environment, operations);
  assert.equal(flushes, 0);
  const opened = await recordOpenMove(MOVE, environment, operations);
  assert.equal(flushes, 1);
  await recordMoveOutcome(opened, "started", environment, operations);
  assert.equal(flushes, 2);
});

void test("a second move is refused by the running one's name while either role is open or started, and so is a used number", async (context) => {
  const rows: ReadonlyArray<Readonly<{ running: HostRecordEntry; number?: number; refused?: string }>> = [
    { running: entry(2, "third", { outcome: "open" }), refused: "Moving host to third (number 2)." },
    { running: entry(2, "third", { outcome: "started" }), refused: "Moving host to third (number 2)." },
    { running: entry(6, "third", { role: "gateways", outcome: "open" }), refused: "Moving gateways to third (number 6)." },
    { running: entry(6, "third", { role: "gateways", outcome: "started" }), refused: "Moving gateways to third (number 6)." },
    { running: entry(2, "third"), number: 2, refused: "The last host entry is number 2, so number 2 can't be added." },
    { running: entry(2, "third", { outcome: "went-back" }) },
    { running: entry(6, "third", { role: "gateways" }) },
  ];
  for (const { running, number, refused } of rows) {
    const { environment, recordPath, save } = await machine(context);
    await save(recordPath, { version: 1, entries: [entry(1, "this"), running] });
    const move = recordOpenMove({ ...MOVE, ...number === undefined ? {} : { number } }, environment);
    await (refused === undefined ? move : assert.rejects(move, { message: refused }));
    assert.equal((await entriesIn(recordPath)).length, refused === undefined ? 3 : 2, `${running.role} ${running.outcome}`);
  }
});

void test("no move of a role starts while an admitted machine knows a newer yes than this host's record", async (context) => {
  const gateways = (number: number, name: string, rest: Partial<HostRecordEntry> = {}) => entry(number, name, { role: "gateways", ...rest });
  const known = (nodeId: string, number: number, name: string) => ({ nodeId, credentialGeneration: 1, build: "build", roles: [{ role: "gateways", number, machine: name }] });
  const own = [entry(1, "this"), gateways(3, "gw-a")];
  const rows: ReadonlyArray<Readonly<{ name: string; entries?: HostRecordEntry[]; machines?: object[]; refusal?: string }>> = [
    { name: "nothing on either side" },
    { name: "a machine that knows no number", entries: own, machines: [{ nodeId: "one", credentialGeneration: 1, build: "build" }] },
    { name: "lower", entries: own, machines: [known("one", 2, "gw-b")] },
    { name: "equal", entries: own, machines: [known("one", 3, "gw-a")] },
    { name: "higher, and the highest is named", entries: own, machines: [known("one", 4, "gw-b"), known("two", 5, "gw-c"), known("three", 3, "gw-a")],
      refusal: "two knows gw-c for gateways (number 5); this host's record has gw-a (number 3)." },
    { name: "equal for another machine", entries: own, machines: [known("one", 3, "gw-b")],
      refusal: "one knows gw-b for gateways (number 3); this host's record has gw-a (number 3)." },
    { name: "an open yes is not this host's number yet", entries: [...own, gateways(4, "gw-b", { outcome: "open" })], machines: [known("one", 4, "gw-b")],
      refusal: "one knows gw-b for gateways (number 4); this host's record has gw-a (number 3)." },
    { name: "a record without the role", entries: [entry(1, "this")], machines: [known("one", 1, "gw-a")],
      refusal: "one knows gw-a for gateways (number 1); this host's record has no entry." },
    { name: "the operator's entry from the guide, one number higher, for the machine that runs the gateways", entries: [...own, gateways(6, "gw-a", { how: "terminal" })],
      machines: [known("one", 5, "gw-b"), known("two", 4, "gw-c")] },
    { name: "the record has caught up", entries: [...own, gateways(5, "gw-c")], machines: [known("one", 5, "gw-c")] },
  ];
  for (const row of rows) {
    const { environment, recordPath, save } = await machine(context);
    const statePath = resolveFleetStatePath(undefined, environment);
    if (row.entries !== undefined) await save(recordPath, { version: 1, entries: row.entries });
    if (row.machines !== undefined) await save(resolveMachineReportsPath(statePath), { machines: row.machines });
    assert.equal(await readMoveRefusal("gateways", statePath, environment), row.refusal, row.name);
    assert.equal(await readMoveRefusal("host", statePath, environment), undefined, `${row.name}: the other role`);
  }
});

/** What the guide has a person do in host-record.json (troubleshooting.md, "No move can start" and "This machine stopped as host"). */
function followGuide(entries: readonly HostRecordEntry[], role: HostRecordEntry["role"], said: Readonly<{ number: number; previousMachine: string | null }>, machineNow: string): HostRecordEntry[] {
  const last = entries.findLast((one) => one.role === role);
  const settled = entries.map((one) => one === last && (one.outcome === "open" || one.outcome === "started") ? { ...one, outcome: "went-back" as const } : one);
  const number = Math.max(said.number, ...entries.filter((one) => one.role === role).map((one) => one.number)) + 1;
  return [...settled, entry(number, machineNow, { role, previousMachine: said.previousMachine, how: "terminal" })];
}
const RECORD_ENDS: ReadonlyArray<Readonly<{ end: string; last: readonly (readonly [number, string, HostRecordEntry["outcome"]])[]; number: number }>> = [
  { end: "none", last: [], number: 6 },
  { end: "done", last: [[3, "studio", "done"]], number: 6 },
  { end: "open", last: [[3, "studio", "done"], [4, "mini", "open"]], number: 6 },
  { end: "open, with a higher number than the message", last: [[3, "studio", "done"], [7, "mini", "open"]], number: 8 },
  { end: "started", last: [[3, "studio", "done"], [4, "mini", "started"]], number: 6 },
];

void test("the guide's steps end the refusal of a gateways move, whatever the old copy of the record ends with", async (context) => {
  for (const { end, last, number } of RECORD_ENDS) for (const machineNow of ["mini", "studio"]) {
    const { environment, recordPath, save } = await machine(context);
    const statePath = resolveFleetStatePath(undefined, environment);
    const entries = [entry(1, "this"), ...last.map(([count, name, outcome]) => entry(count, name, { role: "gateways", outcome }))];
    if (last.length > 0) await save(recordPath, { version: 1, entries });
    else await recordFirstHost("this", environment);
    await save(resolveMachineReportsPath(statePath), { machines: [{ nodeId: "laptop", credentialGeneration: 1, build: "build", roles: [{ role: "gateways", number: 5, machine: "mini" }] }] });
    const message = await readMoveRefusal("gateways", statePath, environment);
    const [, said, previousMachine = null] = /^laptop knows mini for gateways \(number (\d+)\); this host's record has (?:no entry|(\w+) \(number \d+\))\.$/u.exec(message ?? "") ?? [];
    assert.ok(said, `${end}: ${message}`);

    await save(recordPath, { version: 1, entries: followGuide(entries, "gateways", { number: Number(said), previousMachine }, machineNow) });
    assert.deepEqual(await readHostStanding(environment, "this"), { kind: "host", number: 1, at: AT }, end);
    assert.equal(await readMoveRefusal("gateways", statePath, environment), undefined, end);
    assert.deepEqual(await readAnnouncedRole("gateways", environment), { role: "gateways", number, machine: machineNow }, end);
    const next = await recordOpenMove({ ...MOVE, role: "gateways", machine: "next", previousMachine: machineNow }, environment);
    assert.equal(next.number, number + 1, end);
  }
});

void test("the guide's steps let a stopped host start again, whatever its record ends with", async (context) => {
  for (const { end, last, number } of RECORD_ENDS) {
    const { environment, recordPath, faultPath, save } = await machine(context);
    const entries = last.map(([count, name, outcome]) => entry(count, name, { outcome }));
    await save(faultPath, { version: 1, machine: "other", number: 5, at: AT });
    if (last.length > 0) await save(recordPath, { version: 1, entries });
    assert.notEqual((await readHostStanding(environment, "this")).kind, "host", end);
    await save(recordPath, { version: 1, entries: followGuide(entries, "host", { number: 5, previousMachine: "other" }, "this") });
    assert.deepEqual(await readHostStanding(environment, "this"), { kind: "host", number, at: AT }, end);
    assert.equal((await recordOpenMove(MOVE, environment)).number, number + 1, end);
  }
});

void test("a move is refused with the path while the record or the machine reports can't be read", async (context) => {
  for (const damaged of ["record", "reports"] as const) for (const text of ["{", JSON.stringify({ version: 1, entries: [{}], machines: [{ nodeId: "one", credentialGeneration: 1, build: "build", roles: [{}] }] }),
    JSON.stringify({ version: 1, entries: [{}], machines: [{ nodeId: "one", credentialGeneration: 1, roles: [{ role: "gateways", number: 1, machine: "gw-a" }] }] }),
    JSON.stringify({ version: 1, entries: [{}], machines: [{ nodeId: "one", build: "build", roles: [{ role: "gateways", number: 1, machine: "gw-a" }] }] })]) {
    const { environment, recordPath, save } = await machine(context);
    const statePath = resolveFleetStatePath(undefined, environment);
    const path = damaged === "record" ? recordPath : resolveMachineReportsPath(statePath);
    await save(path, text);
    assert.ok((await readMoveRefusal("gateways", statePath, environment))?.startsWith(`Can't read ${path}: `), `${damaged} ${text}`);
  }
});

void test("an outcome changes only from open to started or went-back and from started to done", async (context) => {
  const outcomes = ["open", "started", "done", "went-back"] as const;
  const allowed = ["open to started", "open to went-back", "started to done"];
  for (const from of outcomes) for (const to of ["started", "done", "went-back"] as const) {
    const { environment, recordPath, save } = await machine(context);
    const other = entry(2, "other", { role: "gateways" });
    const before = entry(2, "other", { outcome: from, ...from === "open" && { receiverKey: "c".repeat(64) } });
    await save(recordPath, { version: 1, entries: [entry(1, "this"), other, before] });
    const change = recordMoveOutcome({ role: "host", number: 2 }, to, environment);
    const name = `${from} to ${to}`;
    const changes = from === to || allowed.includes(name);
    await (changes ? change : assert.rejects(change, { message: `The host move 2 is ${from}, so it can't become ${to}.` }, name));
    assert.deepEqual(await entriesIn(recordPath), [entry(1, "this"), other, changes ? entry(2, "other", { outcome: to }) : before], name);
  }
  const { environment, recordPath, save } = await machine(context);
  await assert.rejects(recordMoveOutcome({ role: "host", number: 1 }, "started", environment), { message: "No host entry has number 1." });
  await save(recordPath, { version: 1, entries: [entry(1, "other", { outcome: "open" })] });
  await assert.rejects(recordMoveOutcome({ role: "gateways", number: 1 }, "started", environment), { message: "No gateways entry has number 1." });

  const original = entry(1, "other", { outcome: "open" });
  const replacement = { ...original, at: new Date(Date.parse(original.at) + 1_000).toISOString() };
  await save(recordPath, { version: 1, entries: [replacement] });
  await recordMoveOutcome(original, "went-back", environment);
  assert.deepEqual(await entriesIn(recordPath), [{ ...replacement, outcome: "went-back" }]);
  await save(recordPath, { version: 1, entries: [replacement] });
  const expected = { role: original.role, number: original.number, expectedAt: original.at };
  await assert.rejects(recordMoveOutcome(expected, "went-back", environment), /The host record changed/u);
  assert.deepEqual(await entriesIn(recordPath), [replacement]);
  await recordMoveOutcome({ ...expected, expectedAt: replacement.at }, "went-back", environment);
  const newer = entry(2, "other", { outcome: "open" });
  await save(recordPath, { version: 1, entries: [{ ...replacement, outcome: "went-back" }, newer] });
  await assert.rejects(recordMoveOutcome({ ...expected, expectedAt: replacement.at }, "went-back", environment), /The host record changed/u);
});

void test("a copy takes the host's entries in one write, and one that says anything else is refused as it is", async (context) => {
  const gateways = (number: number, outcome: HostRecordEntry["outcome"], rest: Partial<HostRecordEntry> = {}) => entry(number, "new", { role: "gateways", previousMachine: "old", outcome, ...rest });
  const setup = entry(1, "this", { how: "setup" });
  const host = [setup, gateways(5, "done", { machine: "old", previousMachine: null })];
  const seven = (outcome: HostRecordEntry["outcome"]) => [...host, gateways(7, outcome)];
  const rows: ReadonlyArray<Readonly<{ name: string; copy: HostRecordEntry[]; target: HostRecordEntry[]; role?: "host"; written?: HostRecordEntry[]; refused?: string }>> = [
    { name: "an empty copy gets the moved role only", copy: [], target: seven("open"), written: seven("open").slice(1) },
    { name: "the next host gets both roles", copy: [], target: [...host, entry(2, "new", { outcome: "open" })], role: "host", written: [...host, entry(2, "new", { outcome: "open" })] },
    { name: "the highest number that doesn't fit is named", copy: [gateways(6, "done"), gateways(9, "started", { machine: "third" })], target: seven("open"), refused: "gateways 9 to third is started" },
    { name: "a copy that knows a host gets both roles", copy: [setup], target: seven("open"), written: seven("open") },
    ...([["open", "went-back"], ["open", "started"], ["open", "done"], ["started", "done"], ["done", "done"]] as const).map(([said, decided]) =>
      ({ name: `${said} becomes ${decided}`, copy: seven(said), target: seven(decided), written: seven(decided) })),
    { name: "an old went-back comes with the newer entry", copy: [gateways(6, "open")], target: [...host, gateways(6, "went-back"), gateways(7, "open")], written: [host[1]!, gateways(6, "went-back"), gateways(7, "open")] },
    { name: "a leftover of the other role is settled too", copy: [setup, entry(2, "new", { outcome: "open" })], target: [setup, entry(2, "new", { outcome: "went-back" }), gateways(7, "open")],
      written: [setup, entry(2, "new", { outcome: "went-back" }), gateways(7, "open")] },
    ...([["started", "open"], ["started", "went-back"], ["done", "started"], ["went-back", "started"], ["done", "went-back"]] as const).map(([said, decided]) =>
      ({ name: `${said} never becomes ${decided}`, copy: seven(said), target: seven(decided), refused: `gateways 7 to new is ${said}` })),
    ...[{ machine: "third" }, { previousMachine: "third" }, { at: "2027-01-10T18:30:00.000Z" }].map((other) =>
      ({ name: `the number for another move: ${Object.keys(other).join("")}`, copy: [gateways(7, "open", other)], target: seven("done"), refused: `gateways 7 to ${other.machine ?? "new"} is open` })),
    // The border of the guide's way: only a higher "done" that isn't this move's own is a person's word.
    { name: "an unknown entry below a done one", copy: [gateways(4, "done"), gateways(6, "started")], target: [...host, gateways(8, "done"), gateways(7, "open", { number: 9 })], written: [host[1]!, gateways(8, "done"), gateways(9, "open")] },
    { name: "an unknown entry below this move's own done", copy: [gateways(6, "done")], target: seven("done"), refused: "gateways 6 to new is done" },
    { name: "an unknown entry below a started one", copy: [gateways(6, "done")], target: [...host, gateways(8, "started"), gateways(7, "open", { number: 9 })], refused: "gateways 6 to new is done" },
    { name: "an unknown entry above the done one", copy: [gateways(6, "done")], target: seven("open"), refused: "gateways 6 to new is done" },
    { name: "a done entry of the other role", copy: [gateways(6, "done")], target: [entry(8, "this"), gateways(7, "open")], refused: "gateways 6 to new is done" },
  ];
  for (const { name, copy, target, role = "gateways", written, refused } of rows) {
    const { environment, recordPath, save } = await machine(context);
    if (copy.length > 0) await save(recordPath, { version: 1, entries: copy });
    const move = { role, number: target.at(-1)!.number } as const;
    if (refused === undefined) await saveRecordCopy(target, move, environment);
    else await assert.rejects(saveRecordCopy(target, move, environment), { message: `its record says ${refused}, which doesn't fit the host's.` }, name);
    assert.deepEqual(await entriesIn(recordPath), written ?? copy, name);
  }
});

void test("a record that does not read back as written is an error", async (context) => {
  const { environment, recordPath, save } = await machine(context);
  await save(recordPath, { version: 1, entries: [entry(1, "this"), entry(2, "other", { outcome: "open" })] });
  const lost = { ...nodeConfigWriteOperations, commitReplacing: (temporaryPath: string) => rm(temporaryPath) };
  await assert.rejects(recordMoveOutcome({ role: "host", number: 2 }, "started", environment, lost), { message: `${recordPath} did not read back as written.` });
});

void test("a yes and an outcome repeated after an unconfirmed write flush again, and succeed only once the flush does", async (context) => {
  const { environment, recordPath } = await machine(context);
  await recordFirstHost("this", environment);
  let flushes = 0;
  const failing = { ...nodeConfigWriteOperations, flushFolder: () => { flushes += 1; return Promise.reject(new Error("input/output error")); } };
  const working = { ...nodeConfigWriteOperations, flushFolder: () => { flushes += 1; return Promise.resolve(); } };
  for (const [name, write] of [
    ["yes", (operations: typeof working) => recordOpenMove(MOVE, environment, operations)],
    ["outcome", (operations: typeof working) => recordMoveOutcome({ role: "host", number: 2 }, "started", environment, operations)],
  ] as const) {
    flushes = 0;
    await assert.rejects(write(failing), { outcome: "unconfirmed" }, name);
    const written = await readFile(recordPath, "utf8");
    await assert.rejects(write(failing), { outcome: "unconfirmed" }, `${name} repeated`);
    await write(working);
    assert.equal(flushes, 3, name);
    assert.equal(await readFile(recordPath, "utf8"), written, name);
  }
});

void test("a move the record could not be read with is refused before anything is written", async (context) => {
  const { environment, recordPath, save } = await machine(context);
  const before = { version: 1, entries: [entry(1, "this")] };
  await save(recordPath, before);
  for (const wrong of [{ by: "" }, { machine: "" }, { at: "yesterday" }]) {
    await assert.rejects(recordOpenMove({ ...MOVE, ...wrong }, environment), /^Error: This entry can't be recorded: (?:by|machine|at): /u, JSON.stringify(wrong));
    assert.deepEqual(JSON.parse(await readFile(recordPath, "utf8")), before, JSON.stringify(wrong));
  }
});

void test("gateway writes are paused while a gateways move is open or started, on any machine of it, and after an unreadable record", async (context) => {
  const move = (machineName: string, outcome: HostRecordEntry["outcome"]) => entry(1, machineName, { role: "gateways", previousMachine: "old", outcome });
  const rows: ReadonlyArray<Readonly<{ name: string; entries?: HostRecordEntry[]; paused: boolean }>> = [
    { name: "no file", paused: false },
    { name: "an open host move", entries: [entry(1, "other", { outcome: "open" })], paused: false },
    { name: "open", entries: [move("new", "open")], paused: true },
    { name: "started, on the new machine", entries: [move("this", "started")], paused: true },
    { name: "done", entries: [move("new", "done")], paused: false },
    { name: "went back", entries: [move("new", "went-back")], paused: false },
    { name: "a newer host entry does not end it", entries: [move("new", "started"), entry(1, "this")], paused: true },
  ];
  for (const row of rows) {
    const { environment, recordPath, save } = await machine(context);
    if (row.entries !== undefined) await save(recordPath, { version: 1, entries: row.entries });
    assert.equal(await readGatewayWritesPaused(environment), row.paused, row.name);
  }
  const { environment, recordPath, save } = await machine(context);
  await save(recordPath, "{");
  const reported: Error[] = [];
  assert.equal(await readGatewayWritesPaused(environment, (error) => reported.push(error)), "unread");
  assert.equal(reported.length, 1);
});

void test("readOwnerOnlyText rejects a file replaced with an id differing only past MAX_SAFE_INTEGER", async (context) => {
  const firstId = 6917529027654773621n;
  const secondId = 6917529027654773622n;
  const { recordPath, save } = await machine(context);
  await save(recordPath, "secret");
  const nativeLstat = fsPromises.lstat;
  const nativeOpen = fsPromises.open;
  context.mock.method(fsPromises, "lstat", async (...args: Parameters<typeof nativeLstat>) => {
    const info = await nativeLstat(...args);
    if (args[0] !== recordPath) return info;
    return Object.assign(info, { ino: typeof info.ino === "bigint" ? firstId : Number(firstId) });
  });
  context.mock.method(fsPromises, "open", async (...args: Parameters<typeof nativeOpen>) => {
    const file = await nativeOpen(...args);
    if (args[0] !== recordPath) return file;
    const readStat = file.stat.bind(file);
    file.stat = ((options?: Parameters<typeof file.stat>[0]) =>
      readStat(options).then((info) => Object.assign(info, { ino: typeof info.ino === "bigint" ? secondId : Number(secondId) }))) as typeof file.stat;
    return file;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await readOwnerOnlyText(recordPath), { kind: "unreadable" });
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

void test("readOwnerOnlyText rejects a file whose mtime or ctime differs only below one millisecond", async (context) => {
  const { recordPath, save } = await machine(context);
  await save(recordPath, "secret");
  const nativeLstat = fsPromises.lstat;
  const nativeOpen = fsPromises.open;
  const baseMs = 1_700_000_000_000n;
  const baseNs = baseMs * 1_000_000n;
  context.mock.method(fsPromises, "lstat", async (...args: Parameters<typeof nativeLstat>) => {
    const info = await nativeLstat(...args);
    if (args[0] !== recordPath) return info;
    return Object.assign(info, { mtimeMs: baseMs, ctimeMs: baseMs, mtimeNs: baseNs, ctimeNs: baseNs });
  });
  context.mock.method(fsPromises, "open", async (...args: Parameters<typeof nativeOpen>) => {
    const file = await nativeOpen(...args);
    if (args[0] !== recordPath) return file;
    const readStat = file.stat.bind(file);
    file.stat = ((options?: Parameters<typeof file.stat>[0]) =>
      readStat(options).then((info) => Object.assign(info, { mtimeMs: baseMs, ctimeMs: baseMs, mtimeNs: baseNs + 500_000n, ctimeNs: baseNs + 500_000n }))) as typeof file.stat;
    return file;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await readOwnerOnlyText(recordPath), { kind: "unreadable" });
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
