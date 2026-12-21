import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pollAgain } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { OwnedCorpusDefinition } from "../src/corpus-launch.ts";
import type { RestartClock } from "../src/corpus-restart-clock.ts";
import { MuxSession, openCorpusControl, readConsistentSnapshot, systemRestartClock } from "../src/corpus-restart-control.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";

const owner = (id: string) => ({ server_id: id });
const pair = (statusIds: readonly string[], listIds: readonly string[] | null) => ({ status: { servers: statusIds.map(owner) }, list: listIds === null ? null : listIds.map(owner) });

void test("R3 a status and owner list that disagree because an owner was admitted between the reads are read again (red: the first split pair is returned)", async () => {
  const reads = [pair(["a"], ["a", "a-r1"]), pair(["a", "a-r1"], ["a", "a-r1"])];
  let taken = 0;
  const result = await readConsistentSnapshot(() => Promise.resolve(reads[taken++]!));
  assert.equal(taken, 2); assert.deepEqual(result, reads[1]);
});

const SESSION_OPTIONS = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const FAKE = fileURLToPath(new URL("./support/corpus-mux-fake.mjs", import.meta.url));
const instantly: RestartClock = { now: () => 0, after: () => Promise.resolve() };
/** Waits never pass until the test opens it, so the control can start before the bound under test is spent. */
function gated(): RestartClock & { open(): void } {
  let open = false;
  return { now: () => 0, after: () => (open ? Promise.resolve() : new Promise<void>(() => undefined)), open: () => { open = true; } };
}

async function openFake(context: { after(callback: () => Promise<void>): void }, tools: Record<string, { text: string; isError?: boolean }>, clock: RestartClock = systemRestartClock, extras: object = {}) {
  const root = await mkdtemp(join(tmpdir(), "cairn-mux-fake-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const scenario = join(root, "scenario.json");
  await writeFile(scenario, JSON.stringify({ status: { servers: [] }, tools, ...extras }));
  const definition = { prefix: [process.execPath, FAKE, scenario] } as unknown as OwnedCorpusDefinition;
  const control = await openCorpusControl(definition, root, clock, BACKUP_TEST_HANG_CEILING_MILLISECONDS);
  context.after(() => control.close());
  return control;
}

void test("R3 a tool that answers with an error, or a restart that names another owner, is a failure (red: the error text was parsed as data, a mismatched acknowledgement passed)", { skip: process.platform === "win32" ? "The corpus mux launch is macOS-only" : false }, async context => {
  const failing = await openFake(context, { mux_list: { text: "[]", isError: true } });
  await assert.rejects(failing.snapshot(), /Mux tool mux_list failed/u);
  const mismatched = await openFake(context, { mux_restart: { text: JSON.stringify({ ok: true, server_id: "other" }) } });
  await assert.rejects(mismatched.restart("expected"), /not acknowledged/u);
  const refused = await openFake(context, { mux_restart: { text: JSON.stringify({ ok: false, server_id: "expected" }) } });
  await assert.rejects(refused.restart("expected"), /not acknowledged/u);
  const acknowledged = await openFake(context, { mux_restart: { text: JSON.stringify({ ok: true, server_id: "expected" }) } });
  await acknowledged.restart("expected");
});

void test("R3 a restart accepts the pinned mux's isolated replacement suffix and refuses other owner IDs", { ...SESSION_OPTIONS, skip: process.platform === "win32" ? "The corpus mux launch is macOS-only" : false }, async context => {
  const original = "isolated-71d2c56a8cea2a43";
  for (const [requested, returned] of [[original, `${original}-r2`], [`${original}-r1`, `${original}-r2`], [`${original}-r2`, original]]) {
    const replacement = await openFake(context, { mux_restart: { text: JSON.stringify({ ok: true, protocol_era: "", server_id: returned }) } });
    await replacement.restart(requested!);
  }
  for (const returned of ["isolated-3132584fcdd0aba3-r2", `${original}-r0`, `${original}-r1-r2`]) {
    const mismatched = await openFake(context, { mux_restart: { text: JSON.stringify({ ok: true, protocol_era: "", server_id: returned }) } });
    await assert.rejects(mismatched.restart(original), /not acknowledged/u);
  }
});

void test("R3 a read tool is bounded by the allowance and a restart is not (red: a reply after the bound was accepted, or a restart was cut off)", { skip: process.platform === "win32" ? "The corpus mux launch is macOS-only" : false }, async context => {
  const clock = gated();
  const control = await openFake(context, { mux_list: { text: "[]" }, mux_restart: { text: JSON.stringify({ ok: true, server_id: "expected" }) } }, clock);
  clock.open();
  await assert.rejects(control.snapshot(), /timed out/u);
  await control.restart("expected");
});

void test("R8 a control server that never answers initialize is a refusal at the allowance, with the session closed (red: the command waited for ever holding the lock)", { ...SESSION_OPTIONS, skip: process.platform === "win32" ? "CAI-3649: cleanup kill masks initialize timeout" : false }, async context => {
  await assert.rejects(openFake(context, {}, instantly, { hangInitialize: true }), /initialize timed out/u);
});

const invoke = (script: string, ...args: string[]) => ({ command: process.execPath, args: ["-e", script, ...args], env: {} });

void test("R8 a child that leaves a partial last line fails the request instead of crashing the process (red: an uncaught SyntaxError)", SESSION_OPTIONS, async () => {
  const session = new MuxSession(invoke("process.stdout.write('{\"jsonrpc\":\"2.0\",\"id\":1,\"res')"), tmpdir());
  await assert.rejects(session.initialize(), /Mux session closed/u);
  await session.closed;
});

void test("R8 a child that stops reading its input fails the request instead of crashing the process (red: an uncaught EPIPE)", SESSION_OPTIONS, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-mux-session-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const marker = join(root, "closed");
  const session = new MuxSession(process.platform === "win32" ? { command: join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"), args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(`Add-Type 'using System; using System.Runtime.InteropServices; public static class ClosedInput { [DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int kind); [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr handle); }'; if (-not [ClosedInput]::CloseHandle([ClosedInput]::GetStdHandle(-10))) { throw 'stdin close failed' }; [IO.File]::WriteAllText('${marker.replaceAll("'", "''")}', 'x'); [Threading.ManualResetEvent]::new($false).WaitOne() | Out-Null`, "utf16le").toString("base64")], env: windowsChildVariables(process.env) } : invoke("require('fs').closeSync(0); require('fs').writeFileSync(process.argv[1], 'x'); setInterval(() => undefined, 1e6)", marker), tmpdir());
  while (!existsSync(marker)) await pollAgain(5);
  await assert.rejects(session.initialize(), /Mux session closed/u);
  await session.close(instantly, 0);
});
