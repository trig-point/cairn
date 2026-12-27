import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { hostStandingProblem, readAnnouncedRole, readHostRefusal, readHostStanding, recordFirstHost, resolveHostRecordPaths, writeHostFault, type HostRecordEntry } from "../src/host-record.ts";

const AT = "2027-01-15T18:30:00.000Z";
const entry = (number: number, machine: string, rest: Partial<HostRecordEntry> = {}): HostRecordEntry =>
  ({ role: "host", number, machine, previousMachine: null, at: AT, by: "operator", how: "button", outcome: "done", ...rest });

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
  assert.deepEqual(await readHostStanding({ HOME: linkedHome }, "this"), { kind: "host", number: 1 });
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
