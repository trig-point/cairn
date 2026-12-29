import assert from "node:assert/strict";
import { test } from "node:test";
import { sweepTunnelStrays, type ServiceTarget, type TunnelStrayInput, type TunnelStraySweep } from "@cairn/host-service";
import { clearTunnelStrays } from "../src/tunnel-strays.ts";

const TUNNEL_ID = "c7fd9966-f11b-45f6-82f1-69a4c274a168";
const CONFIG = { tunnel: { name: "cairn-replica", id: TUNNEL_ID } };
const CLOUDFLARED = "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe";
const STRAY = { pid: 16708, parentPid: 14256, createdAt: "2026-10-15T16:58:05.5044020Z", executablePath: CLOUDFLARED,
  commandLine: `"${CLOUDFLARED}" --config C:\\cairn\\cloudflared.yml tunnel run ${TUNNEL_ID}`, ownerSid: "S-1-5-21-1111111111-2222222222-3333333333-1001" };
const task = (taskName: string): ServiceTarget => ({ kind: "windows-task", taskName });
const TARGETS = [task("cairn.sidecar"), task("cairn.herdr"), task("cairn.connector"), task("cairn.tunnel"), task("cairn.sidecar"), task("cairn.backup-corpus")];
const BASE = { config: CONFIG, tunnelConfigPath: "C:\\cairn\\cloudflared.yml", programs: [CLOUDFLARED], launchers: ["launcher text"], targets: TARGETS };

function sweeper(result: TunnelStraySweep) {
  const inputs: TunnelStrayInput[] = [];
  return { inputs, sweep: (input: TunnelStrayInput) => { inputs.push(input); return Promise.resolve(result); } };
}

void test("on Windows the launcher's command is checked, every Cairn task is read once with the tunnel's first, and each stray is printed", async () => {
  const { inputs, sweep } = sweeper({ outcomes: [{ process: STRAY, outcome: "ended" }, { process: { ...STRAY, pid: 16709 }, outcome: "gone" }], reported: [] });
  const printed: string[] = [];
  await clearTunnelStrays({ ...BASE, platform: "win32", sweep, print: (line) => printed.push(line) });
  assert.deepEqual(inputs, [{
    tunnelIdentifiers: [TUNNEL_ID, "cairn-replica"], taskNames: ["cairn.tunnel", "cairn.sidecar", "cairn.herdr", "cairn.connector", "cairn.backup-corpus"],
    command: { arguments: ["--config", "C:\\cairn\\cloudflared.yml", "tunnel", "run", TUNNEL_ID], programs: [CLOUDFLARED], launchers: ["launcher text"] },
  }]);
  assert.deepEqual(printed, [
    "Ended stray tunnel process 16708 (started 2026-10-15T16:58:05.5044020Z).",
    "Stray tunnel process 16709 (started 2026-10-15T16:58:05.5044020Z) exited before it was ended.",
  ]);
});

void test("a running tunnel in its own task job is not ended by sweepTunnelStrays", async () => {
  const ownedTunnel = { ...STRAY, pid: 22100 };
  const endedPids: number[] = [];
  const printed: string[] = [];
  await clearTunnelStrays({
    ...BASE,
    platform: "win32",
    print: (line) => printed.push(line),
    sweep: (input) => sweepTunnelStrays(input, {
      processes: () => Promise.resolve({ userSid: STRAY.ownerSid, processes: [ownedTunnel, STRAY] }),
      jobs: (taskName) => Promise.resolve(taskName === "cairn.tunnel"
        ? { job: "present", processes: [{ pid: ownedTunnel.pid, parentPid: ownedTunnel.parentPid, executablePath: ownedTunnel.executablePath, commandLine: ownedTunnel.commandLine, createdAt: ownedTunnel.createdAt }] }
        : { job: "absent" }),
      end: (processes) => {
        endedPids.push(...processes.map((process) => process.pid));
        return Promise.resolve({ outcomes: processes.map((process) => ({ pid: process.pid, outcome: "ended" as const })) });
      },
    }),
  });
  assert.deepEqual(endedPids, [STRAY.pid], "only the stray outside cairn.tunnel's job is ended");
  assert.equal(printed.some((line) => line.includes(String(ownedTunnel.pid))), false);
});
