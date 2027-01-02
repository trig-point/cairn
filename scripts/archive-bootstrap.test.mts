import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bootstrapFiles, stageBootstrap } from "./archive-bootstrap.mts";

void test("the bootstrap ships transitive runtime imports and fails when a needed file disappears", context => {
  const root = mkdtempSync(join(tmpdir(), "bootstrap-graph-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, text: string): void => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); };
  write("scripts/bootstrap-tools.mts", 'import "../packages/cli/src/entry.ts"; import type {Hidden} from "../apps/secret.ts";');
  write("packages/cli/src/entry.ts", 'export {value} from "./needed.ts"; export const later = () => import("./later.ts");');
  write("packages/cli/src/needed.ts", 'import "node:fs"; export const value = 1;');
  write("packages/cli/src/later.ts", 'export const later = 2;');
  write("install.sh", "shell entry"); write("install.ps1", "PowerShell entry"); write("install.cmd", "double-click entry");
  const commit = "a".repeat(40);
  const downloads = "https://127.0.0.1:8443";
  const { stage, files } = stageBootstrap(root, commit, join(root, "out"), downloads);
  assert.deepEqual(files, ["install.cmd", "install.ps1", "install.sh", "packages/cli/src/entry.ts", "packages/cli/src/later.ts", "packages/cli/src/needed.ts", "scripts/bootstrap-copy-files.txt", "scripts/bootstrap-downloads-url.txt", "scripts/bootstrap-source-commit.txt", "scripts/bootstrap-tools.mts"]);
  for (const file of files) assert.equal(readFileSync(join(stage, file), "utf8"), file === "scripts/bootstrap-source-commit.txt" ? `${commit}\n`
    : file === "scripts/bootstrap-downloads-url.txt" ? `${downloads}\n` : file === "scripts/bootstrap-copy-files.txt"
      ? "packages/cli/src/entry.ts\npackages/cli/src/later.ts\npackages/cli/src/needed.ts\nscripts/bootstrap-downloads-url.txt\nscripts/bootstrap-source-commit.txt\nscripts/bootstrap-tools.mts\n" : readFileSync(join(root, file), "utf8"));
  rmSync(join(root, "packages/cli/src/needed.ts"));
  assert.throws(() => bootstrapFiles(root), /needed\.ts/u);
  write("packages/cli/src/needed.ts", "export const value = 3;");
  assert.equal(bootstrapFiles(root).includes("packages/cli/src/needed.ts"), true);
  assert.ok(bootstrapFiles(fileURLToPath(new URL("..", import.meta.url))).includes("scripts/bootstrap-tools.mts"));
  assert.deepEqual(readFileSync(new URL("./bootstrap-copy-files.txt", import.meta.url), "utf8").trim().split("\n"),
    bootstrapFiles(fileURLToPath(new URL("..", import.meta.url))).filter(file => file.startsWith("packages/") || file.startsWith("scripts/") && !["scripts/bootstrap-copy-files.txt", "scripts/bootstrap-downloads-url.txt"].includes(file)));
});

void test("the double-click starter runs install.ps1 from its own folder and keeps the window open", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  assert.ok(bootstrapFiles(root).includes("install.cmd"));
  const text = readFileSync(join(root, "install.cmd"), "utf8");
  assert.doesNotMatch(text, /(?:^|[^\r])\n/u, "cmd.exe reads CRLF lines");
  const lines = text.split("\r\n");
  const steps = ["setlocal", 'set "ERRORLEVEL="', '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" -KeepWindowOpen %*',
    'set "code=%ERRORLEVEL%"', "exit /b %code%"].map(step => lines.indexOf(step));
  assert.ok(steps.every((index, position) => index > (position === 0 ? 0 : steps[position - 1]!)), text);
  const script = readFileSync(join(root, "install.ps1"), "utf8");
  assert.match(script, /^param\(\[switch\]\$KeepWindowOpen\)/u);
  assert.ok(script.indexOf("try {") < script.indexOf("$identity ="), "early bootstrap errors must reach the wait");
  assert.match(script, /catch \{\s+if \(-not \$KeepWindowOpen\) \{ throw \}\s+\[Console\]::Error.WriteLine\(\$_.ToString\(\)\)\s+\$result = 1/u);
  assert.match(script, /^param\(\[switch\]\$KeepWindowOpen\)\n\$result = 130\n\$callerModulePath = \[Environment\]::GetEnvironmentVariable\('PSModulePath', 'Process'\)\ntry/u, "a stopped pipeline retains a nonzero result");
  assert.ok(script.includes('$childResult = $LASTEXITCODE'), "save the child status before cleanup");
  assert.ok(script.includes('$lock.Dispose()\n}\n$result = $childResult'), "publish the child status only after cleanup");
  assert.ok(script.endsWith(`finally {
    [Environment]::SetEnvironmentVariable('PSModulePath', $callerModulePath, 'Process')
    if ($KeepWindowOpen) {
        try {
            if (-not [Console]::IsInputRedirected) {
                # A stopped pipeline still runs finally, but cannot print through cmdlets.
                [Console]::TreatControlCAsInput = $true
                [Console]::WriteLine('Press any key to close')
                [void][Console]::ReadKey($true)
            }
        } catch {
            [Console]::Error.WriteLine("Could not wait for a key: $($_.Exception.Message)")
        } finally {
            exit $result
        }
    }
}
exit $result
`), "the launcher alone waits through direct console calls, even during pipeline stop");
});

void test("the bootstrap refuses external, nonliteral and non-source runtime dependencies", context => {
  const root = mkdtempSync(join(tmpdir(), "bootstrap-refusal-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  for (const source of ['import "external-package";', 'import(variable);', 'import "../apps/web/src/secret.ts";', 'import "../private/token.json";', 'import "../../outside.ts";', 'const dependency = require("./hidden.mts");']) {
    writeFileSync(join(root, "scripts/bootstrap-tools.mts"), source);
    assert.throws(() => bootstrapFiles(root), /bootstrap (?:import|loader)|Bootstrap import/u, source);
  }
  writeFileSync(join(root, "scripts/bootstrap-tools.mts"), "export const ready = true;");
  writeFileSync(join(root, "install.sh"), "shell entry"); writeFileSync(join(root, "install.ps1"), "PowerShell entry");
  for (const downloads of ["", "http://127.0.0.1", "https://user@127.0.0.1", "https://127.0.0.1?token=private", "https://127.0.0.1#fragment"]) {
    assert.throws(() => stageBootstrap(root, "a".repeat(40), join(root, "out"), downloads), /https URL|Invalid URL/u);
  }
});
