export const relayDiagnosticEdits: readonly (readonly [string, string])[] = [
  ["public static class CairnAtomicSession {", String.raw`public static class CairnAtomicSession {
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, byte[] data, int length, out int required);
  [DllImport("ntdll.dll")] static extern int NtQueryObject(IntPtr handle, int kind, byte[] data, int length, IntPtr required);
  [DllImport("kernelbase.dll")] static extern bool CompareObjectHandles(IntPtr left, IntPtr right);
  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint GetConsoleProcessList(uint[] members, uint capacity);
  static string PipeAliases(IntPtr target, byte[] snapshot, int available) {
    if (target == IntPtr.Zero || target == new IntPtr(-1)) return "absent";
    byte[] counts = new byte[56]; int status = NtQueryObject(target, 0, counts, counts.Length, IntPtr.Zero);
    string result = "handle=" + target.ToInt64() + ";query=" + status + ";globalCount=" + BitConverter.ToUInt32(counts, 8) + ";own=";
    ulong count = BitConverter.ToUInt64(snapshot, 0);
    if (count > (ulong)((available - 16) / 40)) throw new Exception("handle snapshot count is invalid");
    for (ulong index = 0; index < count; index++) {
      IntPtr candidate = new IntPtr(BitConverter.ToInt64(snapshot, checked(16 + (int)index * 40)));
      if (CompareObjectHandles(target, candidate)) result += candidate.ToInt64() + ",";
    }
    return result;
  }
  internal static void SnapshotOutputs(IntPtr output, IntPtr error) {
    if (output == IntPtr.Zero && error == IntPtr.Zero) return;
    uint[] members = new uint[64]; uint consoleCount = GetConsoleProcessList(members, (uint)members.Length); int consoleError = Marshal.GetLastWin32Error();
    Diagnostic("controller-console", "window=" + GetConsoleWindow().ToInt64() + ";members=" + consoleCount + ";error=" + consoleError);
    byte[] snapshot = new byte[65536]; int required;
    int status = NtQueryInformationProcess(GetCurrentProcess(), 51, snapshot, snapshot.Length, out required);
    if (status == unchecked((int)0xc0000004) && required > snapshot.Length && required <= 1048576) {
      snapshot = new byte[required]; status = NtQueryInformationProcess(GetCurrentProcess(), 51, snapshot, snapshot.Length, out required);
    }
    if (status != 0 || required < 16 || required > snapshot.Length) { Diagnostic("handle-snapshot-unavailable", "status=" + status + ";required=" + required); return; }
    Diagnostic("stdout-aliases", PipeAliases(output, snapshot, required));
    Diagnostic("stderr-aliases", PipeAliases(error, snapshot, required));
  }
  static string diagnosticRun;
  static readonly object diagnosticWrites = new object();
  internal static void Diagnostic(string phase, string details) {
    // A failed diagnostic must not interrupt cancellation or cleanup on either thread.
    try {
      string root = Path.GetDirectoryName(System.Reflection.Assembly.GetEntryAssembly().Location);
      string path = Path.Combine(root, "guardian-error-" + diagnosticRun + "-" + System.Diagnostics.Process.GetCurrentProcess().Id + ".txt");
      string line = CairnAtomicGuardian.Now + "|" + phase + "|" + details;
      int limit = 8192 - Environment.NewLine.Length;
      if (line.Length > limit) line = line.Substring(0, limit);
      lock (diagnosticWrites) File.AppendAllText(path, line + Environment.NewLine);
    } catch (Exception) {}
  }`],
  ["          CairnFrame.Item command = reader.Read();\n          if (command.Kind == CairnFrame.TerminalAck)", "          CairnFrame.Item command = reader.Read();\n          CairnAtomicSession.Diagnostic(\"owner-command\", \"kind=\" + command.Kind + \";sequence=\" + command.Sequence);\n          if (command.Kind == CairnFrame.TerminalAck)"],
  ["      IntPtr output = GetStdHandle(-11), error = GetStdHandle(-12);", "      IntPtr output = GetStdHandle(-11), error = GetStdHandle(-12);\n      CairnAtomicSession.SnapshotOutputs(output, error);"],
  ["      if (GetFileType(GetStdHandle(-11)) != 2 || GetFileType(GetStdHandle(-12)) != 2) throw new Exception(\"relay NUL is not confirmed\");", "      if (GetFileType(GetStdHandle(-11)) != 2 || GetFileType(GetStdHandle(-12)) != 2) throw new Exception(\"relay NUL is not confirmed\");\n      CairnAtomicSession.Diagnostic(\"controller-stdout-stderr-nul\", \"pipe writers closed; standard handles character devices\");"],
  ["      foreach (IntPtr alias in aliases) if (!CairnAtomicJob.CloseHandle(alias)) throw new Exception(\"controller relay alias could not close\");", "      foreach (IntPtr alias in aliases) { CairnAtomicSession.Diagnostic(\"closing-output-alias\", alias.ToInt64().ToString()); if (!CairnAtomicJob.CloseHandle(alias)) throw new Exception(\"controller relay alias could not close\"); }"],
  ["string run = arguments[8];", "string run = arguments[8]; diagnosticRun = run;"],
  ["string run = arguments[6];", "string run = arguments[6]; diagnosticRun = run;"],
  ["            bool drained = worker.Drain(supervisorUntil);", "            Diagnostic(\"supervisor-before-drain\", \"active=\" + job.Active() + \";workerExit=\" + CairnAtomicJob.ExitCode(child.Process) + \";cause=\" + worker.Cause + \";until=\" + supervisorUntil);\n            bool drained = worker.Drain(supervisorUntil);\n            Diagnostic(\"supervisor-after-drain\", \"drained=\" + drained + \";active=\" + job.Active());"],
  ["            worker.Terminal(result);", "            Diagnostic(\"supervisor-terminal\", BitConverter.ToString(result));\n            worker.Terminal(result);\n            Diagnostic(\"supervisor-return\", \"active=\" + active + \";drained=\" + drained);"],
  ["          outcome.Exited = WaitForSingleObject(child.Process, CairnAtomicGuardian.RemainingAt(maxCleanupUntil, CairnAtomicGuardian.Now)) == 0;", "          outcome.Exited = WaitForSingleObject(child.Process, CairnAtomicGuardian.RemainingAt(maxCleanupUntil, CairnAtomicGuardian.Now)) == 0;\n          Diagnostic(\"guardian-killed-exit\", \"exited=\" + outcome.Exited + \";exit=\" + CairnAtomicJob.ExitCode(child.Process));"],
  ["        outcome.Flags = reply.Payload[0];", "        Diagnostic(\"guardian-supervisor-exit\", \"exited=\" + outcome.Exited + \";exit=\" + CairnAtomicJob.ExitCode(child.Process) + \";killed=\" + supervisorKilled + \";terminal=\" + BitConverter.ToString(reply.Payload));\n        outcome.Flags = reply.Payload[0];"],
  ["          outcome.Killed = true;", "          Diagnostic(\"guardian-supervisor-killed\", \"native terminal absent\");\n          outcome.Killed = true;"],
  ["              ulong terminalSequence = relay.PublishTerminal(result);", "              Diagnostic(\"guardian-status\", \"flags=\" + outcome.Flags + \";supervisorClean=\" + outcome.Clean + \";removed=\" + removed + \";terminal=\" + BitConverter.ToString(result));\n              ulong terminalSequence = relay.PublishTerminal(result);"],
  ["    try { staged.Remove(binding); return true; } catch (Exception) { return false; }", "    try { staged.Remove(binding); return true; } catch (Exception failure) { Diagnostic(\"removal-attempt-failed\", failure.ToString()); return false; }"],
  ["    } catch (Exception) { return 1; }\n  }\n  /** Reads", "    } catch (Exception failure) { Diagnostic(\"supervisor-exception\", failure.ToString()); return 1; }\n  }\n  /** Reads"],
  ["    } catch (PipeRefused) { return 3; } catch (Exception) { return Failure(); }", "    } catch (PipeRefused failure) { Diagnostic(\"guardian-pipe-refused\", failure.ToString()); return 3; } catch (Exception failure) { Diagnostic(\"guardian-exception\", failure.ToString()); return Failure(); }"],
  ["      bool outputEnded = pipes.Drain(until);", "      CairnAtomicSession.Diagnostic(\"input-drain\", \"ended=\" + inputEnded + \";until=\" + until);\n      bool outputEnded = pipes.Drain(until);\n      CairnAtomicSession.Diagnostic(\"output-drain\", \"ended=\" + outputEnded);"],
  ["if (inputEnded && outputEnded) OwnerRelay.CloseOutputs();", "if (inputEnded && outputEnded) { OwnerRelay.CloseOutputs(); CairnAtomicSession.Diagnostic(\"supervisor-writers-closed\", \"stdout and stderr\"); }"],
  ["      foreach (Thread pump in pumps) if (pump != null && !pump.Join((int)CairnAtomicGuardian.RemainingAt(until, CairnAtomicGuardian.Now))) return false;", String.raw`      for (int index = 0; index < pumps.Length; index++) {
        bool ended = pumps[index] == null || pumps[index].Join((int)CairnAtomicGuardian.RemainingAt(until, CairnAtomicGuardian.Now));
        CairnAtomicSession.Diagnostic("pump-drain", "slot=" + index + ";ended=" + ended + ";failed=" + failed);
        if (!ended) return false;
      }`],
  ["          } catch { failed = true; fail(); }", "          } catch (Exception failure) { CairnAtomicSession.Diagnostic(\"pump-failure\", failure.ToString()); failed = true; fail(); }"],
  ["      } catch { state.Cancel(CairnAtomicGuardian.Now); }\n    }\n    bool Permit", "      } catch (Exception failure) { CairnAtomicSession.Diagnostic(\"input-failure\", failure.ToString()); state.Cancel(CairnAtomicGuardian.Now); }\n    }\n    bool Permit"],
];
