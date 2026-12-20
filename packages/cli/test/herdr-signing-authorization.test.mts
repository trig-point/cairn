import { signingFixtureTools } from "./helpers/signing-tools.mts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generateSigningIdentity } from "../src/herdr-signing/create-identity.ts";
import { createIdentityQueries } from "../src/herdr-signing/discovery.ts";
import { type ToolRequest, type ToolRunner } from "../src/herdr-signing/mac-tools.ts";

const root = await mkdtemp(join(tmpdir(), "cairn-authorization-"));
const generated = await generateSigningIdentity(signingFixtureTools(), root);
const certificate = await readFile(join(generated.directory, "certificate.pem"), "utf8");
const identity = { hash: generated.hash, keychain: "/fixture/login" };
const captured = readFileSync(new URL("./fixtures/herdr-signing/main-mac-private-key.txt", import.meta.url), "utf8");
const acl = readFileSync(new URL("./fixtures/herdr-signing/run6-selected-acl.txt", import.meta.url), "utf8");
const createdAcl = readFileSync(new URL("./fixtures/herdr-signing/m1-created-acl.txt", import.meta.url), "utf8");
const attributes = captured.split(/^access:/m)[0]!.replace("1234567890abcdef1234567890abcdef12345678", generated.applicationLabel);
const selected = attributes + acl;
const withoutApple = selected.replace("apple-tool:, apple:", "apple-tool:");
generated.transferPassword.fill(0);
await rm(root, { recursive: true });

function fixture() {
  let pem = certificate;
  let dump = selected;
  let code = 0;
  const requests: ToolRequest[] = [];
  const run: ToolRunner = (request) => {
    requests.push(request);
    assert.equal(request.arguments.at(-1), identity.keychain);
    if (request.arguments[0] === "find-certificate") return Promise.resolve({ code, stdout: pem, stderr: "" });
    assert.equal(request.arguments[0], "dump-keychain");
    const stdout = request.arguments.includes("-a") ? dump : dump.split(/(?=^keychain:)/m).map(record => record.split(/^access:/m)[0]).join("");
    return Promise.resolve({ code, stdout, stderr: "" });
  };
  return { queries: createIdentityQueries(run), requests, set(values: { pem?: string; dump?: string; code?: number }) {
    if (values.pem !== undefined) pem = values.pem;
    if (values.dump !== undefined) dump = values.dump;
    if (values.code !== undefined) code = values.code;
  } };
}

void test("production authorization admits the captured M1 creation ACL with reversed entries", async () => {
  assert.equal(createHash("sha256").update(createdAcl).digest("hex"), "57a7f873f39bdbd831caecca7f81cabb99a6a0a3aaeebf1b1ab9d6be63f93783");
  const probe = fixture();
  probe.set({ dump: attributes + createdAcl });
  assert.equal(await probe.queries.authorize(identity), "authorized");
});

function renderAcl(entries: readonly string[]): string {
  return `access: ${entries.length} entries\n` + entries.map((entry, index) => `    entry ${index}:\n${entry}`).join("");
}

void test("production authorization refuses missing, duplicate, extra or unknown ACL entries", async (context) => {
  const entries = createdAcl.split(/^ {4}entry \d+:\n/m).slice(1);
  const cases = [
    { name: "missing encrypt", entries: entries.filter((_, index) => index !== 1) },
    { name: "duplicate signing replaces encrypt", entries: [entries[0]!, entries[0]!, entries[2]!, entries[3]!] },
    { name: "extra signing", entries: [...entries, entries[0]!] },
    { name: "unknown authorization replaces encrypt", entries: entries.map(entry => entry.replace("(1): encrypt", "(1): unknown")) },
  ];
  for (const entry of cases) await context.test(entry.name, async () => {
    const probe = fixture();
    probe.set({ dump: attributes + renderAcl(entry.entries) });
    assert.equal(await probe.queries.authorize(identity), "unproven");
  });
});

void test("production authorization uses the selected key's fresh run-6 ACL and resets", async () => {
  const probe = fixture();
  const deniedDecoy = captured.replace("teamid:FIXTURE123", "apple-tool:");
  for (const dump of [selected + deniedDecoy, deniedDecoy + selected]) {
    probe.set({ dump });
    assert.equal(await probe.queries.authorize(identity), "authorized");
  }
  const trustedDecoy = captured.split(/^access:/m)[0]! + acl;
  for (const dump of [withoutApple + trustedDecoy, trustedDecoy + withoutApple]) {
    probe.set({ dump });
    assert.equal(await probe.queries.authorize(identity), "required");
  }
  probe.set({ dump: selected });
  assert.equal(await probe.queries.authorize(identity), "authorized");
  probe.set({ dump: selected.replace("/usr/bin/codesign (OK)", "/usr/bin/false (OK)") });
  assert.equal(await probe.queries.authorize(identity), "unproven");
  assert.deepEqual(probe.requests.slice(0, 4).map(request => request.arguments), [
    ["find-certificate", "-a", "-p", identity.keychain],
    ["dump-keychain", identity.keychain], ["dump-keychain", identity.keychain], ["dump-keychain", "-a", identity.keychain],
  ]);
  assert.equal(probe.requests.some(request => request.secret === true || request.input !== undefined || request.program.includes("codesign")), false);
});

void test("production authorization distinguishes missing keys from unusable metadata", async () => {
  const probe = fixture();
  probe.set({ pem: "" });
  assert.equal(await probe.queries.authorize(identity), "missing");
  probe.set({ pem: certificate, dump: captured });
  assert.equal(await probe.queries.authorize(identity), "missing");
  for (const dump of ["", selected + selected, attributes, selected.replace("apple-tool:, apple:", "garbage"), selected.replace("0x00000006 <blob>", "missing-label <blob>")]) {
    probe.set({ dump });
    assert.equal(await probe.queries.authorize(identity), "unproven");
  }
  probe.set({ dump: selected, code: 1 });
  assert.equal(await probe.queries.authorize(identity), "unproven");
  probe.set({ code: 0 });
  assert.equal(await probe.queries.authorize({ ...identity, hash: "AB".repeat(20) }), "unproven");
  assert.equal(await probe.queries.authorize(identity), "authorized");
});
