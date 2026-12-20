import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readCloudflaredProcesses, sweepTunnelStrays, type TunnelProcess, type TunnelProcessReading, type TunnelStrayReaders } from "../src/windows-tunnel-strays.ts";
import type { TaskJobReading } from "../src/windows-job.ts";
import type { ToolRun } from "../src/launchd.ts";

// The Windows replica host at 9449e7aa, 2026-10-15 (stray-cloudflared-read.json, tunnel-disposition-native.json, restart-tunnel-a2.json); home paths shortened.
const TUNNEL_ID = "c7fd9966-f11b-45f6-82f1-69a4c274a168";
const CLOUDFLARED = "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe";
const TUNNEL_COMMAND = `"${CLOUDFLARED}" --config C:\\cairn\\cloudflared.yml tunnel run ${TUNNEL_ID}`;
const ADMIN_SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const OTHER_SID = "S-1-5-18";
const STRAY: TunnelProcess = { pid: 16708, parentPid: 14256, createdAt: "2026-10-15T16:58:05.5044020Z", executablePath: CLOUDFLARED, commandLine: TUNNEL_COMMAND, ownerSid: ADMIN_SID };
const JOB_PROGRAM: TunnelProcess = { pid: 7888, parentPid: 6904, createdAt: "2026-10-15T19:59:54.2309190Z", executablePath: CLOUDFLARED, commandLine: TUNNEL_COMMAND, ownerSid: ADMIN_SID };
const LAUNCHER = {
  pid: 6904, parentPid: 3176, executablePath: "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  commandLine: "\"powershell.exe\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"C:\\cairn\\launchers\\cairn.tunnel.ps1\"",
};
const TUNNEL_JOB: TaskJobReading = { job: "present", processes: [LAUNCHER, { pid: JOB_PROGRAM.pid, parentPid: JOB_PROGRAM.parentPid, executablePath: CLOUDFLARED, commandLine: TUNNEL_COMMAND }] };
const TASKS = ["cairn.tunnel", "cairn.sidecar", "cairn.relay"];
const TUNNEL_NAME = "cairn-replica";
const COMMAND = { arguments: ["--config", "C:\\cairn\\cloudflared.yml", "tunnel", "run", TUNNEL_ID], programs: [CLOUDFLARED], launchers: [] };
const INPUT = { tunnelIdentifiers: [TUNNEL_ID, TUNNEL_NAME], taskNames: TASKS, command: COMMAND };

type Recorded = { jobsRead: string[]; ended: TunnelProcess[][] };

function readers(processes: TunnelProcessReading, jobs: Readonly<Record<string, TaskJobReading>>, recorded: Recorded, endOutcome: "ended" | "gone" | "running" = "ended"): TunnelStrayReaders {
  return {
    processes: () => Promise.resolve(processes),
    jobs: (taskName) => { recorded.jobsRead.push(taskName); return Promise.resolve(jobs[taskName] ?? { job: "absent" }); },
    end: (targets) => { recorded.ended.push([...targets]); return Promise.resolve({ outcomes: targets.map((process) => ({ pid: process.pid, outcome: endOutcome })) }); },
  };
}

const sweep = (processes: TunnelProcessReading, jobs: Readonly<Record<string, TaskJobReading>>, recorded: Recorded, endOutcome?: "ended" | "gone" | "running") =>
  sweepTunnelStrays(INPUT, readers(processes, jobs, recorded, endOutcome));

void test("the stray outside every job is ended and the job program is kept", async () => {
  const recorded: Recorded = { jobsRead: [], ended: [] };
  const result = await sweep({ userSid: ADMIN_SID, processes: [STRAY, JOB_PROGRAM] }, { "cairn.tunnel": TUNNEL_JOB }, recorded);
  assert.deepEqual(result, { outcomes: [{ process: STRAY, outcome: "ended" }], reported: [] });
  assert.deepEqual(recorded.ended, [[STRAY]]);
  assert.deepEqual(recorded.jobsRead, TASKS, "a stray is outside every Cairn task job, not only the tunnel's");
});

void test("a stray owned by another user is reported and never ended", async () => {
  const recorded: Recorded = { jobsRead: [], ended: [] };
  const result = await sweep({ userSid: ADMIN_SID, processes: [{ ...STRAY, ownerSid: OTHER_SID }, JOB_PROGRAM] }, { "cairn.tunnel": TUNNEL_JOB }, recorded);
  assert.ok(result.refusal !== undefined);
  assert.match(result.refusal, /16708/u);
  assert.match(result.refusal, /2026-10-15T16:58:05\.5044020Z/u);
  assert.match(result.refusal, /another user/u);
  assert.deepEqual(recorded.ended, []);
});

void test("a same-user stray is not ended while another stray must be refused", async () => {
  const recorded: Recorded = { jobsRead: [], ended: [] };
  const foreign = { ...STRAY, pid: 16900, ownerSid: OTHER_SID };
  const result = await sweep({ userSid: ADMIN_SID, processes: [STRAY, foreign] }, {}, recorded);
  assert.ok(result.refusal !== undefined);
  assert.match(result.refusal, /16900/u);
  assert.deepEqual(recorded.ended, []);
});

