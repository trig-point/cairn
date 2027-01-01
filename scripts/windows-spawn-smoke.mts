#!/usr/bin/env node
/**
 * Proves a release build can start and stop one agent on a native Windows test machine, then writes the spawn
 * receipt the host deploy gate reads. The candidate build must already be installed there; this selects it by SHA.
 *
 *   node scripts/windows-spawn-smoke.mts --target <full-sha> --machine <ssh alias> --expect-computer-name <its COMPUTERNAME>
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CHECK_AGENT_MODELS } from "@cairn/contract";
import { ASCII_EMIT, encodedInvocation, readScriptResult } from "../packages/host-service/src/windows-powershell.ts";
import { LAUNCHER_HERDR, LAUNCHER_SOCKET, readTargetArchive } from "./host-deploy-go.mts";
import { parseAgents } from "./host-deploy-runner.mts";
import { isMainModule } from "./main-module.mts";
import { buildSpawnReceipt, spawnEvidenceDirectory, writeSpawnEvidence } from "./spawn-evidence.mts";

export type SmokeOptions = { target: string; machine: string; expectComputerName: string; kind: string; model: string; effort: string; evidenceDirectory: string | undefined };
export type SmokeHost = (operation: string, script: string) => Record<string, unknown>;
export type SmokeIo = { host: SmokeHost; archive: typeof readTargetArchive; now: () => Date };
export type SmokeResult = { outcome: "passed" | "failed"; stage: "select" | "agent.start" | "agent.stop" | "receipt"; detail: string; log?: string };

const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`;

export function readSmokeArgs(args: readonly string[]): SmokeOptions {
  const { values } = parseArgs({ args: [...args], strict: true, options: {
    target: { type: "string" }, machine: { type: "string" }, "expect-computer-name": { type: "string" }, kind: { type: "string", default: "claude" },
    model: { type: "string" }, effort: { type: "string" }, "evidence-dir": { type: "string" },
  } });
  if (values.target === undefined || !/^[0-9a-f]{40}$/u.test(values.target)) throw new Error("--target must be the full 40-character lowercase SHA");
  if (values.machine === undefined || values.machine.trim() === "") throw new Error("--machine must name a Windows test machine");
  const expected = values["expect-computer-name"];
  if (expected === undefined || expected.trim() === "") throw new Error("--expect-computer-name must name the test machine's Windows computer name");
  if (values.kind !== "claude" && values.kind !== "codex" && values.kind !== "gemini") throw new Error("No check model for this kind");
  const choice = CHECK_AGENT_MODELS[values.kind];
  if ((values.model !== undefined && values.model !== choice.model) || (values.effort !== undefined && values.effort !== choice.effort)) throw new Error("Use the check model and effort");
  return { target: values.target, machine: values.machine, expectComputerName: expected.trim(), kind: values.kind, ...choice, evidenceDirectory: values["evidence-dir"] };
}

/** A start counts only on exit 0 with this lane's started line and its Cairn agent ID; the pane is kept so a failed start is still closed. */
export function readStart(name: string, reply: { exitCode: number; output: string }): { agentId: string; pane: string } | { pane?: string; problem: string } {
  const lines = reply.output.split(/\r?\n/u);
  const pane = lines.map((line) => /^(?:started (\S+)|agent may be starting) on \S+ in (\S+)/u.exec(line))
    .find((match) => match !== null && (match[1] === undefined || match[1] === name))?.[2];
  const agentId = lines.map((line) => /^Cairn agent ID (\S+)/u.exec(line)?.[1]).find(Boolean);
  const started = lines.some((line) => line.startsWith(`started ${name} on `));
  if (reply.exitCode === 0 && started && pane !== undefined && agentId !== undefined) return { agentId, pane };
  const problem = `exit ${String(reply.exitCode)}: ${reply.output.trim()}`;
  return pane === undefined ? { problem } : { pane, problem };
}

const factsScript = String.raw`$config=Get-Content -LiteralPath (Join-Path $env:USERPROFILE '.config\cairn\config.json') -Raw | ConvertFrom-Json
$port=$config.sidecar.port; $node=$config.daemon.nodeId
$feed=$config.daemon.stateFeedUrl
$stampAt='http://127.0.0.1:'+$port+'/source-sha.txt'
try { $served="$(Invoke-RestMethod -TimeoutSec 5 -Uri $stampAt)".Trim() } catch { $served='unreadable: '+$_ }
Emit ([pscustomobject]@{computer=$env:COMPUTERNAME;served=$served;endpoint=$feed;node=$node})`;

