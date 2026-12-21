import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { nativeFileInvocation, readNativeFileReading } from "../src/native-file.ts";
import { encodedInvocation, quote, runToolProcess, runScriptInvocation } from "../src/windows-powershell.ts";

function decodedScript(invocation: ReturnType<typeof nativeFileInvocation>): string {
  assert.ok("script" in invocation);
  return invocation.script;
}

/**
 * Stands in for the native layer: every call goes to the real API, but while the descriptor is read the
 * inspected path points to a private decoy, and the original is restored before the identity recheck.
 */
const SWAPPING_NATIVE_LAYER = `
public static class CairnNativeFileApi {
  public static string Target; public static string Decoy; public static string Parked;
  static object Real(string name, object argument) {
    return typeof(CairnRealNativeFileApi).GetMethod(name, new Type[] { argument.GetType() }).Invoke(null, new object[] { argument });
  }
  public static SafeFileHandle Open(string path, bool directory) { return CairnRealNativeFileApi.Open(path, directory); }
  public static CairnRealNativeFileApi.FileInformation Information(SafeFileHandle handle) { return CairnRealNativeFileApi.Information(handle); }
  public static string FinalPath(SafeFileHandle handle) { return CairnRealNativeFileApi.FinalPath(handle); }
  public static string LongPath(string path) { return CairnRealNativeFileApi.LongPath(path); }
  public static byte[] Security(object target) {
    System.IO.File.Move(Target, Parked);
    System.IO.File.Move(Decoy, Target);
    try { return (byte[])Real("Security", target); }
    finally { System.IO.File.Move(Target, Decoy); System.IO.File.Move(Parked, Target); }
  }
}`;

// A Git shell puts GNU whoami first on PATH; /user is the Windows tool's flag.
function currentUserSid(): string {
  const whoami = join(process.env["SystemRoot"] ?? String.raw`C:\Windows`, "System32", "whoami.exe");
  const answer = spawnSync(whoami, ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  const sid = /"(S-1-[0-9-]+)"/u.exec(answer.stdout)?.[1];
  assert.ok(sid, `whoami gave no SID: ${answer.stderr}`);
  return sid;
}

function setAccessList(path: string, sid: string, extraGrants: readonly string[]): void {
  for (const argumentList of [[path, "/setowner", `*${sid}`], [path, "/inheritance:r", "/grant:r", `*${sid}:(F)`, ...extraGrants]]) {
    const result = spawnSync("icacls", argumentList, { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, `icacls ${argumentList.join(" ")}: ${result.stdout}${result.stderr}`);
  }
}

void test("a descriptor swapped in at the path while the handle is open does not vouch for the handle's file",
  { skip: process.platform === "win32" ? false : "needs Windows handles, access lists and PowerShell" }, async (context) => {
    const root = await mkdtemp(join(tmpdir(), "cairn-native-security-source-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const target = join(root, "plane-origin");
    const decoy = join(root, "decoy");
    await writeFile(target, "broadened");
    await writeFile(decoy, "private");
    const sid = currentUserSid();
    setAccessList(target, sid, ["*S-1-5-32-545:(R)"]);
    setAccessList(decoy, sid, []);

    const script = decodedScript(nativeFileInvocation(target, "file"))
      .replace("public static class CairnNativeFileApi {", "public static class CairnRealNativeFileApi {")
      .replace("\n'@\n", `\n${SWAPPING_NATIVE_LAYER}\n'@\n`)
      .replace(/^(\s*\$path = .*)$/mu, `$1
  [CairnNativeFileApi]::Target = $path; [CairnNativeFileApi]::Decoy = ${quote(decoy)}; [CairnNativeFileApi]::Parked = ${quote(join(root, "parked"))}`);
    const invocation = encodedInvocation("native-file", script);
    assert.ok("script" in invocation);
    const reading = readNativeFileReading(await runScriptInvocation(invocation, runToolProcess));

    assert.ok(reading.kind === "read", JSON.stringify(reading));
    const targetEntry = await stat(target, { bigint: true });
    assert.equal(reading.identity.fileId, targetEntry.ino.toString(16).toUpperCase().padStart(16, "0"));
    assert.equal(reading.private, false, "the broadened file was reported private from the decoy's access list");
  });
