#!/usr/bin/env node
import { deliverChildInput, systemPowerShell, withPowerShellScript } from "@cairn/host-service";
/* eslint-disable @typescript-eslint/no-redundant-type-constituents, @typescript-eslint/no-unnecessary-type-assertion, @typescript-eslint/restrict-template-expressions */
import { createHash } from "node:crypto";
import { spawn, execFile as execFileCallback, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, readdir, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { join, win32 } from "node:path";
import { parseWindowsTaskName, windowsTaskXml, windowsTaskXmlPolicy } from "@cairn/host-service";
import type { HostPaths } from "./host-install-config.ts";
import { WindowsPrivatePublicationError, type WindowsPrivateWriteOperations } from "./windows-private-publication.ts";
import { HERDR_SOCKET_VARIABLE, windowsUserEnvironment } from "./windows-user-environment.ts";
import { isMainModule } from "../../../scripts/main-module.mts";
const execFile = promisify(execFileCallback);
const BLOCKER = "CORPUS_INIT_WIN32_UNQUALIFIED: native corpus init is refused; no startup, initialization, backup setup, or stand-in state was attempted";
const RESOLVER_CONTEXTS = ["install", "corpusInit", "backupInit", "scheduledBackup"] as const;

export type WindowsHostQualification = Readonly<{
  version: 1;
  head: string;
  nodeVersion: "v22.23.4";
  account: Readonly<{ sid: string; userProfile: string; sessionId: number; integrity: "Medium"; interactive: true; taskRunLevel: "Limited" }>;
  environment: Readonly<{ HOME: string; USERPROFILE: string; XDG_CONFIG_HOME: string; XDG_STATE_HOME: string; AIDB_ROOT: string }>;
  layout: Readonly<{ home: string; configRoot: string; stateRoot: string; repositoryRoot: string; authoringRoot: string; snapshotRoot: string; inboxRoot: string; installLock: string; corpusLock: string }>;
  resources: Readonly<{ tasks: readonly string[]; pipes: readonly string[]; jobs: readonly string[]; ports: readonly number[] }>;
  resolverFacts: Readonly<Record<(typeof RESOLVER_CONTEXTS)[number], WindowsResolverFact>>;
  baseline: Readonly<{ files: readonly Readonly<{ path: string; sha256: string | "absent" }>[] }>;
}>;

export type WindowsResolverFact = Readonly<{ config: string; state: string; installLock: string; corpusLock: string; authoringRoot: string; snapshotRoot: string; inboxRoot: string }>;

export function validateWindowsHostQualification(value: unknown, expectedHead: string): WindowsHostQualification {
  if (!isRecord(value) || value.version !== 1 || value.head !== expectedHead || !/^[0-9a-f]{40}$/iu.test(expectedHead)) throw new Error("qualification version or exact PR head mismatch");
  if (value.nodeVersion !== "v22.23.4") throw new Error("qualification must pin Node v22.23.4");
  const account = value.account;
  const environment = value.environment;
  const layout = value.layout;
  const resources = value.resources;
  if (!isRecord(account) || typeof account.sid !== "string" || !/^S-1-5-21-(?:\d+-){2}\d+-\d+$/u.test(account.sid)
    || !isAbsoluteString(account.userProfile) || typeof account.sessionId !== "number" || !Number.isInteger(account.sessionId) || account.sessionId < 1
    || account.integrity !== "Medium" || account.interactive !== true || account.taskRunLevel !== "Limited") throw new Error("qualification requires the named medium-integrity interactive account and Limited tasks");
  if (!isRecord(environment) || environment.HOME !== account.userProfile || environment.USERPROFILE !== account.userProfile
    || !isAbsoluteString(environment.XDG_CONFIG_HOME) || !isAbsoluteString(environment.XDG_STATE_HOME) || !isAbsoluteString(environment.AIDB_ROOT)) throw new Error("qualification must use the real account profile for every caller environment");
  if (!isRecord(layout) || Object.values(layout).some((path) => !isAbsoluteString(path))) throw new Error("qualification layout must contain absolute roots and lock paths");
  const roots = [layout.repositoryRoot, layout.configRoot, layout.stateRoot, layout.authoringRoot, layout.snapshotRoot, layout.inboxRoot];
  const repositoryOverlapsScratch = roots.slice(1).some((root) => overlaps(layout.repositoryRoot as string, root as string));
  if (layout.home !== account.userProfile || layout.configRoot !== environment.XDG_CONFIG_HOME || layout.stateRoot !== environment.XDG_STATE_HOME
    || environment.AIDB_ROOT !== layout.authoringRoot || layout.configRoot === layout.stateRoot || repositoryOverlapsScratch
    || !isWithin(account.userProfile, layout.configRoot as string) || !isWithin(account.userProfile, layout.stateRoot as string)
    || !isWithin(account.userProfile, layout.authoringRoot as string) || !isWithin(account.userProfile, layout.snapshotRoot as string)
    || overlaps(layout.authoringRoot as string, layout.snapshotRoot as string) || layout.installLock === layout.corpusLock) throw new Error("qualification roots collide or do not match the account profile");
  if (!isRecord(resources) || !allStrings(resources.tasks, /^[A-Za-z0-9_.\\-]{1,180}$/u) || !allStrings(resources.pipes, /^[A-Za-z0-9_.-]{1,200}$/u)
    || !allStrings(resources.jobs, /^[A-Za-z0-9_.\\-]{1,200}$/u) || !allPorts(resources.ports)) throw new Error("qualification requires exact task, pipe, job, and port names");
  for (const entries of [resources.tasks, resources.pipes, resources.jobs]) if (new Set(entries.map((entry) => entry.toLowerCase())).size !== entries.length) throw new Error("qualification contains case-insensitive resource collisions");
  const resolverFacts = value.resolverFacts;
  if (!isRecord(resolverFacts) || RESOLVER_CONTEXTS.some((name) => !isRecord(resolverFacts[name]))) throw new Error("qualification is missing a caller resolver fact");
  const facts = RESOLVER_CONTEXTS.map((name) => resolverFacts[name] as unknown as WindowsResolverFact);
  if (facts.some((fact) => !resolverFactComplete(fact)) || facts.some((fact) => !sameResolverFact(fact, facts[0]!))) throw new Error("caller resolver facts are incomplete or disagree");
  if (!sameResolverFact(facts[0]!, factFromLayout(layout as unknown as WindowsHostQualification["layout"], environment as unknown as WindowsHostQualification["environment"]))) throw new Error("caller resolver facts disagree with the qualified layout");
  if (!isRecord(value.baseline) || !Array.isArray(value.baseline.files) || value.baseline.files.length === 0) throw new Error("qualification requires a nonempty, secret-safe live file baseline");
  const baselineFiles = value.baseline.files as unknown[];
  if (baselineFiles.some((entry) => !isRecord(entry) || !isAbsoluteString(entry.path)
    || !(entry.sha256 === "absent" || (typeof entry.sha256 === "string" && /^[0-9a-f]{64}$/iu.test(entry.sha256))))) throw new Error("qualification requires a nonempty, secret-safe live file baseline");
  const paths = baselineFiles.map((entry) => win32.normalize((entry as Record<string, unknown>).path as string).toLowerCase());
  if (new Set(paths).size !== paths.length) throw new Error("qualification live baseline repeats a path");
  return value as WindowsHostQualification;
}

export async function assertProductionResolversAgree(qualification: WindowsHostQualification): Promise<void> {
  const [{ resolveConfigFilePath, resolveFleetStatePath }, { resolveHostInstallPaths }, { resolveCorpusWriteLockPath, resolveInboxPath }] = await Promise.all([
    import("@cairn/contract/config"), import("@cairn/contract/install-config"), import("@cairn/corpus-core/backup-inputs"),
  ]);
  const environment = qualification.environment;
  const paths = resolveHostInstallPaths(environment, "cai2224-scratch");
  const fact: WindowsResolverFact = {
    config: resolveConfigFilePath(environment), state: resolveFleetStatePath(undefined, environment),
    installLock: paths.lockPath, corpusLock: resolveCorpusWriteLockPath(environment as NodeJS.ProcessEnv),
    authoringRoot: paths.authoringRoot, snapshotRoot: paths.corpusHome, inboxRoot: resolveInboxPath(environment as NodeJS.ProcessEnv),
  };
  for (const name of RESOLVER_CONTEXTS) if (!sameResolverFact(fact, qualification.resolverFacts[name])) throw new Error(`production resolver disagrees in ${name} context`);
}

async function main(argumentsList: readonly string[]): Promise<number> {
  if (process.platform !== "win32") throw new Error("native evidence helper runs only on Windows");
  if (argumentsList.length !== 3) throw new Error("usage: windows-host-install-smoke.mts <qualification.json> <new-evidence-directory> <PR_HEAD_SHA>");
  const [qualificationPath, evidencePath, expectedHead] = argumentsList as [string, string, string];
  const qualification = validateWindowsHostQualification(JSON.parse(await readFile(qualificationPath, "utf8")), expectedHead);
  if (process.version !== qualification.nodeVersion) throw new Error(`Node ${qualification.nodeVersion} required, found ${process.version}`);
  const head = (await execFile("git", ["rev-parse", "HEAD"], { cwd: qualification.layout.repositoryRoot, windowsHide: true })).stdout.trim();
  if (head !== expectedHead) throw new Error("checkout HEAD is not the supplied PR head");
  await verifyCurrentAccount(qualification);
  await assertProductionResolversAgree(qualification);
  const inventory = await inspectExactResources(qualification);
  await compareLiveBaseline(qualification);
  await access(evidencePath).then(() => { throw new Error("evidence directory already exists; refusing to overwrite evidence"); }, (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  await mkdir(evidencePath, { recursive: false });
  const baseline = [];
  for (const entry of qualification.baseline.files) baseline.push({ path: entry.path, sha256: await sha256OrAbsent(entry.path) });
  // The User-level value a Windows install sets (CAI-5773); these controls must leave it as they found it.
  const herdrSocketVariable = (await windowsUserEnvironment(HERDR_SOCKET_VARIABLE, { action: "read" })).value ?? null;
  await writeFile(join(evidencePath, "preflight.json"), `${JSON.stringify({ head, nodeVersion: process.version, accountSid: qualification.account.sid, sessionId: qualification.account.sessionId, inventory, baseline, herdrSocketVariable }, null, 2)}\n`, { flag: "wx" });
  try { await runPreW3Controls(qualification, evidencePath); }
  finally { await compareLiveBaseline(qualification); await inspectExactResources(qualification); await compareHerdrSocketVariable(herdrSocketVariable); }
  throw new Error(BLOCKER);
}

async function runPreW3Controls(qualification: WindowsHostQualification, evidencePath: string): Promise<void> {
  const task = await qualifyTaskXml(qualification.resources.tasks[0]!, qualification.account.sid, qualification.layout.stateRoot);
  const scratchRoot = win32.join(qualification.layout.stateRoot, "cairn", "cai2224-private-evidence");
  await assertAbsent(scratchRoot);
  const paths = {
    cairnState: scratchRoot, logDirectory: win32.join(scratchRoot, "logs"),
    configPath: win32.join(scratchRoot, "config.json"), publisherConfigPath: win32.join(scratchRoot, "publisher.json"),
    tunnelConfigPath: win32.join(scratchRoot, "tunnel.json"), recordPath: win32.join(scratchRoot, "record.json"),
    credentialPath: win32.join(scratchRoot, "credentials", "probe.json"),
    keyPath: win32.join(scratchRoot, "keys", "probe-key"),
  } as HostPaths;
  const { createWindowsConfigWriteOperations, secureWindowsPrivateDirectories } = await import("./windows-private-publication.ts");
  const directories = [scratchRoot, paths.logDirectory, win32.dirname(paths.credentialPath), win32.dirname(paths.keyPath)];
  const temporary = win32.join(scratchRoot, "private-publication.tmp");
  const published = win32.join(scratchRoot, "private-publication.txt");
  const text = "CAI-2224 native ACL probe, contains no credential or key material\n";
  let operation: ReturnType<typeof createWindowsConfigWriteOperations> | undefined;
  try {
    await secureWindowsPrivateDirectories(paths);
    operation = createWindowsConfigWriteOperations();
    await operation.writeNewFile(temporary, text);
    const createdAcl = await powershell(PRIVATE_FILE_ACL_PROBE, { path: temporary, sid: qualification.account.sid });
    if (!isRecord(createdAcl) || createdAcl.protected !== true || createdAcl.owner !== qualification.account.sid) throw new Error("writeNewFile descriptor readback refused");
    await operation.commitWithoutReplacing(temporary, published);
    if (await readFile(published, "utf8") !== text) throw new Error("private publication bytes did not read back exactly");
    const acl = await powershell(PRIVATE_FILE_ACL_PROBE, { path: published, sid: qualification.account.sid });
    if (!isRecord(acl) || acl.protected !== true || acl.owner !== qualification.account.sid || !Array.isArray(acl.allowed)
      || acl.allowed.length !== 1 || acl.allowed[0] !== qualification.account.sid) throw new Error("private publication ACL did not read back as a protected current-user-only DACL");
    await heldOpenControl(operation, published, temporary);
    await postMoveReadbackControl(scratchRoot);
    await operation.removeFile(published);
    await assertAbsent(published);
    await writeFile(join(evidencePath, "pre-w3-controls.json"), `${JSON.stringify({ task, privatePublication: { status: "passed", createdAcl, acl, heldOpen: "prior-bytes-preserved", failedReadback: "new-bytes-and-staged-identity-retained", bytesSha256: createHash("sha256").update(text).digest("hex"), cleanup: "verified-owned-file-removed" } }, null, 2)}\n`, { flag: "wx" });
  } finally {
    await cleanupPrivateEvidence(operation, [published, temporary]);
    for (const directory of [...directories].reverse()) await removeEmptyDirectory(directory);
  }
  const output: string[] = [];
  const { runCorpusCommand } = await import("./corpus-init.ts");
  const status = await runCorpusCommand(["init"], {
    environment: qualification.environment as NodeJS.ProcessEnv, platform: "win32", repositoryRoot: qualification.layout.repositoryRoot,
    print: (line) => { output.push(line); },
  });
  if (status !== 1 || output.length !== 1 || !output[0]!.startsWith("cairn corpus init refused: CORPUS_OVERRIDES_REFUSED:")) throw new Error("production corpus init did not return the exact override refusal");
  await writeFile(join(evidencePath, "corpus-init-refusal.json"), `${JSON.stringify({ status, output }, null, 2)}\n`, { flag: "wx" });
}

async function cleanupPrivateEvidence(operation: ReturnType<typeof import("./windows-private-publication.ts")["createWindowsConfigWriteOperations"]> | undefined, paths: string[]): Promise<void> {
  if (operation === undefined) return;
  for (const path of paths) {
    try { await operation.removeFile(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

export type HeldOpenHolder = Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "once">;

/** Holds `published` open in a second process and checks a replacing commit is refused with its bytes intact. `startHolder` replaces that process in tests. */
export async function heldOpenControl(operation: Pick<WindowsPrivateWriteOperations, "writeNewFile" | "commitReplacing" | "removeFile">, published: string, temporary: string, startHolder?: () => HeldOpenHolder): Promise<void> {
  const child: HeldOpenHolder = startHolder?.() ?? spawn(systemPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", "$handle = [IO.File]::Open($env:CAI2224_HELD_PATH, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null; $handle.Dispose()"], { env: { ...process.env, CAI2224_HELD_PATH: published }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let closeError: Error | undefined;
  let releaseError: Error | undefined;
  // Handled from the start: the holder can exit while the file operations below are still pending.
  const closed = new Promise<void>((settle, reject) => { child.once("error", reject); child.once("close", (code) => code === 0 ? settle() : reject(new Error(`held-open control exited ${String(code)}`))); })
    .then(() => undefined, (error: unknown) => error instanceof Error ? error : new Error(String(error)));
  try {
    await new Promise<void>((settle, reject) => { child.stdout.once("data", (bytes: Buffer) => bytes.toString("utf8").trim() === "held" ? settle() : reject(new Error("holder returned an unexpected frame"))); child.once("error", reject); child.once("exit", () => reject(new Error("holder exited before readiness"))); });
    const bytes = await readFile(published);
    await operation.writeNewFile(temporary, "held-open replacement control\n");
    let refused = false;
    try { await operation.commitReplacing(temporary, published); }
    catch (error) {
      if (!(error instanceof WindowsPrivatePublicationError) || error.outcome !== "confirmed-refused" || !/Win32 error (?:5|32)/u.test(error.message)) throw error;
      refused = true;
    }
    if (!refused || !(await readFile(published)).equals(bytes)) throw new Error("held-open publication did not preserve the original bytes");
    await operation.removeFile(temporary);
  } finally {
    const released = deliverChildInput(child.stdin, "release\n");
    closeError = await closed;
    releaseError = await released;
  }
  if (closeError !== undefined) throw closeError;
  if (releaseError !== undefined) throw new Error(`held-open control did not read its release: ${releaseError.message}`);
}

export async function postMoveReadbackControl(scratchRoot: string): Promise<void> {
  const { createWindowsConfigWriteOperations } = await import("./windows-private-publication.ts");
  const directory = await mkdtemp(join(scratchRoot, "readback-"));
  try {
    const published = join(directory, "published.json");
    const temporary = join(directory, "staged.tmp");
    const text = "replacement readback control\n";
    let moved = false;
    const operation = createWindowsConfigWriteOperations((argumentsList, input, signal) => {
      if (moved) return Promise.resolve({ exitCode: 1, stdout: "", stderr: "native post-move readback control" });
      let program: string;
      try { program = systemPowerShell(); }
      catch (error) { return Promise.resolve({ exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) }); }
      return new Promise((settle) => {
        const child = execFileCallback(program, [...argumentsList], { encoding: "utf8", signal, windowsHide: true }, (error, stdout, stderr) => {
          void delivered.then((inputError) => {
            if (inputError === undefined && error === null && stdout.includes('"status":"moved"')) moved = true;
            settle(inputError === undefined ? { exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr }
              : { exitCode: 1, stdout: "", stderr: `PowerShell did not read its input: ${inputError.message}` });
          });
        });
        const delivered = deliverChildInput(child.stdin, input ?? "");
      });
    });
    await operation.writeNewFile(published, "original readback control\n");
    await operation.writeNewFile(temporary, text);
    const staged = await stat(temporary, { bigint: true });
    let unconfirmed = false;
    try { await operation.commitReplacing(temporary, published); }
    catch (error) {
      if (!(error instanceof WindowsPrivatePublicationError) || error.outcome !== "unconfirmed" || !error.message.includes("native post-move readback control")) throw error;
      unconfirmed = true;
    }
    const after = await stat(published, { bigint: true });
    if (!moved || !unconfirmed || await readFile(published, "utf8") !== text || after.dev !== staged.dev || after.ino !== staged.ino) {
      throw new Error("Post-move readback control did not retain the staged bytes and identity");
    }
    await assertAbsent(temporary);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function qualifyTaskXml(taskName: string, sid: string, stateRoot: string): Promise<Readonly<{ malformedRefused: boolean; validAccepted: boolean; cleanup: boolean }>> {
  const name = parseWindowsTaskName(taskName);
  if (typeof name !== "string") throw new Error(name.message);
  const xml = windowsTaskXml(name, win32.join(stateRoot, "cai2224-xml-probe.ps1"), { kind: "always" }).replaceAll("{{SID}}", sid);
  const result = await powershell(TASK_XML_PROBE, { taskName, xml });
  if (!isRecord(result) || result.malformedRefused !== true || result.validAccepted !== true || result.cleanup !== true) throw new Error("native Task Scheduler XML parser red/green control failed");
  return { malformedRefused: true, validAccepted: true, cleanup: true };
}

async function assertAbsent(path: string): Promise<void> {
  try { await stat(path); throw new Error(`qualified scratch path already exists: ${path}`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

async function removeEmptyDirectory(path: string): Promise<void> {
  try {
    if ((await readdir(path)).length !== 0) throw new Error(`scratch cleanup found an unowned entry in ${path}`);
    await rmdir(path);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

const PRIVATE_FILE_ACL_PROBE = String.raw`
$ErrorActionPreference = 'Stop'
$inputData = $env:CAI2224_PROBE_JSON | ConvertFrom-Json
$acl = Get-Acl -LiteralPath $inputData.path
$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Allow' })
@{ protected = $acl.AreAccessRulesProtected; owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value; allowed = @($rules | ForEach-Object { $_.IdentityReference.Value }) } | ConvertTo-Json -Compress
`;

const TASK_XML_PROBE = String.raw`
$ErrorActionPreference = 'Stop'
$inputData = $env:CAI2224_PROBE_JSON | ConvertFrom-Json
$name = $inputData.taskName
$valid = $inputData.xml
${windowsTaskXmlPolicy}
$invalid = $valid.Replace('<Settings>', '<Settings><CairnQualificationInvalid>true</CairnQualificationInvalid>')
$malformedRefused = $false
$registered = $false
try {
  try { Register-ScheduledTask -TaskName $name -Xml $invalid -ErrorAction Stop | Out-Null; $registered = $true }
  catch {
    $code = [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$_.Exception.HResult), 0).ToString('X8')
    $malformedRefused = $code -in @('8004130F', '80041318', '8004131A', '8004131E', '8004131F')
  }
  if (!$malformedRefused) { throw 'native parser did not reject the malformed control with the task XML error' }
  if ($registered) { Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction Stop; $registered = $false }
  try { Get-ScheduledTask -TaskName $name -ErrorAction Stop | Out-Null; throw 'task was unexpectedly present after the malformed control' }
  catch {
    if ($_.Exception.Message -like 'task was unexpectedly present*' -or $_.FullyQualifiedErrorId -notlike '*No MSFT_ScheduledTask objects found*') { throw }
  }
  Register-ScheduledTask -TaskName $name -Xml $valid -ErrorAction Stop | Out-Null
  $registered = $true
  $reading = Get-ScheduledTask -TaskName $name -ErrorAction Stop
  $exported = Export-ScheduledTask -TaskName $name -ErrorAction Stop
  if ((Normalize-CairnTask $exported) -cne (Normalize-CairnTask $valid)) { throw 'native export differs from the production closed XML model' }
  if ($reading.TaskName -ne $name) { throw 'valid control registered a different task' }
  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction Stop
  $registered = $false
  $cleanup = $true
  try { Get-ScheduledTask -TaskName $name -ErrorAction Stop | Out-Null; $cleanup = $false }
  catch { if ($_.FullyQualifiedErrorId -notlike '*No MSFT_ScheduledTask objects found*') { throw } }
  @{ malformedRefused=$malformedRefused; validAccepted=$true; cleanup=$cleanup } | ConvertTo-Json -Compress
} finally { if ($registered) { Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction Stop } }
`;

async function verifyCurrentAccount(qualification: WindowsHostQualification): Promise<void> {
  const expected = qualification.account;
  const home = await realpath(expected.userProfile);
  if (win32.normalize(home).toLowerCase() !== win32.normalize(expected.userProfile).toLowerCase()
    || process.env.HOME !== expected.userProfile || process.env.USERPROFILE !== expected.userProfile
    || process.env.XDG_CONFIG_HOME !== qualification.environment.XDG_CONFIG_HOME || process.env.XDG_STATE_HOME !== qualification.environment.XDG_STATE_HOME
    || process.env.AIDB_ROOT !== qualification.environment.AIDB_ROOT) throw new Error("process environment does not match the qualified user profile and caller roots");
  const probe = await powershell(PROBE_IDENTITY, {});
  if (!isRecord(probe)) throw new Error("live identity probe was empty or invalid");
  if (probe.accountSid !== expected.sid || Number(probe.sessionId) !== expected.sessionId || probe.integrity !== "Medium" || probe.interactive !== true) throw new Error("live account, session, token integrity, or interactive identity differs from qualification");
}

async function inspectExactResources(qualification: WindowsHostQualification): Promise<unknown> {
  const reply = await powershell(PROBE_RESOURCES, {
    tasks: qualification.resources.tasks, pipes: qualification.resources.pipes,
    jobs: qualification.resources.jobs, ports: qualification.resources.ports,
  });
  if (!isRecord(reply)) throw new Error("resource inventory was empty or invalid");
  const resources = reply.resources;
  const expected = [
    ...qualification.resources.tasks.map((name) => `task:${name}`), ...qualification.resources.pipes.map((name) => `pipe:${name}`),
    ...qualification.resources.jobs.map((name) => `job:${name}`), ...qualification.resources.ports.map((name) => `port:${name}`),
  ];
  if (!Array.isArray(resources) || resources.length !== expected.length
    || new Set(resources.map((entry: unknown) => isRecord(entry) ? `${entry.kind}:${entry.name}` : "invalid")).size !== expected.length
    || resources.some((entry: unknown) => !isRecord(entry) || !expected.includes(`${entry.kind}:${entry.name}`))) throw new Error("resource inventory was empty, duplicated, or incomplete");
  const occupied = resources.filter((entry: unknown) => !isRecord(entry) || entry.status !== "absent");
  if (occupied.length > 0) throw new Error(`qualified scratch resource is occupied, denied, or unreadable (${occupied.map((entry: unknown) => isRecord(entry) ? String(entry.name) : "unknown").join(", ")})`);
  return resources;
}

async function compareHerdrSocketVariable(before: string | null): Promise<void> {
  const after = (await windowsUserEnvironment(HERDR_SOCKET_VARIABLE, { action: "read" })).value ?? null;
  if (after !== before) throw new Error(`${HERDR_SOCKET_VARIABLE} changed during the controls`);
}

async function compareLiveBaseline(qualification: WindowsHostQualification): Promise<void> {
  for (const entry of qualification.baseline.files) {
    const actual = await sha256OrAbsent(entry.path);
    if (actual !== entry.sha256) throw new Error(`live baseline changed or is unreadable at ${entry.path}`);
  }
}

async function sha256OrAbsent(path: string): Promise<string> {
  try {
    const metadata = await stat(path);
    if (!metadata.isFile()) throw new Error(`baseline is not a regular file: ${path}`);
    return createHash("sha256").update(await readFile(path)).digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw new Error(`baseline file is unreadable: ${path}`, { cause: error });
  }
}

async function powershell(script: string, input: unknown): Promise<unknown> {
  const { stdout } = await withPowerShellScript(script, (argumentList) => execFile(systemPowerShell(), [...argumentList], {
    windowsHide: true, env: { ...process.env, CAI2224_PROBE_JSON: JSON.stringify(input) }, maxBuffer: 1_000_000,
  }));
  try { return JSON.parse(stdout.trim()); }
  catch { throw new Error("native inventory returned empty or invalid JSON"); }
}

function factFromLayout(layout: WindowsHostQualification["layout"], environment: WindowsHostQualification["environment"]): WindowsResolverFact {
  return {
    config: win32.join(environment.XDG_CONFIG_HOME, "cairn", "config.json"), state: win32.join(environment.XDG_STATE_HOME, "cairn", "fleet-revocation.json"),
    installLock: layout.installLock, corpusLock: layout.corpusLock, authoringRoot: layout.authoringRoot,
    snapshotRoot: layout.snapshotRoot, inboxRoot: layout.inboxRoot,
  };
}

function resolverFactComplete(value: WindowsResolverFact): boolean {
  return [value.config, value.state, value.installLock, value.corpusLock, value.authoringRoot, value.snapshotRoot, value.inboxRoot].every(isAbsoluteString);
}

function sameResolverFact(first: WindowsResolverFact, second: WindowsResolverFact): boolean {
  return Object.keys(first).every((key) => win32.normalize(first[key as keyof WindowsResolverFact]).toLowerCase() === win32.normalize(second[key as keyof WindowsResolverFact]).toLowerCase());
}

function allStrings(value: unknown, pattern: RegExp): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string" && pattern.test(entry));
}
function allPorts(value: unknown): value is number[] { return Array.isArray(value) && value.length > 0 && value.every((port) => Number.isInteger(port) && port > 0 && port <= 65535); }

function isAbsoluteString(value: unknown): value is string { return typeof value === "string" && win32.isAbsolute(value); }
function overlaps(first: string, second: string): boolean { return isWithin(first, second) || isWithin(second, first); }
function isWithin(parent: string, child: string): boolean { const path = win32.relative(parent, child); return path === "" || (!path.startsWith("..") && !win32.isAbsolute(path)); }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }

const PROBE_IDENTITY = String.raw`
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
$session = (Get-Process -Id $PID).SessionId
$groups = whoami /groups /fo csv | ConvertFrom-Csv
$medium = $groups | Where-Object { $_.'SID' -eq 'S-1-16-8192' }
$interactive = $groups | Where-Object { $_.'SID' -eq 'S-1-5-4' }
if ($null -eq $medium -or $null -eq $interactive -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'current token is not medium-integrity Interactive and Limited' }
@{ accountSid = $identity.User.Value; sessionId = $session; integrity = 'Medium'; interactive = $true } | ConvertTo-Json -Compress
`;

const PROBE_RESOURCES = String.raw`
$ErrorActionPreference = 'Stop'
$inputData = $env:CAI2224_PROBE_JSON | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class CairnJobProbe {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);
  public static int Probe(string name) { IntPtr handle = OpenJobObject(0x00100000, false, name); if (handle != IntPtr.Zero) { CloseHandle(handle); return 0; } return Marshal.GetLastWin32Error(); }
}
'@
$results = @()
foreach ($name in $inputData.tasks) {
  try { $found = @(Get-ScheduledTask -TaskName $name -ErrorAction Stop); $state = if ($found.Count -eq 0) { 'absent' } else { 'present' }; $results += @{ kind='task'; name=$name; status=$state } }
  catch { if ($_.FullyQualifiedErrorId -like '*No MSFT_ScheduledTask objects found*') { $results += @{ kind='task'; name=$name; status='absent' } } else { $results += @{ kind='task'; name=$name; status='denied' } } }
}
try { $pipeNames = @(Get-ChildItem '\\.\pipe\' -Name -ErrorAction Stop) } catch { throw 'named-pipe inventory denied' }
foreach ($name in $inputData.pipes) { $status = if ($pipeNames -contains $name) { 'present' } else { 'absent' }; $results += @{ kind='pipe'; name=$name; status=$status } }
foreach ($name in $inputData.jobs) { $code = [CairnJobProbe]::Probe($name); $status = if ($code -eq 2) { 'absent' } elseif ($code -eq 0) { 'present' } elseif ($code -eq 5) { 'denied' } else { "error-$code" }; $results += @{ kind='job'; name=$name; status=$status } }
foreach ($port in $inputData.ports) { try { $listeners = @(Get-NetTCPConnection -ErrorAction Stop | Where-Object { $_.LocalPort -eq [int]$port -and $_.State -eq 'Listen' }); $status = if ($listeners.Count -gt 0) { 'present' } else { 'absent' } } catch { $status='denied' }; $results += @{ kind='port'; name=[string]$port; status=$status } }
@{ resources=$results } | ConvertTo-Json -Compress -Depth 5
`;

if (isMainModule(process.argv[1], import.meta.url)) {
  void main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    process.stderr.write(`windows host evidence refused: ${error instanceof Error ? error.message : "unknown failure"}\n`);
    process.exitCode = 1;
  });
}