function startScript(name: string, node: string, options: SmokeOptions): string {
  const flags = ["--machine", node, "--kind", options.kind, "--model", options.model, "--effort", options.effort].map(literal).join(" ");
  return String.raw`$cwd=Join-Path $env:TEMP ${literal(`cairn-spawn-smoke\\${name}`)}
New-Item -ItemType Directory -Force -Path $cwd | Out-Null
$brief=Join-Path $cwd 'brief.md'
Set-Content -LiteralPath $brief -Value 'Spawn smoke. Reply with the word ready.' -Encoding ascii
$cli=Join-Path $env:LOCALAPPDATA 'Cairn\bin\cairn.cmd'
$ErrorActionPreference='Continue'
$output=(& $cli lane start ${literal(name)} ${flags} --cwd $cwd --standalone --brief $brief 2>&1 | Out-String)
Emit ([pscustomobject]@{exitCode=$LASTEXITCODE;output=$output})`;
}

/**
 * Herdr saves 5 s after a change, and a restart before that brings a closed agent back, so its saved session must name the agent
 * before the close and no longer after it. Herdr removes the file with its last workspace; "gone" takes two looks.
 * Each wait ends after 20 s. A JSON error's own text can quote the file, so it is never passed on.
 */
function stopScript(name: string, pane: string): string {
  return String.raw`$launcher=[string](Get-Content -LiteralPath ((Get-ScheduledTask -TaskPath '\' -TaskName 'cairn.herdr').Actions[0].Arguments.Trim('"')) -Raw)
function Pick($patterns){ foreach($pattern in $patterns){ $found=[regex]::Match($launcher,$pattern,'Multiline'); if($found.Success){ return $found.Groups[1].Value.Replace("''","'") } }; '' }
$env:HERDR_SOCKET_PATH=Pick @(${LAUNCHER_SOCKET.map(literal).join(",")})
$herdr=Pick @(${LAUNCHER_HERDR.map(literal).join(",")})
$ErrorActionPreference='Continue'
$file=Join-Path (Split-Path $env:HERDR_SOCKET_PATH) 'session.json'; $why=''; $missing=0; $clock=[Diagnostics.Stopwatch]::StartNew()
function Wait($seconds,$look){ $until=$clock.Elapsed.TotalSeconds+$seconds; while(-not (& $look) -and $clock.Elapsed.TotalSeconds -lt $until){ Start-Sleep -Seconds 1 } }
function Look {
  if(-not (Test-Path -LiteralPath $file)){ $script:missing++; $script:why='the file is missing'; if($missing -ge 2){ return 'gone' }; return 'unreadable' }
  $script:missing=0
  try { $text=[IO.File]::ReadAllText($file) } catch { $script:why=$_.Exception.GetBaseException().Message; return 'unreadable' }
  try { $spaces=($text | ConvertFrom-Json).workspaces } catch { $script:why='not valid JSON'; return 'unreadable' }
  if($null -eq $spaces){ $script:why='it lists no workspaces'; return 'unreadable' }
  $names=@($spaces | % { $_.tabs } | % { $_.panes.PSObject.Properties } | % { $_.Value.agent_name })
  if($names -ccontains ${literal(name)}){ 'yes' } else { 'no' } }
Wait 20 { $script:saved=Look; $saved -eq 'yes' }
$named=$saved -eq 'yes'; $missing=0
$closed=(& $herdr pane close ${literal(pane)} 2>&1 | Out-String); $closeExit=$LASTEXITCODE
Wait 20 { $script:agents=(& $herdr agent list | Out-String); -not $agents.Contains(${literal(name)}) }
Wait $(if($named){ 20 } else { 0 }) { $script:saved=Look; $saved -eq 'no' -or $saved -eq 'gone' }
Emit ([pscustomobject]@{closeExit=$closeExit;closed=$closed;agents=$agents;named=$named;saved=$saved;why=$why})`;
}

type Selected = { node: string; endpoint: string; archiveSha256: string } | { problem: string };

function select(options: SmokeOptions, io: SmokeIo, record: (entry: unknown) => void): Selected {
  const archive = io.archive(options.target);
  if ("problem" in archive) return archive;
  const facts = io.host("spawn-smoke-facts", factsScript);
  record({ facts });
  const served = typeof facts.served === "string" ? facts.served : "";
  if (typeof facts.computer !== "string" || facts.computer.trim().toLowerCase() !== options.expectComputerName.toLowerCase()) {
    return { problem: `${options.machine} reports computer ${String(facts.computer)}, not ${options.expectComputerName}` };
  }
  if (!/^[0-9a-f]{40}$/u.test(served)) return { problem: `the installed build is unreadable: ${served}` };
  if (served !== options.target) return { problem: `the installed build is ${served.slice(0, 8)}, not ${options.target.slice(0, 8)}; install build ${options.target} on ${options.machine} first` };
  if (typeof facts.node !== "string" || facts.node.trim() === "") return { problem: "the test machine config has no node ID" };
  if (typeof facts.endpoint !== "string") return { problem: "the test machine config has no Herdr endpoint" };
  return { node: facts.node, endpoint: facts.endpoint, archiveSha256: archive.asset.digest };
}

