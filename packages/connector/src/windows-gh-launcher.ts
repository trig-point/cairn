import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, link, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { quote, runScript } from "@cairn/host-service/windows-powershell";

const launcher = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

static class CairnLauncher {
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits { public long ProcessTime, JobTime; public uint Flags; public UIntPtr Min, Max; public uint Active; public UIntPtr Affinity; public uint Priority, Scheduling; }
  [StructLayout(LayoutKind.Sequential)]
  struct Limits { public BasicLimits Basic; public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob; }
  [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr security, IntPtr name);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  static bool BindLifetime() {
    var job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
    if (job == IntPtr.Zero) return false;
    var limits = new Limits();
    limits.Basic.Flags = 0x2000;
    if (SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))) &&
        AssignProcessToJobObject(job, GetCurrentProcess())) return true;
    CloseHandle(job);
    return false;
  }

  static string Quote(string argument) {
    return "\"" + Regex.Replace(argument, @"(\\*)(""|\z)", match =>
      match.Groups[1].Value + match.Groups[1].Value +
      (match.Groups[2].Value.Length == 0 ? "" : "\\\"")) + "\"";
  }

  static int Main(string[] arguments) {
    var self = Assembly.GetExecutingAssembly().Location;
    var manifest = self + ".args";
    try {
      if (!File.Exists(manifest)) return 1;
      string[] fixedArgs;
      using (var stream = new FileStream(manifest, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
      using (var reader = new StreamReader(stream)) fixedArgs = reader.ReadToEnd().TrimEnd('\n').Split('\n');
      if (!BindLifetime()) throw new IOException();
      var launch = new ProcessStartInfo(fixedArgs[0],
          String.Join(" ", fixedArgs.Skip(1).Concat(arguments).Select(Quote)));
      launch.UseShellExecute = false;
      launch.CreateNoWindow = true;
      launch.RedirectStandardOutput = launch.RedirectStandardError = true;
      foreach (var name in new[] { "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN",
          "GITHUB_ENTERPRISE_TOKEN", "NODE_OPTIONS", "NODE_DEBUG", "NODE_DEBUG_NATIVE" })
        launch.EnvironmentVariables.Remove(name);
      using (var child = Process.Start(launch)) {
        var output = child.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
        var error = child.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
        Task.WaitAll(output, error);
        child.WaitForExit();
        return child.ExitCode;
      }
    } catch {
      Console.Error.WriteLine("GitHub lane command unavailable.");
      return 1;
    }
  }
}
`;

const launcherVersion = createHash("sha256").update(launcher).digest("hex").slice(0, 20);

export function windowsGitHubLauncherDirectory(laneBin: string): string {
  // Running images stay in their own directory while new lanes take the new path.
  return join(laneBin, `launcher-${launcherVersion}`);
}

export async function installWindowsGitHubLauncher(directory: string): Promise<string> {
  const target = join(directory, "gh.exe");
  if (await access(target).then(() => true, () => false)) return target;
  const staging = await mkdtemp(join(directory, "compile-"));
  try {
    const temporary = join(staging, "gh.exe");
    const result = await runScript(undefined, "github-lane-launcher", `
Add-Type -TypeDefinition @'
${launcher}
'@ -OutputAssembly ${quote(temporary)} -OutputType ConsoleApplication
Emit @{status = 'built'}
`, undefined, [], undefined, true);
    if (!("answer" in result) || result.answer.status !== "built") throw new Error("GitHub lane launcher unavailable");
    await link(temporary, target).catch((error: unknown) => {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    });
    return target;
  } finally { await rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() =>
    process.emitWarning("Could not remove the temporary GitHub launcher directory", { code: "CAIRN_GITHUB_LAUNCHER_CLEANUP" })); }
}

export async function writeWindowsLauncherManifest(path: string, args: readonly string[]): Promise<void> {
  if (args.some(argument => /[\n\r\0]/u.test(argument))) throw new Error("Invalid GitHub launcher argument");
  const staging = await mkdtemp(join(path, "..", "manifest-"));
  try {
    const staged = join(staging, "args");
    await writeFile(staged, args.join("\n") + "\n", { flag: "wx" });
    await rename(staged, path + ".args");
  } finally { await rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() =>
    process.emitWarning("Could not remove the temporary GitHub launcher directory", { code: "CAIRN_GITHUB_LAUNCHER_CLEANUP" })); }
}

export async function prepareWindowsChildCommands(bin: string, launch: string, entry: string, git: string, stateRoot: string, credentialPath: string): Promise<void> {
  const destination = join(bin, "git.exe");
  await Promise.all([
    copyFile(launch, destination, constants.COPYFILE_EXCL),
    copyFile(launch, join(bin, "false.exe"), constants.COPYFILE_EXCL),
    writeWindowsLauncherManifest(destination, [process.execPath, entry, "--git", git, stateRoot, credentialPath]),
  ]);
}
