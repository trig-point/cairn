import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { windowsToolCommandLine } from "@cairn/host-service";
import { readWindowsJobMarker, readWindowsJobResult, windowsJobFallbackAllowed } from "../src/setup-tool-windows-job.ts";

void test("Windows quoting preserves empty, quoted, trailing-backslash and Unicode arguments and rejects the length boundary", () => {
  const program = "C:\\node.exe";
  for (const [input, expected] of [["", '""'], ["plain", "plain"], ["a b", '"a b"'], ['a"b', '"a\\"b"'],
    ["a b\\", '"a b\\\\"'], ["雪", "雪"], ["tail\\", "tail\\"]]) assert.equal(windowsToolCommandLine(program, [input!]), `${program} ${expected}`);
  assert.throws(() => windowsToolCommandLine(program, ["bad\0argument"]), /NUL/u);
  for (const program of ["node.exe", "C:\\node.cmd", "C:\\node.bat"]) assert.throws(() => windowsToolCommandLine(program, []), /absolute console/u);
  assert.equal(windowsToolCommandLine(program, ["x".repeat(31999 - program.length - 1)]).length, 31999);
  assert.throws(() => windowsToolCommandLine(program, ["x".repeat(32000 - program.length - 1)]), /limit/u);
});

void test("condition 5: absent, invalid and unreadable contained.json are distinct states; fallback only on proven absence after wrapper exit with no cancel, timeout or force", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tool-marker-"));
  const clean = { cancelled: false, timedOut: false, forced: false };
  try {
    const absent = await readWindowsJobMarker(directory);
    assert.deepEqual(absent, { kind: "absent" });
    assert.equal(windowsJobFallbackAllowed(absent, true, clean), true);
    assert.equal(windowsJobFallbackAllowed(absent, false, clean), false);
    for (const field of ["cancelled", "timedOut", "forced"] as const) assert.equal(windowsJobFallbackAllowed(absent, true, { ...clean, [field]: true }), false);
    const path = join(directory, "contained.json");
    const valid = JSON.stringify({ helperPid: 42, birth: "133000000000000000" });
    for (const contents of ["", "{", "null", "{}", '{"helperPid":0,"birth":"1"}', valid.padEnd(4097)]) {
      await writeFile(path, contents);
      const invalid = await readWindowsJobMarker(directory);
      assert.equal(invalid.kind, "invalid");
      assert.equal(windowsJobFallbackAllowed(invalid, true, clean), false);
    }
    await writeFile(path, valid.padEnd(4096));
    const present = await readWindowsJobMarker(directory);
    assert.equal(present.kind, "present");
    assert.equal(windowsJobFallbackAllowed(present, true, clean), false);
    await rm(path); await mkdir(path);
    const unreadable = await readWindowsJobMarker(directory);
    assert.equal(unreadable.kind, "unreadable");
    assert.equal(windowsJobFallbackAllowed(unreadable, true, clean), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

void test("condition 6, reading half: a missing, malformed or oversized result.json, or jobEmpty false, is never read as a confirmed cleanup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tool-result-"));
  try {
    assert.equal((await readWindowsJobResult(directory)).kind, "absent");
    for (const value of ["", "{", JSON.stringify({ helperExit: 0, jobEmpty: true, confirmedMs: 0 }).padEnd(4097), "{}", JSON.stringify({ helperExit: 0, jobEmpty: false, confirmedMs: 0 }),
      JSON.stringify({ helperExit: 0, jobEmpty: true, confirmedMs: 5001 })]) {
      await writeFile(join(directory, "result.json"), value);
      assert.equal((await readWindowsJobResult(directory)).kind, "invalid");
    }
    for (const confirmedMs of [0, 5000]) {
      const value = { helperExit: 0xc0000005, jobEmpty: true, confirmedMs };
      await writeFile(join(directory, "result.json"), JSON.stringify(value));
      assert.deepEqual(await readWindowsJobResult(directory), { kind: "present", value });
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
