import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";

const SPAWN_HANG_CEILING_MILLISECONDS = 60_000;

void test("the regular pre-push hook forwards ref bytes, arguments and the gate exit code", () => {
  const directory = mkdtempSync(join(tmpdir(), "pre-push forwarding "));
  try {
    const hookPath = join(directory, "pre-push");
    writeFileSync(join(directory, "pre-push.mts"), [
      'import { readFileSync } from "node:fs";',
      'console.log(JSON.stringify({ arguments: process.argv.slice(2), refs: readFileSync(0, "utf8") }));',
      "process.exitCode = 7;",
    ].join("\n"));
    const shell = process.platform === "win32"
      ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true }).trim(), "../../..", "bin", "sh.exe")
      : "sh";
    const refs = "refs/heads/feature abc refs/heads/feature def\n(delete) 000 refs/heads/old fed\n";
    const argumentsList = ["origin", join(directory, "remote with spaces.git")];
    const run = (input: string) => spawnSync(shell, [hookPath, ...argumentsList], {
      input,
      encoding: "utf8",
      env: { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}` },
      timeout: SPAWN_HANG_CEILING_MILLISECONDS,
      windowsHide: true,
    });
    writeFileSync(hookPath, "pre-push.mts\n");
    const legacy = run("");
    assert.equal(legacy.error, undefined);
    assert.notEqual(legacy.status, 7, "the symlink checkout text must not reach the gate");
    assert.equal(legacy.stdout, "");

    const forwarding = readFileSync(new URL("../.githooks/pre-push", import.meta.url), "utf8");
    assert.equal(forwarding.includes("\r"), false, "the forwarding hook must use LF line endings");
    writeFileSync(hookPath, forwarding);
    chmodSync(hookPath, 0o755);
    const forwarded = run(refs);
    assert.equal(forwarded.error, undefined);
    assert.equal(forwarded.status, 7, forwarded.stderr);
    assert.deepEqual(JSON.parse(forwarded.stdout), { arguments: argumentsList, refs });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
