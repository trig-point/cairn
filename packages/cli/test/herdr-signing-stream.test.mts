import assert from "node:assert/strict";
import { test } from "node:test";
import { PRODUCTION_SIGNING_ADMISSION } from "../src/herdr-signing/admission.ts";
import { inspectSignature, checkSignature } from "../src/herdr-signing/signature.ts";
import { SigningRefusal } from "../src/herdr-signing/refusal.ts";
import type { ToolRequest } from "../src/herdr-signing/mac-tools.ts";

const hash = "80FFAB5504F0E8A89DD04AA11FF2F43F610202DE";
const stdout = `designated => identifier herdr and certificate leaf = H"${hash.toLowerCase()}"\n`;
const stderr = "Executable=/temporary/herdr\n";

function toolFixture(requirementOutput: string, diagnostic = stderr) {
  return (request: { arguments: readonly string[] }) => {
    if (request.arguments[0] === "-dv") return Promise.resolve({ code: 0, stdout: "", stderr: "Identifier=herdr\nCodeDirectory v=20400 size=123 flags=0x0(none)\nTeamIdentifier=not set\n" });
    if (request.arguments.includes("--entitlements")) return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    if (request.arguments[0] === "-d") return Promise.resolve({ code: 0, stdout: requirementOutput, stderr: diagnostic });
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
}

void test("measured macOS ls stream shapes extract the public requirement without claiming a herdr match", async () => {
  const measuredStdout = 'designated => identifier "com.apple.ls" and anchor apple\n';
  const run = toolFixture(measuredStdout, "Executable=/bin/ls\n");
  assert.equal((await inspectSignature(run, "/bin/ls", PRODUCTION_SIGNING_ADMISSION)).requirement, measuredStdout);
  assert.equal(await checkSignature(run, "/bin/ls", { hash, keychain: "unused" }), false);
});

void test("signature checks pass the certificate requirement inline and retain certificate refusal", async () => {
  const inlineRequirement = '=identifier herdr and certificate leaf = H"80ffab5504f0e8a89dd04aa11ff2f43f610202de"';
  for (const evaluationCode of [0, 3]) {
    const calls: ToolRequest[] = [];
    const run = (request: ToolRequest) => {
      calls.push(request);
      if (request.arguments.includes("-R")) return Promise.resolve({ code: request.arguments[3] === inlineRequirement ? evaluationCode : 1, stdout: "", stderr: "" });
      return toolFixture(stdout)(request);
    };
    assert.equal(await checkSignature(run, "/temporary/herdr", { hash, keychain: "unused" }), evaluationCode === 0);
    assert.deepEqual(calls[1], { program: "/usr/bin/codesign", arguments: ["--verify", "--strict", "-R", inlineRequirement, "/temporary/herdr"] });
    assert.equal(calls.length, evaluationCode === 0 ? 3 : 2);
  }
});

void test("missing designated stdout refuses by name and never matches an Executable line", async () => {
  await assert.rejects(inspectSignature(toolFixture(""), "/temporary/herdr", PRODUCTION_SIGNING_ADMISSION), (error: unknown) => {
    assert.ok(error instanceof SigningRefusal);
    assert.equal(error.code, "herdr-signature-unsupported");
    return true;
  });
  assert.equal(await checkSignature(toolFixture(""), "/temporary/herdr", { hash, keychain: "unused" }), false);
  const wrongStream = async (request: { arguments: readonly string[] }) => {
    const result = await toolFixture("")(request);
    return request.arguments[0] === "-d" ? { ...result, stderr: stdout + stderr } : result;
  };
  await assert.rejects(inspectSignature(wrongStream, "/temporary/herdr", PRODUCTION_SIGNING_ADMISSION), /herdr-signature-unsupported/);
  assert.equal(await checkSignature(wrongStream, "/temporary/herdr", { hash, keychain: "unused" }), false);
});

void test("H2 measured linker-signed ad-hoc metadata passes inspection", async () => {
  const run = async (request: { arguments: readonly string[] }) => {
    if (request.arguments[0] === "-dv") return { code: 0, stdout: "", stderr: "Identifier=herdr-2ae2bd8e9c54788e\nCodeDirectory v=20400 size=167000 flags=0x20002(adhoc,linker-signed) hashes=5215+0 location=embedded\nTeamIdentifier=not set\n" };
    return toolFixture('# designated => cdhash H"ce66ad6dc91377c833d3a6e8a11832e7ae4dfec4"\n')(request);
  };
  const inspected = await inspectSignature(run, "/temporary/herdr", PRODUCTION_SIGNING_ADMISSION);
  assert.equal(inspected.unsigned, false);
  assert.match(inspected.requirement, /^# designated => cdhash/);
});

void test("H2 runtime flags still refuse unsupported signing flags", async () => {
  const run = async (request: { arguments: readonly string[] }) => {
    const result = await toolFixture(stdout)(request);
    return request.arguments[0] === "-dv" ? { ...result, stderr: "CodeDirectory v=20400 size=167000 flags=0x10002(adhoc,runtime) hashes=5215+0 location=embedded\nTeamIdentifier=not set\n" } : result;
  };
  await assert.rejects(inspectSignature(run, "/temporary/herdr", PRODUCTION_SIGNING_ADMISSION), /herdr-signature-unsupported unsupported signing flags/);
});
