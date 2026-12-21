import { WINDOWS_ADD_TYPE_PRELUDE, deliverChildInput, ownerIsThisAccount, systemPowerShell, withPowerShellScript } from "@cairn/host-service";
import { execFile } from "node:child_process";
import { dirname, relative, isAbsolute } from "node:path";
import { windowsCorpusAccessIsPrivate, type WindowsCorpusDescriptorReading } from "./corpus-older-install.ts";

/** A corpus file is private when its owner counts as this account (`ownerIsThisAccount`) and its access list is private. */
export function windowsCorpusFileIsPrivate(reading: WindowsCorpusDescriptorReading): boolean {
  return reading.kind === "read" && ownerIsThisAccount(reading.descriptor) && windowsCorpusAccessIsPrivate(reading.descriptor, false);
}

export type WindowsCorpusMoveRunner = (args: readonly string[], input: string, cwd: string) => Promise<Readonly<{ exitCode: number; stdout: string; stderr: string }>>;
const MARKER = "cairn-corpus-move:";
const SCRIPT = String.raw`${WINDOWS_ADD_TYPE_PRELUDE}$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$paths = ConvertFrom-Json ([Console]::In.ReadToEnd())
Add-CairnType -TypeDefinition @'
using System.Runtime.InteropServices;
public static class CairnCorpusMove {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool MoveFileExW(string source, string destination, uint flags);
  public static int Move(string source, string destination, out bool success) {
    success = MoveFileExW(source, destination, 8);
    if (success) return 0;
    return Marshal.GetLastWin32Error();
  }
}
'@
$success = $false
$code = [CairnCorpusMove]::Move([string]$paths.source, [string]$paths.destination, [ref]$success)
[Console]::Out.WriteLine('cairn-corpus-move:' + (ConvertTo-Json @{ success = $success; error = $code } -Compress))`;

export const runWindowsCorpusMove: WindowsCorpusMoveRunner = (args, input, cwd) => {
  let program: string;
  try { program = systemPowerShell(); }
  catch (error) { return Promise.resolve({ exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) }); }
  return new Promise((settle) => {
    const child = execFile(program, [...args], { cwd, encoding: "utf8", windowsHide: true, timeout: 60_000 }, (error, stdout, stderr) => {
      void delivered.then((inputError) => settle(inputError === undefined
        ? { exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr }
        : { exitCode: 1, stdout: "", stderr: `PowerShell did not read its input: ${inputError.message}` }));
    });
    const delivered = deliverChildInput(child.stdin, input);
  });
};

export function windowsCorpusMoveScript(): string { return SCRIPT; }

export async function moveWindowsCorpus(source: string, destination: string, runner: WindowsCorpusMoveRunner = runWindowsCorpusMove): Promise<void> {
  const cwd = dirname(source);
  const withinDestination = relative(destination, cwd);
  if (cwd === source || withinDestination === "" || (!isAbsolute(withinDestination) && withinDestination !== ".." && !withinDestination.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`))) throw new Error("CORPUS_MOVE_CROSS_DEVICE_OR_UNSAFE");
  const result = await withPowerShellScript(windowsCorpusMoveScript(), (argumentList) => runner(argumentList, JSON.stringify({ source, destination }), cwd));
  const lines = result.stdout.trim().split(/\r?\n/u);
  let answer: unknown;
  try { answer = lines.length === 1 && lines[0]!.startsWith(MARKER) ? JSON.parse(lines[0]!.slice(MARKER.length)) : undefined; }
  catch { throw new Error("CORPUS_MOVE_UNCONFIRMED"); }
  if (result.exitCode !== 0 || typeof answer !== "object" || answer === null) throw new Error("CORPUS_MOVE_UNCONFIRMED");
  const { success, error } = answer as Record<string, unknown>;
  if (Object.keys(answer).length !== 2 || typeof success !== "boolean" || typeof error !== "number" || !Number.isInteger(error) || error < 0 || error > 0xffff_ffff || success !== (error === 0)) throw new Error("CORPUS_MOVE_UNCONFIRMED");
  if (success) return;
  if (error === 183 || error === 80) throw new Error("CORPUS_PATH_EXISTS");
  if (error === 17) throw new Error("CORPUS_MOVE_CROSS_DEVICE_OR_UNSAFE");
  throw new Error(`CORPUS_MOVE_FAILED:${String(error)}`);
}
