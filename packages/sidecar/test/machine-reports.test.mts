import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  reports.record(NODE, 1, { os: "darwin", build: "late" });
  reports.record(NODE, 2, { build: "build-2" });
  assert.deepEqual(reports.read(NODE), { build: "build-2" });
  admitted.delete(NODE);
  reports.keepAdmitted();
  await reports.written();
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { machines: [] });
});

void test("an unreadable file is reported, and the next hello saves the machine again", async (context) => {
  for (const text of ["", "{", "[]", JSON.stringify({ machines: [{ nodeId: NODE }] })]) {
    const { open, path, diagnostics } = world(context);
    writeFileSync(path, text);
    const reports = open();
    assert.equal(reports.read(NODE), undefined, text);
    assert.equal(diagnostics.length, 1, text);
    assert.match(diagnostics[0]!, /could not be read/u);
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
