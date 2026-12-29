/*
 * CAI-2142: the key descriptor parser takes each entry's raw type code, flags byte, SID and mask
 * exactly as the reader framed them. A field that is missing or of the wrong shape makes the whole
 * descriptor unreadable; nothing is defaulted, so no entry can be read as a plain allow by accident.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { readWindowsFileDescriptor } from "../src/windows-key-acl.ts";

const USER_SID = "S-1-5-21-1-2-3-1001";
const fixturePath = "C:\\scratch\\gateway-client-key";
const PLAIN_ENTRY = { type: 0, flags: 0, sid: USER_SID, mask: 0x12_0089 };

function answer(entries: readonly unknown[], label: unknown = "none"): { exitCode: number; stdout: string; stderr: string } {
  const framed = { status: "read", reparse: false, directory: false, readable: true, openFailure: "", daclPresent: true, daclNull: false, owner: USER_SID, user: USER_SID, groups: ["S-1-1-0"], entries, label };
  return { exitCode: 0, stdout: `cairn-task-result:${JSON.stringify(framed)}\r\n`, stderr: "" };
}

const readDescriptor = (run: ReturnType<typeof answer>) => readWindowsFileDescriptor(fixturePath, () => Promise.resolve(run));

void test("an entry with every raw field reads as those exact values", async () => {
  const reading = await readDescriptor(answer([PLAIN_ENTRY, { type: 0x9, flags: 0x19, sid: USER_SID, mask: 0xffff_ffff }, { type: 0xff, flags: 0xff, sid: "", mask: 0 }]));
  assert.equal(reading.kind, "read");
  assert.deepEqual(reading.kind === "read" ? reading.descriptor.entries : [], [
    { type: 0, flags: 0, sid: USER_SID, mask: 0x12_0089 },
    { type: 0x9, flags: 0x19, sid: USER_SID, mask: 0xffff_ffff },
    { type: 0xff, flags: 0xff, sid: "", mask: 0 },
  ]);
});

void test("a missing or malformed type code, flags byte, SID or mask makes the descriptor unreadable, never a default", async () => {
  const without = (field: keyof typeof PLAIN_ENTRY): Record<string, unknown> => Object.fromEntries(Object.entries(PLAIN_ENTRY).filter(([name]) => name !== field));
  const malformed: ReadonlyArray<readonly [string, unknown]> = [
    ["no type code", without("type")],
    ["a type code as text", { ...PLAIN_ENTRY, type: "0" }],
    ["a type code as null", { ...PLAIN_ENTRY, type: null }],
    ["a type code past one byte", { ...PLAIN_ENTRY, type: 0x100 }],
    ["a negative type code", { ...PLAIN_ENTRY, type: -1 }],
    ["a fractional type code", { ...PLAIN_ENTRY, type: 0.5 }],
    ["no flags", without("flags")],
    ["flags as text", { ...PLAIN_ENTRY, flags: "0" }],
    ["flags as null", { ...PLAIN_ENTRY, flags: null }],
    ["flags past one byte", { ...PLAIN_ENTRY, flags: 0x100 }],
    ["no SID", without("sid")],
    ["no mask", without("mask")],
    ["a mask as text", { ...PLAIN_ENTRY, mask: "1179785" }],
    ["a negative mask", { ...PLAIN_ENTRY, mask: -1 }],
    ["a mask past 32 bits", { ...PLAIN_ENTRY, mask: 2 ** 32 }],
    ["the earlier classified shape", { kind: "allow", type: "AccessAllowed", sid: USER_SID, inherited: false, inheritOnly: false, mask: 0x12_0089 }],
    ["a bare number", 0],
  ];
  for (const [what, entry] of malformed) {
    const reading = await readDescriptor(answer([PLAIN_ENTRY, entry]));
    assert.equal(reading.kind, "unreadable", what);
  }
});

void test("the label reads as no entries for \"none\" and as its raw entries otherwise; anything else makes the descriptor unreadable", async () => {
  const high = { type: 0x11, flags: 0, sid: "S-1-16-12288", mask: 0x2 };
  const none = await readDescriptor(answer([PLAIN_ENTRY]));
  assert.deepEqual(none.kind === "read" ? none.descriptor.label : "unreadable", []);
  const labelled = await readDescriptor(answer([PLAIN_ENTRY], [high]));
  assert.deepEqual(labelled.kind === "read" ? labelled.descriptor.label : "unreadable", [{ type: 0x11, flags: 0, sid: "S-1-16-12288", mask: 0x2 }]);
  const malformed: ReadonlyArray<readonly [string, unknown]> = [
    ["no label field", undefined],
    ["null", null],
    ["an empty list", []],
    ["another word", "absent"],
    ["a bare entry, not a list", high],
    ["an entry with no type code", [{ flags: 0, sid: "S-1-16-12288", mask: 0x2 }]],
    ["an entry with its mask as text", [{ ...high, mask: "2" }]],
  ];
  for (const [what, label] of malformed) {
    const framed = JSON.parse(answer([PLAIN_ENTRY], label).stdout.slice("cairn-task-result:".length)) as Record<string, unknown>;
    if (label === undefined) delete framed.label;
    const reading = await readDescriptor({ exitCode: 0, stdout: `cairn-task-result:${JSON.stringify(framed)}\r\n`, stderr: "" });
    assert.equal(reading.kind, "unreadable", what);
  }
});

void test("elevation reads only as a boolean the reader sent; absent stays absent and any other shape makes the descriptor unreadable", async () => {
  const withElevated = async (elevated: unknown) => {
    const framed = JSON.parse(answer([PLAIN_ENTRY]).stdout.slice("cairn-task-result:".length)) as Record<string, unknown>;
    framed.elevated = elevated;
    return await readDescriptor({ exitCode: 0, stdout: `cairn-task-result:${JSON.stringify(framed)}\r\n`, stderr: "" });
  };
  const elevated = await withElevated(true);
  assert.equal(elevated.kind === "read" ? elevated.descriptor.elevated : "unreadable", true);
  const absent = await readDescriptor(answer([PLAIN_ENTRY]));
  assert.equal(absent.kind === "read" && "elevated" in absent.descriptor, false);
  for (const shape of ["true", 1, null]) assert.equal((await withElevated(shape)).kind, "unreadable", JSON.stringify(shape));
});

void test("the key descriptor script reads elevation from this process's token", async () => {
  let script = "";
  await readWindowsFileDescriptor(fixturePath, (_executable, argumentsList) => {
    script = readFileSync(argumentsList.at(-1)!, "utf8");
    return Promise.resolve(answer([PLAIN_ENTRY]));
  });
  assert.ok(script.includes("elevated = [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))"));
});