function stop(io: SmokeIo, name: string, pane: string, record: (entry: unknown) => void): string | undefined {
  try {
    const stopped = io.host("spawn-smoke-stop", stopScript(name, pane));
    record({ stop: stopped });
    const left = parseAgents(String(stopped.agents)).filter((agent) => agent.name === name || agent.pane === pane);
    if (left.length > 0) return `${name} is still listed in pane ${pane} after the stop`;
    if (!["yes", "no", "gone"].includes(String(stopped.saved))) return `Herdr's saved session can't be read: ${typeof stopped.why === "string" ? stopped.why : "no answer"}`;
    if (stopped.named !== true) return `Herdr's saved session never named ${name} before the close`;
    return stopped.saved === "yes" ? `Herdr's saved session still names ${name}` : undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Writes a receipt only when the smoke passed; every run keeps a log of what the machine answered beside the receipts. */
export function runSpawnSmoke(options: SmokeOptions, io: SmokeIo): SmokeResult {
  const directory = options.evidenceDirectory ?? spawnEvidenceDirectory();
  const startedAt = io.now();
  const entries: unknown[] = [{ options, startedAt: startedAt.toISOString() }];
  const log = join(directory, `${options.target}-${startedAt.toISOString().replaceAll(":", "")}.log`);
  const finish = (result: SmokeResult): SmokeResult => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(log, `${[...entries, { result }].map((entry) => JSON.stringify(entry, null, 2)).join("\n")}\n`);
    return { ...result, log };
  };
  const record = (entry: unknown): void => { entries.push(entry); };
  let selected: Selected;
  try { selected = select(options, io, record); } catch (error) { selected = { problem: error instanceof Error ? error.message : String(error) }; }
  if ("problem" in selected) return finish({ outcome: "failed", stage: "select", detail: selected.problem });
  const name = `spawn-smoke-${options.target.slice(0, 8)}-${startedAt.getTime().toString(36)}`;
  let start: ReturnType<typeof readStart>;
  try {
    const reply = io.host("spawn-smoke-start", startScript(name, selected.node, options));
    record({ start: reply });
    start = readStart(name, { exitCode: Number(reply.exitCode), output: String(reply.output) });
  } catch (error) { start = { problem: error instanceof Error ? error.message : String(error) }; }
  const stopProblem = start.pane === undefined ? undefined : stop(io, name, start.pane, record);
  if ("problem" in start) return finish({ outcome: "failed", stage: "agent.start", detail: start.problem });
  if (stopProblem !== undefined) return finish({ outcome: "failed", stage: "agent.stop", detail: stopProblem });
  const receipt = buildSpawnReceipt({ target: options.target, installedBuildSha: options.target, archiveSha256: selected.archiveSha256,
    herdrEndpoint: selected.endpoint, startedAgentId: start.agentId, stoppedAgentId: start.agentId, sourceLog: log });
  let written: string;
  try { written = writeSpawnEvidence(receipt, directory); } catch (error) {
    return finish({ outcome: "failed", stage: "receipt", detail: error instanceof Error ? error.message : String(error) });
  }
  return finish({ outcome: "passed", stage: "receipt", detail: `${name} started as ${start.agentId} and stopped; receipt ${written}` });
}

/** Runs one script on the test machine over ssh and returns the one object it emits; cmd.exe caps the line at 8,191 characters. */
function sshHost(alias: string): SmokeHost {
  return (operation, script) => {
    const invocation = encodedInvocation(operation, `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'\n${ASCII_EMIT}${script}`);
    if ("failure" in invocation) throw new Error(invocation.failure.message);
    const command = `${invocation.executable} -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(invocation.script, "utf16le").toString("base64")}`;
    if (command.length > 8191) throw new Error(`${operation}: the command is ${String(command.length)} characters, over cmd.exe's 8,191`);
    const result = spawnSync("ssh", ["-T", "-oBatchMode=yes", "-oConnectTimeout=15", alias, command], { encoding: "utf8", maxBuffer: 16 * 1024 ** 2, timeout: 300_000, windowsHide: true });
    const outcome = readScriptResult(operation, { exitCode: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" });
    if ("failure" in outcome) throw new Error(`${outcome.failure.step}: ${outcome.failure.message}`);
    return { ...outcome.answer };
  };
}

function main(): number {
  const options = readSmokeArgs(process.argv.slice(2));
  const result = runSpawnSmoke(options, { host: sshHost(options.machine), archive: (target) => readTargetArchive(target), now: () => new Date() });
  process.stdout.write(`spawn smoke ${result.outcome} at ${result.stage}: ${result.detail}\n${result.log === undefined ? "" : `log: ${result.log}\n`}`);
  return result.outcome === "passed" ? 0 : 1;
}

if (isMainModule(process.argv[1], import.meta.url)) process.exitCode = main();
