import assert from "node:assert/strict";
import { test } from "node:test";
import { sweepTunnelStrays, type TunnelProcess, type TunnelStrayReaders } from "../src/windows-tunnel-strays.ts";

// The Windows replica's tunnel (stray-cloudflared-read.json, tunnel-disposition-native.json); home paths shortened.
const TUNNEL_ID = "c7fd9966-f11b-45f6-82f1-69a4c274a168";
const TUNNEL_NAME = "cairn-replica";
const CLOUDFLARED = "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe";
const TUNNEL_CONFIG = "C:\\cairn\\cloudflared.yml";
const ADMIN_SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";
// What the cairn.tunnel launcher runs: `& $program @programArguments`, written out by hand rather than rendered.
const ARGUMENTS = ["--config", TUNNEL_CONFIG, "tunnel", "run", TUNNEL_ID];
const ORPHAN: TunnelProcess = {
  pid: 16708, parentPid: 14256, createdAt: "2026-10-15T16:58:05.5044020Z", executablePath: CLOUDFLARED,
  commandLine: `"${CLOUDFLARED}" --config ${TUNNEL_CONFIG} tunnel run ${TUNNEL_ID}`, ownerSid: ADMIN_SID,
};
const RENAMED = "C:\\tools\\cf-2026.exe";
const RENAMED_LAUNCHER = [
  "# Launcher for the scheduled task cairn.tunnel, written by @cairn/host-service. Replace rewrites it.",
  `$program = '${RENAMED}'`,
  `$programArguments = @('--config', '${TUNNEL_CONFIG}', 'tunnel', 'run', '${TUNNEL_ID}')`,
  "while ($true) {",
  "}",
].join("\r\n");

function run(processes: readonly TunnelProcess[], command: { programs: readonly string[]; launchers: readonly string[] }, end?: TunnelStrayReaders["end"]) {
  const ended: TunnelProcess[][] = [];
  const readers: TunnelStrayReaders = {
    processes: () => Promise.resolve({ userSid: ADMIN_SID, processes }),
    jobs: () => Promise.resolve({ job: "absent" }),
    end: end ?? ((targets) => { ended.push([...targets]); return Promise.resolve({ outcomes: targets.map((process) => ({ pid: process.pid, outcome: "ended" as const })) }); }),
  };
  const input = { tunnelIdentifiers: [TUNNEL_ID, TUNNEL_NAME], taskNames: ["cairn.tunnel"], command: { arguments: ARGUMENTS, ...command } };
  return { ended, result: sweepTunnelStrays(input, readers) };
}

void test("control: a renamed cloudflared that a recorded cairn.tunnel launcher ran is ended", async () => {
  const renamed = { ...ORPHAN, pid: 9200, executablePath: RENAMED, commandLine: `"${RENAMED}" --config ${TUNNEL_CONFIG} tunnel run ${TUNNEL_ID}` };
  const { result } = run([renamed], { programs: [CLOUDFLARED], launchers: [RENAMED_LAUNCHER] });
  assert.deepEqual(await result, { outcomes: [{ process: renamed, outcome: "ended" }], reported: [] });
});

void test("control: the launcher's arguments run by an executable Cairn never configured or recorded are reported, not ended", async () => {
  const foreignBinary = { ...ORPHAN, pid: 9300, executablePath: "C:\\other\\cloudflared.exe", commandLine: `"C:\\other\\cloudflared.exe" --config ${TUNNEL_CONFIG} tunnel run ${TUNNEL_ID}` };
  const { ended, result } = run([foreignBinary], { programs: [CLOUDFLARED], launchers: [RENAMED_LAUNCHER] });
  assert.deepEqual(await result, { outcomes: [], reported: [foreignBinary] });
  assert.deepEqual(ended, []);
});


void test("the recorded launcher check accepts exactly what the tunnel task's renderer writes", async () => {
  const { createWindowsTaskServiceManager, parseWindowsTaskName, planeServiceSpecs, tunnelProgramArguments } = await import("../src/index.ts");
  const { windowsTaskXml } = await import("../src/windows-task-xml.ts");
  const { launcherRunsProgram } = await import("../src/windows-task.ts");
  const target = { kind: "windows-task" as const, taskName: "cairn.tunnel" };
  const spec = planeServiceSpecs({
    targets: { sidecar: { kind: "windows-task", taskName: "cairn.sidecar" }, tunnel: target }, nodeProgram: "C:\\node\\node.exe", repositoryRoot: "C:\\release",
    homeDirectory: "C:\\cairn-home", configHome: "C:\\cairn-home\\.config", stateHome: undefined, logDirectory: "C:\\logs",
    tunnel: { program: RENAMED, configPath: TUNNEL_CONFIG, name: TUNNEL_ID },
  }).tunnel;
  assert.deepEqual(spec.arguments, tunnelProgramArguments(TUNNEL_CONFIG, TUNNEL_ID));
  const name = parseWindowsTaskName("cairn.tunnel");
  if (typeof name !== "string") throw new Error(name.message);
  const definition = windowsTaskXml(name, "C:\\launchers\\cairn.tunnel.ps1", spec.run);
  const manager = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: "C:\\launchers",
    runTool: () => Promise.resolve({ exitCode: 0, stdout: `cairn-task-result:${JSON.stringify({ status: "rendered", definition })}\r\n`, stderr: "" }) });
  const rendered = await manager.render(spec);
  assert.equal(rendered.status, "rendered", JSON.stringify(rendered));
  if (rendered.status !== "rendered") return;
  const launcher = rendered.definitions.find((entry) => !entry.path.startsWith("windows-task:"))!.text;
  assert.equal(launcherRunsProgram(launcher, RENAMED.toUpperCase(), ARGUMENTS), true, "Windows may report the path in another case");
  assert.equal(launcherRunsProgram(launcher, CLOUDFLARED, ARGUMENTS), false);
  assert.equal(launcherRunsProgram(launcher, RENAMED, [...ARGUMENTS.slice(0, -1), TUNNEL_NAME]), false);
  assert.equal(launcherRunsProgram(launcher, "", ARGUMENTS), false);
});

const runFrom = (pid: number, executablePath: string): TunnelProcess => ({ ...ORPHAN, pid, executablePath, commandLine: `"${executablePath}" --config ${TUNNEL_CONFIG} tunnel run ${TUNNEL_ID}` });

void test("control: a path that differs only in case still matches on both routes", async () => {
  const upper = runFrom(9600, CLOUDFLARED.toUpperCase());
  assert.deepEqual(await run([upper], { programs: [CLOUDFLARED], launchers: [] }).result, { outcomes: [{ process: upper, outcome: "ended" }], reported: [] });
  const lowerRenamed = runFrom(9601, RENAMED.toLowerCase());
  assert.deepEqual(await run([lowerRenamed], { programs: [], launchers: [RENAMED_LAUNCHER] }).result, { outcomes: [{ process: lowerRenamed, outcome: "ended" }], reported: [] });
});
