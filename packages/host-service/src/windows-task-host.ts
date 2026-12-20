import { WINDOWS_TASK_JOB_SOURCE } from "./windows-job.ts";

/**
 * The program a scheduled task starts instead of PowerShell. It is a GUI-subsystem executable, so Task Scheduler
 * creates no console for it, and it starts the launcher's PowerShell with CREATE_NO_WINDOW and returns that
 * PowerShell's exit code. Any failure of its own returns 64 (bad argument) or 1 (could not start), never a crash.
 */
export const TASK_HOST_SOURCE = String.raw`using System.IO;
${WINDOWS_TASK_JOB_SOURCE}
public static class CairnTaskHost {
  public static int Main(string[] arguments) {
    try {
      if (arguments.Length != 1 || !IsLauncherPath(arguments[0])) return 64;
      CairnTaskJob.Join(null);
      string powershell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
      ProcessStartInfo start = new ProcessStartInfo(powershell, "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + arguments[0] + "\"");
      start.UseShellExecute = false;
      start.CreateNoWindow = true;
      using (Process child = Process.Start(start)) {
        child.WaitForExit();
        return child.ExitCode;
      }
    } catch {
      return 1;
    }
  }

  static bool IsLauncherPath(string path) {
    if (path.Length < 4 || !path.EndsWith(".ps1", StringComparison.OrdinalIgnoreCase)) return false;
    foreach (char letter in path) if (letter == '"' || letter < ' ') return false;
    bool drive = path.Length > 3 && ((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')) && path[1] == ':' && path[2] == '\\';
    bool share = path.StartsWith(@"\\", StringComparison.Ordinal) && path.Length > 2 && path[2] != '\\' && path[2] != '?' && path[2] != '.';
    return drive || share;
  }
}`;
