import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { openAtomicSession, type AtomicClientTransport, type AtomicSession } from "../src/windows-atomic-client.ts";
import { AtomicSessionError } from "../src/windows-atomic-result.ts";
import { directoryAbsent } from "../src/windows-atomic-staged.ts";
import { verifiedAtomicReceipt } from "../src/windows-atomic-supervisor.ts";
import { quote, runScript } from "../src/windows-powershell.ts";
import { spawnAtomicTransport } from "../src/windows-atomic-transport.ts";
import { within } from "./support/atomic-session-harness.mts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS as ceiling } from "./support/hang-ceiling.mts";

const native = { skip: process.platform === "win32" ? false : "requires the Windows guardian image", timeout: ceiling };
const IMAGE = fileURLToPath(new URL("../assets/windows-atomic/cairn-atomic-launcher.exe", import.meta.url));
const BUDGET = { runMs: 60_000, callerRemainingMs: 60_000, graceMs: 10_000 };
const ECHO = "$sourceStream=[Console]::OpenStandardInput();$targetStream=[Console]::OpenStandardOutput();$buffer=New-Object byte[] 65536;while(($count=$sourceStream.Read($buffer,0,$buffer.Length)) -gt 0){$targetStream.Write($buffer,0,$count);$targetStream.Flush()};[Console]::Error.Write('done')";

type Opened = Readonly<{ session: AtomicSession; stdout: Buffer[]; stderr: Buffer[]; staged: string[] }>;

/** A session on the committed image; `adjust` lets a control replace one of the transport's observations. */
async function open(context: TestContext, source: string, adjust: (transport: AtomicClientTransport) => AtomicClientTransport = (transport) => transport): Promise<Opened> {
  const runId = randomUUID(), base = spawnAtomicTransport({ executable: IMAGE, runId });
  const staged: string[] = [];
  const transport = adjust({ ...base, verifyStaged: async (directory) => { staged.push(directory.path); await base.verifyStaged(directory); } });
  context.after(async () => { base.killGuardian(); await base.guardianExit; });
  const session = await within(context.signal, openAtomicSession({ runId, budget: BUDGET, source }, transport));
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  session.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  session.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  return { session, stdout, stderr, staged };
}

const closeError = async (session: AtomicSession, operationError?: unknown): Promise<unknown> =>
  session.close(operationError).then(() => assert.fail("the session closed clean"), (error: unknown) => error);

void test("the installer directory accepts a real session", native, async context => {
  const appData = process.env.LOCALAPPDATA;
  assert.ok(appData);
  const directory = join(appData, "Cairn");
  mkdirSync(directory, { recursive: true });
  const acl = await runScript(undefined, "installer-directory-acl", `
$acl = Get-Acl -LiteralPath ${quote(directory)} -ErrorAction Stop
$inherited = @($acl.Access | Where-Object IsInherited).Count -gt 0
Emit @{ protected = $acl.AreAccessRulesProtected; inherits = $inherited }`);
  if ("failure" in acl) assert.fail(`Could not read installer directory permissions: ${acl.failure.message}`);
  if (acl.answer.protected === true) {
    const reason = "%LOCALAPPDATA%\\Cairn has its own permissions here, the inherited case is not checked";
    if (process.env.CI) assert.fail(reason);
    context.skip(reason);
    return;
  }
  assert.equal(acl.answer.protected, false, "The installer directory ACL protection status could not be read");
  assert.equal(acl.answer.inherits, true, "The installer directory must inherit its permissions from LOCALAPPDATA");
  const { session } = await open(context, ECHO);
  await within(context.signal, session.request(Buffer.from("installed"), 30_000));
  session.complete();
  const receipt = await within(context.signal, session.close());
  assert.equal(verifiedAtomicReceipt(receipt), true);
});

void test("a request and its next through the real transport return a verified receipt, and the run directory is gone", native, async (context) => {
  const opened = await open(context, ECHO);
  assert.ok(opened.session.worker.pid > 0);
  await within(context.signal, opened.session.request(Buffer.from("first "), 30_000));
  await within(context.signal, opened.session.next(Buffer.from("second"), 30_000));
  opened.session.complete();
  const receipt = await within(context.signal, opened.session.close());
  assert.equal(verifiedAtomicReceipt(receipt), true);
  assert.equal(Buffer.concat(opened.stdout).toString(), "first second");
  assert.equal(Buffer.concat(opened.stderr).toString(), "done");
  assert.equal(opened.staged.length, 1);
  assert.equal(await directoryAbsent(opened.staged[0] ?? ""), true);
});

void test("a worker that fails keeps its own exit, with cleanup still confirmed", native, async (context) => {
  const opened = await open(context, "exit 3");
  const error = await within(context.signal, closeError(opened.session));
  assert.ok(error instanceof AtomicSessionError);
  assert.equal(error.outcome, "worker-failed");
  assert.equal(error.exitCode, 3);
  assert.equal(error.evidence.cleanup, true);
});

void test("close with a request armed cancels the worker, reports a fault and still removes the run directory", native, async (context) => {
  const opened = await open(context, "[void][Console]::In.ReadLine();Start-Sleep -Seconds 120");
  await within(context.signal, opened.session.request(Buffer.from("no newline"), 30_000));
  const error = await within(context.signal, closeError(opened.session));
  assert.ok(error instanceof AtomicSessionError);
  assert.equal(error.outcome, "fault");
  assert.equal(error.evidence.cleanup, true);
  assert.equal(opened.staged.length, 1);
  assert.equal(await directoryAbsent(opened.staged[0] ?? ""), true);
});

void test("a pipe held by another process stops waiting once the guardian exits", native, async (context) => {
  const runId = randomUUID();
  const held: Socket[] = [];
  const squatter = createServer((socket) => { socket.on("error", () => undefined); held.push(socket); });
  await new Promise<void>((resolve) => squatter.listen(`\\\\.\\pipe\\cairn-atomic-${runId}-owner`, resolve));
  context.after(() => new Promise<void>((resolve) => { for (const socket of held) socket.destroy(); squatter.close(() => resolve()); }));
  const transport = spawnAtomicTransport({ executable: process.execPath, runId });
  context.after(async () => { transport.killGuardian(); await transport.guardianExit; });
  transport.bootstrap(Buffer.alloc(32));
  const waiting = transport.receive().then(() => "frame", (error: unknown) => (error instanceof Error ? error.message : String(error)));
  await within(context.signal, transport.guardianExit);
  assert.match(await within(context.signal, waiting), /guardian exited/u);
});
