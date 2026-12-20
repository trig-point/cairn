import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fc from "fast-check";
import test from "node:test";
import { corpusSshCommand } from "./corpus-ssh.ts";

void test("SSH pins the selected identity and host keys with isolated config", () => {
  assert.equal(corpusSshCommand({ sshProgram: "/tools/ssh", keyPath: "/keys/host key", knownHostsPath: "/keys/known" }, "/tmp/empty", "darwin"),
    "'/tools/ssh' -F '/tmp/empty' -i '/keys/host key' -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=yes"
    + " -o ConnectTimeout=15 -o ConnectionAttempts=1 -o ServerAliveInterval=15 -o ServerAliveCountMax=2"
    + " -o 'UserKnownHostsFile=/keys/known' -o 'GlobalKnownHostsFile=/tmp/empty'");
});

void test("SSH quotes apostrophes and converts Windows paths for Git's shell", () => {
  const command = corpusSshCommand({ sshProgram: "C:\\Program Files\\ssh.exe", keyPath: "C:\\Operator's\\key", knownHostsPath: "C:\\known" }, "C:\\empty", "win32");
  assert.ok(command.startsWith("'C:/Program Files/ssh.exe' -F 'C:/empty' -i 'C:/Operator'\\''s/key' "));
  assert.ok(command.endsWith("-o 'UserKnownHostsFile=C:/known' -o 'GlobalKnownHostsFile=C:/empty'"));
});

void test("SSH refuses control characters in every supplied path", () => {
  const identity = { sshProgram: "/ssh", keyPath: "/key", knownHostsPath: "/known" };
  for (const control of ["\0", "\n", "\r"]) {
    for (const field of ["sshProgram", "keyPath", "knownHostsPath"] as const) {
      assert.throws(() => corpusSshCommand({ ...identity, [field]: `${identity[field]}${control}` }, "/empty"), /job-invalid/u);
    }
    assert.throws(() => corpusSshCommand(identity, `/empty${control}`), /job-invalid/u);
  }
});

void test("SSH command round-trips control-free paths through sh", { skip: process.platform === "win32" ? "On Windows, libuv aborts converting some generated code points in child arguments (idna.c); POSIX runs cover the win32 quoting." : false }, () => {
  const path = fc.string({ unit: fc.oneof(
    fc.integer({ min: 0x20, max: 0x7e }),
    fc.integer({ min: 0xa0, max: 0xd7ff }),
    fc.integer({ min: 0xe000, max: 0x10ffff }),
  ).map((codePoint) => String.fromCodePoint(codePoint)), maxLength: 48 });
  fc.assert(fc.property(path, path, path, path, fc.constantFrom("darwin", "linux", "win32"),
    (sshProgram, keyPath, knownHostsPath, emptyConfig, platform) => {
      const command = corpusSshCommand({ sshProgram, keyPath, knownHostsPath }, emptyConfig, platform);
      const parsed = execFileSync("sh", ["-c", `printf '%s\\0' ${command}`], { windowsHide: true }).toString("utf8").split("\0");
      const shellPath = (value: string) => platform === "win32" ? value.replaceAll("\\", "/") : value;
      assert.deepEqual(parsed, [shellPath(sshProgram), "-F", shellPath(emptyConfig), "-i", shellPath(keyPath),
        "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
        "-o", "ConnectTimeout=15", "-o", "ConnectionAttempts=1", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
        "-o", `UserKnownHostsFile=${shellPath(knownHostsPath)}`, "-o", `GlobalKnownHostsFile=${shellPath(emptyConfig)}`, ""]);
    }), { numRuns: 100 });
});