void test("unreadable cloudflared without Cairn arguments is ignored while a matching command with missing fields is refused", async () => {
  const foreign = { ...STRAY, ownerSid: OTHER_SID, commandLine: "", executablePath: "" };
  const recorded: Recorded = { jobsRead: [], ended: [] };
  assert.deepEqual(await sweep({ userSid: ADMIN_SID, processes: [foreign, { ...foreign, pid: 16900, executablePath: CLOUDFLARED }] }, {}, recorded), { outcomes: [], reported: [] });
  assert.deepEqual(recorded.ended, []);
  for (const unreadable of [{ ...STRAY, ownerSid: null }, { ...STRAY, executablePath: "" }]) {
    const recorded: Recorded = { jobsRead: [], ended: [] };
    const result = await sweep({ userSid: ADMIN_SID, processes: [unreadable] }, {}, recorded);
    assert.ok(result.refusal !== undefined, JSON.stringify(unreadable));
    assert.match(result.refusal, /16708/u);
    assert.match(result.refusal, /unreadable/u);
    assert.deepEqual(recorded.ended, []);
  }
});

void test("a failed process read or job read fails the sweep by name", async () => {
  const processFailure = await sweep({ failure: { step: "list-processes", message: "Get-CimInstance failed" } }, {}, { jobsRead: [], ended: [] });
  assert.ok(processFailure.refusal !== undefined);
  assert.match(processFailure.refusal, /list-processes: Get-CimInstance failed/u);
  const recorded: Recorded = { jobsRead: [], ended: [] };
  const jobFailure = await sweep({ userSid: ADMIN_SID, processes: [STRAY, JOB_PROGRAM] }, { "cairn.tunnel": { failure: { step: "open-job", message: "access denied" } } }, recorded);
  assert.ok(jobFailure.refusal !== undefined);
  assert.match(jobFailure.refusal, /cairn\.tunnel/u);
  assert.match(jobFailure.refusal, /access denied/u);
  assert.deepEqual(recorded.ended, []);
});

void test("a cloudflared for another tunnel is ignored; the id must be a whole argument; another run of this tunnel is reported", async () => {
  const recorded: Recorded = { jobsRead: [], ended: [] };
  const other = { ...STRAY, pid: 4000, commandLine: `"${CLOUDFLARED}" tunnel run 11111111-2222-4333-8444-555555555555` };
  const prefixed = { ...STRAY, pid: 4001, commandLine: `"${CLOUDFLARED}" tunnel run ${TUNNEL_ID}-old` };
  const uppercase = { ...STRAY, pid: 4002, commandLine: `"${CLOUDFLARED}" tunnel run ${TUNNEL_ID.toUpperCase()}` };
  const result = await sweep({ userSid: ADMIN_SID, processes: [other, prefixed, uppercase] }, {}, recorded);
  assert.deepEqual(result, { outcomes: [], reported: [uppercase] });
});

void test("a stray that exits before it is ended is reported as gone; one that keeps running fails the sweep", async () => {
  const gone = await sweep({ userSid: ADMIN_SID, processes: [STRAY] }, {}, { jobsRead: [], ended: [] }, "gone");
  assert.deepEqual(gone, { outcomes: [{ process: STRAY, outcome: "gone" }], reported: [] });
  const running = await sweep({ userSid: ADMIN_SID, processes: [STRAY] }, {}, { jobsRead: [], ended: [] }, "running");
  assert.ok(running.refusal !== undefined);
  assert.match(running.refusal, /16708.*still running/u);
});

function answering(answer: unknown, capture: (script: string) => void = () => undefined) {
  return (_executable: string, argumentList: readonly string[]): Promise<ToolRun> => {
    capture(readFileSync(argumentList.at(-1)!, "utf8").replace(/^\uFEFF/u, ""));
    return Promise.resolve({ exitCode: 0, stdout: `cairn-task-result:${JSON.stringify(answer)}\r\n`, stderr: "" });
  };
}

void test("a process read answer that does not parse is a failure, never an empty list", async () => {
  for (const answer of [
    { status: "read", processes: [] },
    { status: "read", userSid: "", processes: [] },
    { status: "read", userSid: ADMIN_SID },
    { status: "read", userSid: ADMIN_SID, processes: [{ ...STRAY, pid: 0 }] },
    { status: "read", userSid: ADMIN_SID, processes: [{ ...STRAY, createdAt: "" }] },
    { status: "read", userSid: ADMIN_SID, processes: [{ ...STRAY, ownerSid: 7 }] },
    { status: "failed", step: "list-processes", message: "boom" },
  ]) {
    const reading = await readCloudflaredProcesses(answering(answer));
    assert.ok("failure" in reading, JSON.stringify(answer));
  }
});

void test("a stray whose owner or command line changed under the same start time is not ended", async () => {
  const recorded: Recorded = { jobsRead: [], ended: [] };
  const result = await sweepTunnelStrays(INPUT, {
    ...readers({ userSid: ADMIN_SID, processes: [STRAY] }, {}, recorded),
    end: () => Promise.resolve({ outcomes: [{ pid: STRAY.pid, outcome: "changed" }] }),
  });
  assert.ok(result.refusal !== undefined);
  assert.match(result.refusal, /16708.*changed/u);
});

const sweepAlone = (processes: readonly TunnelProcess[]) => sweepTunnelStrays(INPUT, readers({ userSid: ADMIN_SID, processes }, {}, { jobsRead: [], ended: [] }));

void test("only the launcher's exact command is ended; a run of this tunnel with other flags or a name selector is reported", async () => {
  const others = [
    `"${CLOUDFLARED}" tunnel --config C:\\cairn\\cloudflared.yml --no-autoupdate run ${TUNNEL_ID}`,
    `"${CLOUDFLARED}" --loglevel info tunnel run --protocol http2 ${TUNNEL_ID}`,
    `"${CLOUDFLARED}" tunnel run ${TUNNEL_NAME}`,
  ].map((commandLine, index) => ({ ...STRAY, pid: 7000 + index, commandLine }));
  assert.deepEqual(await sweepAlone([STRAY, ...others]), { outcomes: [{ process: STRAY, outcome: "ended" }], reported: others });
});
