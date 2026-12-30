import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { openAtomicSession, type AtomicClientTransport, type AtomicSession } from "../src/windows-atomic-client.ts";
import { AtomicSessionError } from "../src/windows-atomic-result.ts";
import { directoryAbsent } from "../src/windows-atomic-staged.ts";
import { verifiedAtomicReceipt } from "../src/windows-atomic-supervisor.ts";
import { spawnAtomicTransport } from "../src/windows-atomic-transport.ts";
import { quote, runScript } from "../src/windows-powershell.ts";
import { profileScratchParent } from "../../../test-support/fixture-privacy.mts";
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

void test("Cairn keeps its inherited permissions and the launcher creates private session directories", native, async context => {
  const scratch = mkdtempSync(join(profileScratchParent(), "cairn-installer-folder-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const base = realpathSync.native(scratch);
  const outcome = await runScript(undefined, "installer-folder-fixture", `
trap {
  [Console]::Error.WriteLine($_.InvocationInfo.PositionMessage + [Environment]::NewLine + $_.Exception.ToString())
  exit 1
}
$base = ${quote(base)}
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($user)
$acl.SetAccessRuleProtection($true, $false)
$trustedSids = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
foreach ($sid in $trustedSids) {
  $identity = [Security.Principal.SecurityIdentifier]::new($sid)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
}
[IO.Directory]::SetAccessControl($base, $acl)
$cairn = Join-Path $base 'Cairn'
[void][IO.Directory]::CreateDirectory($cairn)
$before = [IO.Directory]::GetAccessControl($cairn)
$descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($before.Sddl)
$inherited = [int][Security.AccessControl.AceFlags]::Inherited
if ($before.AreAccessRulesProtected) {
  throw 'Cairn fixture must be unprotected and have inherited entries'
}
foreach ($sid in $trustedSids) {
  if (@($descriptor.DiscretionaryAcl | Where-Object { $_.SecurityIdentifier.Value -eq $sid -and ([int]$_.AceFlags -band $inherited) -ne 0 }).Count -eq 0) {
    throw "Cairn fixture is missing an inherited entry for $sid"
  }
}

function VerifyPrivate([string]$path) {
  $acl = [IO.Directory]::GetAccessControl($path)
  $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorSddlForm('Access,Owner'))
  if ($descriptor.Owner -ne $user -or -not $acl.AreAccessRulesProtected -or $descriptor.DiscretionaryAcl.Count -ne 1) {
    throw "Expected a private directory: $path"
  }
  $entry = $descriptor.DiscretionaryAcl[0]
  $fullControl = [int][Security.AccessControl.FileSystemRights]::FullControl
  $accessAllowed = [int][Security.AccessControl.AceType]::AccessAllowed
  $excludedFlags = $inherited -bor [int][Security.AccessControl.AceFlags]::InheritOnly
  if ($entry.SecurityIdentifier -ne $user -or $entry.AccessMask -ne $fullControl -or
      [int]$entry.AceType -ne $accessAllowed -or ([int]$entry.AceFlags -band $excludedFlags) -ne 0) {
    throw "Expected one effective FullControl entry for the current user: $path"
  }
}

[void][Reflection.Assembly]::LoadFile(${quote(IMAGE)})
$binding = [Reflection.BindingFlags]'Instance,NonPublic'
function OpenFixture([string]$path, [string]$leaf, [string[]]$components = @()) {
  return [Activator]::CreateInstance([CairnAtomicFiles.DirectoryLease], $binding, $null, [object[]]@($path, $components, $leaf), $null)
}
$lease = OpenFixture $base '${randomUUID()}'
try {
  $lease.Check()
  if ($lease.ParentPath -cne (Join-Path $cairn 'atomic-sessions') -or (Split-Path -Parent $lease.Path) -cne $lease.ParentPath) {
    throw 'The launcher created session directories outside the Cairn fixture'
  }
  VerifyPrivate $lease.ParentPath
  VerifyPrivate $lease.Path
  if (([IO.Directory]::GetAccessControl($cairn)).Sddl -cne $before.Sddl) {
    throw 'The launcher changed the Cairn permissions'
  }
} finally { $lease.Dispose() }
Emit @{ accepted = $true }`);
  if ("failure" in outcome) assert.fail(outcome.failure.message);
  assert.equal(outcome.answer.accepted, true);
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
