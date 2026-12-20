import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sweepTunnelStrays, type ServiceDefinition, type TunnelProcess, type TunnelStrayInput } from "@cairn/host-service";
import { readInstallRecord, writeInstallRecord } from "../src/host-install-record.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { applyThenClearTunnelStrays } from "../src/tunnel-strays.ts";

const TUNNEL_ID = "c7fd9966-f11b-45f6-82f1-69a4c274a168";
const TUNNEL_CONFIG = "C:\\cairn\\cloudflared.yml";
const OLD = "C:\\old\\cloudflared.exe";
const NEW = "C:\\new\\cloudflared.exe";
const USER = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const TUNNEL = { kind: "windows-task" as const, taskName: "cairn.tunnel" };
// The two lines the cairn.tunnel launcher renders, written out by hand.
const definitions = (program: string): ServiceDefinition[] => [
  { path: "windows-task:\\cairn.tunnel", text: "Task/Settings/Enabled=dHJ1ZQ==" },
  { path: "C:\\launchers\\cairn.tunnel.ps1", text: ["# launcher", `$program = '${program}'`, `$programArguments = @('--config', '${TUNNEL_CONFIG}', 'tunnel', 'run', '${TUNNEL_ID}')`].join("\r\n") },
];
const ORPHAN: TunnelProcess = { pid: 16708, parentPid: 14256, createdAt: "2026-10-15T16:58:05.5044020Z", executablePath: OLD, commandLine: `"${OLD}" --config ${TUNNEL_CONFIG} tunnel run ${TUNNEL_ID}`, ownerSid: USER };

async function withRecord(body: (path: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "cairn-tunnel-evidence-"));
  try {
    const path = join(root, "install-record.json");
    await writeInstallRecord(path, { version: 1, services: { "cairn.tunnel": { target: TUNNEL, recorded: definitions(OLD), pending: null, adopted: false, appliedDigest: null } }, pendingRestarts: [], tunnelDigest: null });
    await body(path);
  } finally { await rm(root, { recursive: true, force: true }); }
}

/** One install run as install-host drives it: the apply step records the new launcher the way applyServicePlan does. */
async function install(path: string, readFails: boolean, ended: number[]) {
  const record = await readInstallRecord(path, []);
  const printed: string[] = [];
  const persist = () => writeInstallRecord(path, record);
  const sweep = (input: TunnelStrayInput) => sweepTunnelStrays(input, {
    processes: () => Promise.resolve(readFails ? { failure: { step: "list-processes", message: "Get-CimInstance failed" } } : { userSid: USER, processes: [ORPHAN] }),
    jobs: () => Promise.resolve({ job: "absent" }),
    end: (targets) => { ended.push(...targets.map((target) => target.pid)); return Promise.resolve({ outcomes: targets.map((target) => ({ pid: target.pid, outcome: "ended" as const })) }); },
  });
  const apply = async () => {
    record.services["cairn.tunnel"]!.recorded = definitions(NEW);
    record.services["cairn.tunnel"]!.pending = null;
    await persist();
  };
  const outcome = await applyThenClearTunnelStrays(apply, {
    platform: "win32", config: { tunnel: { name: "cairn-replica", id: TUNNEL_ID } }, tunnelConfigPath: TUNNEL_CONFIG, programs: [NEW],
    targets: () => [TUNNEL], record, persist, sweep, print: (line) => printed.push(line),
  }).then(() => "success", (error: unknown) => `refused: ${(error as Error).message}`);
  return { outcome, printed };
}

void test("control: after an executable change and a failed first read, the retry still ends the old executable's orphan", async () => withRecord(async (path) => {
  const ended: number[] = [];
  const first = await install(path, true, ended);
  assert.match(first.outcome, /^refused: tunnel process read failed: list-processes/u);
  const saved = JSON.parse(await readFile(path, "utf8")) as InstallRecord;
  assert.deepEqual(saved.tunnelStrayEvidence, [definitions(OLD)[1]], "the old launcher survives the refused check on disk");
  const retry = await install(path, false, ended);
  assert.equal(retry.outcome, "success");
  assert.deepEqual(ended, [ORPHAN.pid]);
  assert.deepEqual(retry.printed, [`Ended stray tunnel process 16708 (started ${ORPHAN.createdAt}).`]);
  assert.equal((JSON.parse(await readFile(path, "utf8")) as InstallRecord).tunnelStrayEvidence, undefined, "the evidence is dropped once a check succeeds");
}));
