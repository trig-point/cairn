import assert from "node:assert/strict";
import { windowsProcessStatusScript } from "../../src/windows-process-end.ts";

export function statusScriptWithUncertainGetters(): string {
  const lookup = "$process = [Diagnostics.Process]::GetProcessById($processId)";
  const script = windowsProcessStatusScript([10, 11, 12, 13, 14, 15]);
  assert.ok(script.includes(lookup));
  return `Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
public sealed class CairnStatusFixture : IDisposable {
  private readonly int scenario;
  public CairnStatusFixture(int scenario) { this.scenario = scenario; }
  public IntPtr Handle {
    get {
      if (scenario == 12) throw new Win32Exception(5);
      return scenario == 11 ? IntPtr.Zero : new IntPtr(1);
    }
  }
  public DateTime StartTime { get { return new DateTime(2026, 9, 27, 20, 59, 59, DateTimeKind.Utc); } }
  public object HasExited {
    get {
      if (scenario == 10) throw new InvalidOperationException("exit check failed");
      if (scenario == 15) return null;
      return scenario == 13;
    }
  }
  public void Dispose() { }
}
'@
${script.replace(lookup, "$process = [CairnStatusFixture]::new($processId)")}`;
}

export const expectedGetterRows = [
  { pid: 10, kind: "unread", reason: "identity-unreadable", read: "exit-state", exceptionType: "System.InvalidOperationException" },
  { pid: 11, kind: "unread", reason: "identity-unreadable", read: "handle", exceptionType: "System.Management.Automation.RuntimeException" },
  { pid: 12, kind: "unread", reason: "access-denied", read: "handle", exceptionType: "System.ComponentModel.Win32Exception" },
  { pid: 13, kind: "absent" },
  { pid: 14, kind: "identity", startedAt: "2026-09-27T20:59:59.0000000Z" },
  { pid: 15, kind: "unread", reason: "identity-unreadable", read: "exit-state", exceptionType: "System.Management.Automation.RuntimeException" },
];
