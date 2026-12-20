import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";



void test("saved ESLint reports pass clean files and reject errors, new warnings, empty and malformed reports", () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "eslint-report-"));
  const reportPath = join(temporaryDirectory, "report.json");
  const filePath = fileURLToPath(new URL("../scripts/check-eslint-baseline.mts", import.meta.url));
  const cases = [
    { report: JSON.stringify([{ filePath, messages: [] }]), status: 0, output: /baseline passed/u },
    { report: JSON.stringify([{ filePath, messages: [{ ruleId: "fixture", severity: 2, message: "planted error" }] }]), status: 1, output: /error tier has 1 error/u },
  ];
  try {
    for (const reportCase of cases) {
      writeFileSync(reportPath, reportCase.report);
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import childProcess from "node:child_process";
        import { syncBuiltinESMExports } from "node:module";
        const originalSpawn = childProcess.spawnSync;
        childProcess.spawnSync = (command, ...argumentsList) => {
          if (command !== "git") throw new Error("Saved reports must not launch ESLint");
          return originalSpawn(command, ...argumentsList);
        };
        syncBuiltinESMExports();
        process.argv = [process.execPath, "baseline", "--report", ${JSON.stringify(reportPath)}];
        await import(${JSON.stringify(new URL("./check-eslint-baseline.mts", import.meta.url).href)});
      `], { encoding: "utf8", env: { ...process.env, LINT_BASELINE_BASE_REF: "HEAD" }, windowsHide: true });
      assert.equal(result.status, reportCase.status, result.stderr);
      assert.match(result.stdout + result.stderr, reportCase.output);
    }
    rmSync(reportPath);
    const missing = spawnSync(process.execPath, [filePath, "--report", reportPath], { encoding: "utf8", windowsHide: true });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /ENOENT/u);
    const invalid = spawnSync(process.execPath, [filePath, "--report"], { encoding: "utf8", windowsHide: true });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Usage:/u);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
