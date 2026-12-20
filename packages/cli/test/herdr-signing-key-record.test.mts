import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { updateSigningKeyPartitions } from "../src/herdr-signing/create-identity.ts";
import { parsePublicKeyRecord, readPublicKeyRecord } from "../src/herdr-signing/key-record.ts";
import type { ToolRequest, ToolRunner } from "../src/herdr-signing/mac-tools.ts";

const label = "1234567890abcdef1234567890abcdef12345678";
const record = readFileSync(new URL("./fixtures/herdr-signing/main-mac-private-key.txt", import.meta.url), "utf8");

function plainDump(output: string): string {
  return output.split(/(?=^keychain:)/m).map(item => item.split(/^access:/m)[0]).join("");
}

void test("main-Mac private-key dump selects the numeric application label and its partition entry", () => {
  const parsed = parsePublicKeyRecord(record, label.toUpperCase());
  assert.equal(parsed.applicationLabel, label);
  assert.deepEqual(parsed.partitions, ["teamid:FIXTURE123:"]);
  assert.equal(parsed.raw, record);
  assert.deepEqual(parsePublicKeyRecord(record.replace(label, label.toUpperCase()).replace("0x00000010", "0x00000010"), label).partitions, ["teamid:FIXTURE123:"]);
});

void test("private-key selection refuses absent, ambiguous, malformed and legacy selectors", () => {
  for (const output of ["", record + record, record.replace(label, "ab".repeat(20)), record.replace("class: 0x00000010", "class: 0x0000000E"), record.replace("0x00000006 <blob>", '"klbl"<blob>'), record.replace(label, label + "ab")]) {
    assert.throws(() => parsePublicKeyRecord(output, label), /private-key application label not uniquely identified/);
  }
  for (const invalid of ["", "bad", "ab".repeat(19), "gg".repeat(20)]) assert.throws(() => parsePublicKeyRecord(record, invalid), /invalid application label/);
});

function dumpRunner(plain: string, aclOutputs: readonly string[]): { run: ToolRunner; attempts(): number } {
  let attempts = 0;
  return {
    run: (request) => {
      if (!request.arguments.includes("-a")) return Promise.resolve({ code: 0, stdout: plainDump(plain), stderr: "" });
      const stdout = aclOutputs[attempts++];
      assert.notEqual(stdout, undefined, "unexpected extra ACL dump attempt");
      return Promise.resolve({ code: 0, stdout: stdout!, stderr: "" });
    },
    attempts: () => attempts,
  };
}

void test("short public ACL dump retries immediately and accepts the anchored records", async () => {
  const other = record.replace(label, "ab".repeat(20));
  const plain = record + other;
    const fixture = dumpRunner(plain, [other, plain]);
    assert.deepEqual((await readPublicKeyRecord(fixture.run, "/fixture/login", label)).partitions, ["teamid:FIXTURE123:"]);
    assert.equal(fixture.attempts(), 2);
});

void test("M1 fresh imports match independently computed PKCS#1 DER labels with explicit empty partitions", () => {
  const captured = readFileSync(new URL("./fixtures/herdr-signing/m1-fresh-import-private-keys.txt", import.meta.url), "utf8");
  for (const computedLabel of ["f5c5c7ebea5587b316c10c1f9f0f272676ae4f5d", "b0ef5c924aee467f79e592d92c76b015c635266c"]) {
    const parsed = parsePublicKeyRecord(captured, computedLabel);
    assert.equal(parsed.applicationLabel, computedLabel);
    assert.deepEqual(parsed.partitions, []);
    assert.equal(parsed.partitionEntryPresent, false);
  }
  assert.equal(parsePublicKeyRecord(record, label).partitionEntryPresent, true);
  assert.deepEqual(parsePublicKeyRecord(record.replace("partition_id", "ordinary"), label).partitions, []);
});

void test("M1 login-keychain imports expose the captured apple-tool partition entry", () => {
  const captured = readFileSync(new URL("./fixtures/herdr-signing/m1-login-import-private-keys.txt", import.meta.url), "utf8");
  for (const importedLabel of ["b30ed820ab64c7ef0c83e7c732427703b77735ee", "f826a065d19f4b35b252926aa6cadf934c27ddcc", "f701dd069d2d755c6e687485526199c81dad4ad8"]) {
    const parsed = parsePublicKeyRecord(captured, importedLabel);
    assert.deepEqual(parsed.partitions, ["apple-tool:"]);
    assert.equal(parsed.partitionEntryPresent, true);
  }
});

