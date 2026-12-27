import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { MachineReports } from "../src/machine-reports.ts";

const NODE = "member-a";

function world(context: TestContext, file = "reports.json") {
  const root = mkdtempSync(join(tmpdir(), "machine-reports-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, file);
  const admitted = new Map([[NODE, 1]]);
  const diagnostics: string[] = [];
  const open = () => new MachineReports({ path, admittedGeneration: (nodeId) => admitted.get(nodeId), onDiagnostic: (line) => diagnostics.push(line) });
  return { root, path, admitted, diagnostics, open };
}

void test("a hello without a system keeps the saved one, and the build follows the newest hello", async (context) => {
  const { open, diagnostics } = world(context);
  const reports = open();
  assert.equal(reports.read(NODE), undefined);
  reports.record(NODE, 1, { build: "build-1" });
  assert.deepEqual(reports.read(NODE), { build: "build-1" }, "a machine that reports no system has none");
  reports.record(NODE, 1, { os: "linux", build: "build-1" });
  reports.record(NODE, 1, { build: "not-reported" });
  await reports.written();
  assert.deepEqual(open().read(NODE), { os: "linux", build: "not-reported" });
  assert.deepEqual(diagnostics, []);
});

void test("a machine admitted under a new credential, or removed, keeps nothing of the old one", async (context) => {
  const { open, admitted, path } = world(context);
  const reports = open();
  reports.record(NODE, 1, { os: "darwin", build: "build-1" });
  admitted.set(NODE, 2);
  assert.equal(reports.read(NODE), undefined);
  reports.record(NODE, 2, { build: "build-2" });
  reports.record(NODE, 1, { os: "darwin", build: "late" });
  assert.deepEqual(reports.read(NODE), { build: "build-2" });
  admitted.delete(NODE);
  reports.keepAdmitted();
  await reports.written();
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { machines: [] });
});

void test("a file that could not be read is never written over, and its rows join what was reported since", async (context) => {
  const { open, path, admitted, diagnostics } = world(context);
  for (const nodeId of ["offline", "rejoined", "removed"]) admitted.set(nodeId, 1);
  const before = open();
  for (const nodeId of [NODE, "offline", "rejoined", "removed"]) before.record(nodeId, 1, { os: "linux", build: "build-1" });
  await before.written();
  // A folder in the file's place fails the read on every system.
  renameSync(path, `${path}.aside`);
  mkdirSync(path);
  const reports = open();
  assert.match(diagnostics.join("\n"), /could not be read/u);
  admitted.set("rejoined", 2);
  admitted.delete("removed");
  reports.record(NODE, 1, { build: "build-2" });
  reports.record("rejoined", 2, { build: "build-2" });
  await reports.written();
  assert.match(diagnostics.at(-1)!, /could not be saved/u);
  assert.deepEqual(reports.read(NODE), { build: "build-2" });

  rmSync(path, { recursive: true });
  renameSync(`${path}.aside`, path);
  reports.record(NODE, 1, { build: "build-2" });
  await reports.written();
  const { machines } = JSON.parse(readFileSync(path, "utf8")) as { machines: { nodeId: string }[] };
  assert.deepEqual(Object.fromEntries(machines.map(({ nodeId, ...row }) => [nodeId, row])), {
    [NODE]: { credentialGeneration: 1, os: "linux", build: "build-2" },
    rejoined: { credentialGeneration: 2, build: "build-2" },
    offline: { credentialGeneration: 1, os: "linux", build: "build-1" },
  });
});

void test("a file without valid content is reported, and the next hello saves the machine again", async (context) => {
  for (const text of ["", "{", "[]", JSON.stringify({ machines: [{ nodeId: NODE }] })]) {
    const { open, path, diagnostics } = world(context);
    writeFileSync(path, text);
    const reports = open();
    assert.equal(reports.read(NODE), undefined, text);
    assert.equal(diagnostics.length, 1, text);
    assert.match(diagnostics[0]!, /are not valid/u);
    reports.record(NODE, 1, { os: "win32", build: "build-1" });
    await reports.written();
    assert.deepEqual(open().read(NODE), { os: "win32", build: "build-1" }, text);
  }
});

void test("a failed save is reported, keeps the value and is repeated by the same hello", async (context) => {
  const { root, open, diagnostics } = world(context, join("state", "reports.json"));
  const blocker = join(root, "state");
  const reports = open();
  // A file where the folder belongs fails the write on every system.
  writeFileSync(blocker, "");
  reports.record(NODE, 1, { os: "linux", build: "build-1" });
  await reports.written();
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]!, /could not be saved/u);
  assert.deepEqual(reports.read(NODE), { os: "linux", build: "build-1" });
  rmSync(blocker);
  reports.record(NODE, 1, { os: "linux", build: "build-1" });
  await reports.written();
  assert.deepEqual(open().read(NODE), { os: "linux", build: "build-1" });
});

void test("a machine's highest number for each role outlives lower reports, a new hello, a failed save and a restart, but not its removal", async (context) => {
  const { root, open, admitted, path } = world(context, join("state", "reports.json"));
  const roles = (number: number | undefined, machine: string) => [{ role: "gateways" as const, machine, ...(number === undefined ? {} : { number }) }];
  const stored = async (reports: MachineReports): Promise<unknown> => {
    await reports.written();
    return (JSON.parse(readFileSync(path, "utf8")) as { machines: { roles?: unknown }[] }).machines.map((row) => row.roles);
  };
  const reports = open();
  assert.equal(reports.recordRoles(NODE, roles(2, "gw-a")), false, "a machine without a hello has no row yet");
  reports.record(NODE, 1, { build: "build-1" });
  assert.equal(reports.recordRoles(NODE, roles(undefined, "gw-a")), false);
  assert.deepEqual(await stored(reports), [undefined]);
  assert.equal(reports.recordRoles(NODE, roles(2, "gw-a")), true);
  assert.equal(reports.recordRoles(NODE, roles(5, "gw-b")), true);
  for (const report of [roles(5, "gw-b"), roles(3, "gw-a")]) assert.equal(reports.recordRoles(NODE, report), false);
  reports.record(NODE, 1, { build: "build-2" });
  assert.deepEqual(await stored(reports), [roles(5, "gw-b")]);

  const restarted = open();
  assert.equal(restarted.recordRoles(NODE, roles(4, "gw-a")), false, "the number did not survive the restart");
  renameSync(join(root, "state"), join(root, "aside"));
  writeFileSync(join(root, "state"), "");
  assert.equal(restarted.recordRoles(NODE, roles(6, "gw-c")), true);
  await restarted.written();
  rmSync(join(root, "state"));
  renameSync(join(root, "aside"), join(root, "state"));
  assert.deepEqual(await stored(restarted), [roles(5, "gw-b")], "the save did not fail");
  assert.equal(restarted.recordRoles(NODE, roles(6, "gw-c")), true, "the same report repeats a failed save");
  assert.deepEqual(await stored(restarted), [roles(6, "gw-c")]);

  admitted.set(NODE, 2);
  assert.equal(restarted.recordRoles(NODE, roles(7, "gw-a")), false);
  restarted.keepAdmitted();
  assert.deepEqual(await stored(restarted), []);
});
