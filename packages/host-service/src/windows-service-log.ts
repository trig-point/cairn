import { SERVICE_LOG_ARCHIVES, SERVICE_LOG_BYTES } from "./service-log.ts";
import { quote } from "./windows-powershell.ts";

const logType = String.raw`using System;
using System.Text;

public sealed class CairnServiceLog {
  const long MaxBytes = ${SERVICE_LOG_BYTES};
  const int Archives = ${SERVICE_LOG_ARCHIVES};
  readonly string path;
  readonly object gate = new object();
  bool initialized;
  bool warned;
  public Action<string> Writer { get { return Write; } }

  public CairnServiceLog(string path) {
    this.path = path;
    Write(null);
  }

  string Numbered(int index) { return index == 0 ? path : path + "." + index; }

  static long? Length(string file) {
    try { return new System.IO.FileInfo(file).Length; }
    catch (System.IO.FileNotFoundException) { return null; }
  }

  void Append(string line) {
    if (!initialized) {
      for (int index = 0; index <= Archives; ++index) {
        string file = Numbered(index);
        if (Length(file) > MaxBytes) System.IO.File.Delete(file);
      }
      initialized = true;
    }
    if (line == null) return;
    byte[] bytes = Encoding.UTF8.GetBytes(line + Environment.NewLine);
    int length = (int)Math.Min(bytes.Length, MaxBytes);
    if (Length(path) + length > MaxBytes) Rotate();
    using (var stream = System.IO.File.Open(path, System.IO.FileMode.Append, System.IO.FileAccess.Write, System.IO.FileShare.Read | System.IO.FileShare.Delete)) {
      stream.Write(bytes, bytes.Length - length, length);
    }
    warned = false;
  }

  // The active file moves first, so a reader holding it open fails the rotation before any archive changes.
  void Rotate() {
    string staged = path + ".rotating";
    if (Length(staged) != null) System.IO.File.Delete(staged);
    System.IO.File.Move(path, staged);
    try {
      System.IO.File.Delete(Numbered(Archives));
      for (int index = Archives - 1; index >= 1; --index) {
        string from = Numbered(index);
        if (Length(from) != null) System.IO.File.Move(from, Numbered(index + 1));
      }
      System.IO.File.Move(staged, Numbered(1));
    } catch {
      if (Length(path) == null) System.IO.File.Move(staged, path);
      throw;
    }
  }

  void Report(Exception error) {
    if (!warned) Console.Error.WriteLine("Cairn service log unavailable: " + path + ": " + error.Message);
    warned = true;
  }

  public void Write(string line) {
    lock (gate) {
      try { Append(line); }
      catch (System.IO.IOException error) { Report(error); }
      catch (UnauthorizedAccessException error) { Report(error); }
    }
  }
}`;

export function windowsServiceLogLines(path: string): string[] {
  return ["Add-CairnType -TypeDefinition @'\n" + logType + "\n'@", `$serviceLog = [CairnServiceLog]::new(${quote(path)})`];
}
