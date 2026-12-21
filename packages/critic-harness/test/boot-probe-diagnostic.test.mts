import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WINDOWS_BOOT_IDENTITY } from "@cairn/host-service/windows-powershell";

const documented = ["APPDATA", "ComSpec", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "LOGONSERVER", "PATH", "PATHEXT", "ProgramData", "ProgramFiles", "SystemDrive", "SystemRoot", "TEMP", "TMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR"];
const extras: Record<string, string[]> = {
  "reduced": [],
  "reduced+PSModulePath": ["PSModulePath"],
  "reduced+machine": ["COMPUTERNAME", "ALLUSERSPROFILE", "PUBLIC", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"],
  "reduced+programs": ["ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432"],
  "full": Object.keys(process.env),
};

void test("diagnostic: boot probe timing under environment variants", { skip: process.platform !== "win32" }, () => {
  const scratch = mkdtempSync(join(os.tmpdir(), "boot-probe-"));
  try {
    const script = join(scratch, "probe.ps1");
    writeFileSync(script, "\uFEFF$ErrorActionPreference = 'Stop'\n" + WINDOWS_BOOT_IDENTITY + "\n[Console]::Out.WriteLine($bootIdentity)", "utf8");
    const absent = documented.filter(key => process.env[key] === undefined);
    console.log("DIAG absent from runner env:", absent.join(",") || "none");
    for (const [name, more] of Object.entries(extras)) {
      const env: Record<string, string> = {};
      for (const key of documented) env[key] = process.env[key] ?? "fixture";
      for (const key of more) if (process.env[key] !== undefined) env[key] = process.env[key]!;
      for (const [label, args] of [["startup", ["-NoProfile", "-NonInteractive", "-Command", "1"]], ["probe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script]]] as const) {
        const started = Date.now();
        try {
          const output = execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [...args], {
            encoding: "utf8", env, timeout: 20_000, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
          });
          console.log(`DIAG ${name} ${label} ok ${Date.now() - started}ms ${output.trim().slice(0, 60)}`);
        } catch (error) {
          const failure = error as { code?: string; stderr?: string };
          console.log(`DIAG ${name} ${label} FAIL ${Date.now() - started}ms ${failure.code ?? ""} ${(failure.stderr ?? "").slice(0, 300).replace(/\s+/gu, " ")}`);
        }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