void test("partition update guards the unique print name and label before using the proven name selector", async () => {
  const before = readFileSync(new URL("./fixtures/herdr-signing/m1-login-import-private-keys.txt", import.meta.url), "utf8");
  const after = readFileSync(new URL("./fixtures/herdr-signing/m1-login-updated-private-keys.txt", import.meta.url), "utf8");
  const selectedLabel = "b30ed820ab64c7ef0c83e7c732427703b77735ee";
  const selectedName = "cairn probe decoy cc8d2b8f899c43ae9ddad85905c4f10f";
  const calls: ToolRequest[] = [];
  let changed = false;
  const run: ToolRunner = (request) => {
    calls.push(request);
    if (request.arguments[0] === "-i") { changed = true; return Promise.resolve({ code: 0, stdout: "", stderr: "" }); }
    const output = changed ? after : before;
    return Promise.resolve({ code: 0, stdout: request.arguments.includes("-a") ? output : plainDump(output), stderr: "" });
  };
  await updateSigningKeyPartitions(run, { hash: "fixture", keychain: "/fixture/login" }, selectedLabel, selectedName, Buffer.from("fixture password"));
  const command = calls.find(request => request.arguments[0] === "-i");
  assert.equal(command?.secret, true);
  assert.deepEqual(command?.arguments, ["-i"]);
  assert.equal(String(command?.input), 'set-key-partition-list -l "' + selectedName + '" -t private -s -S apple-tool:,apple: -k "fixture password" "/fixture/login"\n');
  assert.equal(String(command?.input).includes(" -a "), false);
  assert.deepEqual((await readPublicKeyRecord(run, "/fixture/login", selectedLabel)).partitions, ["apple-tool:", "apple:"]);
  for (const decoyLabel of ["f826a065d19f4b35b252926aa6cadf934c27ddcc", "f701dd069d2d755c6e687485526199c81dad4ad8"]) assert.deepEqual(parsePublicKeyRecord(after, decoyLabel).partitions, parsePublicKeyRecord(before, decoyLabel).partitions);
});

void test("name guard refuses absent, duplicate, mismatched and hex names without updating", async () => {
  const name = "fixture";
  for (const output of [record.replace('0x00000001 <blob>="fixture"', '0x00000001 <blob>="other"'), record + record.replace(label, "ab".repeat(20)), record.replace(label, "ab".repeat(20)), record.replace('0x00000001 <blob>="fixture"', '0x00000001 <blob>=0x66697874757265')]) {
    let updates = 0;
    const run: ToolRunner = (request) => { if (request.arguments[0] === "-i") updates++; return Promise.resolve({ code: 0, stdout: request.arguments.includes("-a") ? output : plainDump(output), stderr: "" }); };
    await assert.rejects(updateSigningKeyPartitions(run, { hash: "fixture", keychain: "/fixture/login" }, label, name, Buffer.from("fixture")), /identity-access-setup-failed.*print name/);
    assert.equal(updates, 0);
  }
});

void test("a truncated same-name private key refuses before any partition update", async () => {
  const plain = record + record.replace(label, "ab".repeat(20));
  const truncated = record + 'keychain: "/fixture/login"\nclass: 0x00000010\n';
  let attempts = 0;
  let updates = 0;
  const run: ToolRunner = (request) => {
    if (request.arguments[0] === "-i") updates++;
    if (request.arguments.includes("-a")) attempts++;
    return Promise.resolve({ code: 0, stdout: request.arguments.includes("-a") ? truncated : plainDump(plain), stderr: "" });
  };
  await assert.rejects(updateSigningKeyPartitions(run, { hash: "fixture", keychain: "/fixture/login" }, label, "fixture", Buffer.from("fixture")), /identity-access-setup-failed public keychain dump incomplete:.*attributes block unavailable/);
  assert.equal(attempts, 3);
  assert.equal(updates, 0);
});
