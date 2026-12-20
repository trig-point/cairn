import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { test } from "node:test";
import { launcherJobLines } from "../src/windows-job.ts";
import { parseWindowsTaskName } from "../src/windows-task-name.ts";
const dotnet = spawnSync("dotnet", ["--list-sdks"], { encoding: "utf8", env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1" }, windowsHide: true });
const sdk = /^(\S+) \[([^\]]+)\]$/mu.exec(dotnet.stdout ?? "");
void test("the actual launcher job type recovers from captured AlreadyExists and bounds both waits on a stepped clock", { skip: sdk === null ? "local .NET SDK required for injected-kernel tests" : false }, () => {
  const name = parseWindowsTaskName("cairn.sidecar");
  assert.equal(typeof name, "string");
  if (typeof name !== "string") throw new Error(name.message);
  const load = launcherJobLines(name, () => "").find((line) => line.includes("FromBase64String('"));
  assert.ok(load); const encoded = load.split("FromBase64String('")[1]!.split("'")[0]!;
  const source = gunzipSync(Buffer.from(encoded, "base64")).toString("utf8");
  assert.ok(sdk);
  const installed = [...execFileSync("dotnet", ["--list-runtimes"], { encoding: "utf8", windowsHide: true }).matchAll(/^Microsoft.NETCore.App (\S+) \[([^\]]+)\]$/gmu)];
  const packs = join(sdk[2]!, "..", "packs", "Microsoft.NETCore.App.Ref");
  const pack = readdirSync(packs).sort((left, right) => right.localeCompare(left, "en", { numeric: true })).find((version) => installed.some((runtime) => runtime[1]!.split(".")[0] === version.split(".")[0]) && existsSync(join(packs, version, "ref", `net${version.split(".")[0]}.0`)));
  assert.ok(pack, "an installed runtime needs a matching reference-pack major");
  const runtime = installed.find((candidate) => candidate[1]!.split(".")[0] === pack.split(".")[0])!;
  const assemblies = join(packs, pack, "ref", `net${pack.split(".")[0]}.0`);
  const directory = mkdtempSync(join(tmpdir(), "cairn-job-clock-"));
  try {
    const program = join(directory, "Check.cs"), binary = join(directory, "Check.dll");
    writeFileSync(program, source + `
public static class Check {
  static void Require(bool condition, string message) { if (!condition) throw new Exception(message); }
  static Exception InvokeFailure(System.Reflection.MethodInfo method, object[] arguments) {
    try { method.Invoke(null, arguments); } catch (System.Reflection.TargetInvocationException failure) { return failure.InnerException; }
    throw new Exception("expected refusal");
  }
  public static void Main() {
    var fresh = typeof(CairnTaskJob).GetMethod("CreateFreshJob");
    Require(fresh != null, "captured AlreadyExists is refused immediately: launcher has no bounded fresh-job retry");
    var gone = typeof(CairnTaskJob).GetMethod("WaitUntilGone", new Type[] { typeof(string), typeof(Func<IntPtr>), typeof(Action<IntPtr>), typeof(Func<long>), typeof(Action), typeof(int) });
    Require(gone != null, "replacement can start before the old named job disappears");
    long clock = 0; int attempts = 0; int closed = 0; int error = 183;
    Func<IntPtr> create = () => { attempts++; error = attempts <= 2 ? 183 : 0; return new IntPtr(attempts); };
    Action<IntPtr> close = handle => { Require(handle.ToInt64() <= 2, "fresh handle must stay open"); closed++; };
    Action wait = () => { Require(closed == attempts, "existing handle must close before waiting"); clock += 5; };
    var owned = (IntPtr)fresh.Invoke(null, new object[] { "captured-job", create, new Func<int>(() => error), close, new Func<long>(() => clock), wait, 15 });
    Require(owned.ToInt64() == 3 && attempts == 3 && closed == 2, "teardown overlap must recover with a fresh job");
    var immediate = (IntPtr)fresh.Invoke(null, new object[] { "absent-job", new Func<IntPtr>(() => new IntPtr(7)), new Func<int>(() => 0), new Action<IntPtr>(handle => { throw new Exception("fresh handle must stay open"); }), new Func<long>(() => 0), new Action(() => { throw new Exception("fresh job must not wait"); }), 15 });
    Require(immediate.ToInt64() == 7, "first start must retain its fresh job");
    gone.Invoke(null, new object[] { "absent-job", new Func<IntPtr>(() => IntPtr.Zero), new Action<IntPtr>(handle => { throw new Exception("absent job has no handle to close"); }), new Func<long>(() => 0), new Action(() => { throw new Exception("absent job must not wait"); }), 15 });
    clock = 0; attempts = 0; closed = 0;
    create = () => { attempts++; return new IntPtr(1); };
    close = handle => closed++;
    var timeout = InvokeFailure(fresh, new object[] { "foreign-job", create, new Func<int>(() => 183), close, new Func<long>(() => clock), new Action(() => clock += 5), 10 });
    Require(timeout.Message.Contains("already exists") && attempts == 3 && closed == 3, "persistent job must refuse at deadline without retaining handles");
    attempts = 0;
    create = () => { attempts++; return IntPtr.Zero; };
    var denied = InvokeFailure(fresh, new object[] { "denied-job", create, new Func<int>(() => 5), close, new Func<long>(() => 0), new Action(() => { throw new Exception("must not wait after denied create"); }), 10 });
    Require(denied.Message.Contains("(5)") && attempts == 1, "non-AlreadyExists must fail immediately");
    clock = 0; attempts = 0; closed = 0;
    Func<IntPtr> open = () => { attempts++; return attempts <= 2 ? new IntPtr(9) : IntPtr.Zero; };
    gone.Invoke(null, new object[] { "old-job", open, close, new Func<long>(() => clock), new Action(() => { Require(closed == attempts, "reader must close before waiting"); clock += 5; }), 15 });
    Require(attempts == 3 && closed == 2, "replacement must observe job disappearance");
    clock = 0; attempts = 0; closed = 0;
    open = () => { attempts++; return new IntPtr(9); };
    var remains = InvokeFailure(gone, new object[] { "old-job", open, close, new Func<long>(() => clock), new Action(() => clock += 5), 10 });
    Require(remains.Message.Contains("still exists") && attempts == 3 && closed == 3, "persistent named job must block replacement");
    open = () => { throw new Exception("unreadable job"); };
    var unreadable = InvokeFailure(gone, new object[] { "old-job", open, close, new Func<long>(() => 0), new Action(() => { throw new Exception("must not wait after unreadable open"); }), 10 });
    Require(unreadable.Message == "unreadable job", "unreadable must never mean absent");
    Console.WriteLine("fresh-job recovery; persistent-job refusal; failed-create refusal; observed disappearance; deadline refusal; unreadable refusal");
  }
}
`);
    writeFileSync(join(directory, "Check.runtimeconfig.json"), JSON.stringify({ runtimeOptions: { framework: { name: "Microsoft.NETCore.App", version: runtime[1] } } }));
    const environment = { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1", DOTNET_CLI_HOME: directory };
    const references = readdirSync(assemblies).filter((file) => file.endsWith(".dll")).map((file) => `-r:${join(assemblies, file)}`);
    execFileSync("dotnet", [join(sdk[2]!, sdk[1]!, "Roslyn", "bincore", "csc.dll"), "-nologo", "-target:exe", `-out:${binary}`, ...references, program], { env: environment, encoding: "utf8", windowsHide: true });
    let output = "";
    try { output = execFileSync("dotnet", [binary], { env: environment, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); }
    catch (error) { assert.fail(String((error as { stderr?: string }).stderr ?? error)); }
    assert.match(output, /fresh-job recovery; persistent-job refusal/u);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
