// TEMPORARY (CAI-6365): times a fresh PowerShell Get-Acl under the test guard's environment; removed before merge.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.platform === "win32") {
  const scratch = mkdtempSync(join(tmpdir(), "cai-6365-acl-"));
  console.log(`CAI-6365 guard environment: LOCALAPPDATA=${String(process.env.LOCALAPPDATA)} PSModuleAnalysisCachePath=${String(process.env.PSModuleAnalysisCachePath)}`);
  for (const round of [1, 2, 3]) {
    const started = performance.now();
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$null = Get-Acl -LiteralPath '${scratch}'`], { encoding: "utf8", windowsHide: true });
    console.log(`CAI-6365 fresh PowerShell Get-Acl #${String(round)} under the guard: ${(performance.now() - started).toFixed(0)} ms, exit ${String(result.status)}`);
  }
}
