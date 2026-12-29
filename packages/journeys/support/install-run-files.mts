import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import { installedHerdr } from "../../../ci/install-screens.mts";
import { oneComputerAccount } from "./one-computer.mts";

export function confirmedInstallCommit(output: string, sha: string): boolean {
  return output.split(/\r?\n/u).some(line => /^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z )?Cairn commit: ([0-9a-f]{40})$/u.exec(line)?.[1] === sha);
}

export async function keepUninstallCommandLog(output: string, destination: string, redact?: (text: string) => string): Promise<string> {
  await rm(destination, { force: true });
  const pointer = output.trimEnd().split(/\r?\n/u).at(-1);
  if (!pointer?.startsWith("Command log: ")) throw new Error("uninstall-commands.jsonl: missing Command log pointer");
  const path = pointer.slice("Command log: ".length);
  if (path.startsWith("none (") || !isAbsolute(path)) throw new Error("uninstall-commands.jsonl: no absolute Command log path");
  let bytes: Buffer;
  try { bytes = await readFile(path); }
  catch (cause) { throw new Error("uninstall-commands.jsonl: missing or unreadable", { cause }); }
  if (bytes.toString().trim().length === 0) throw new Error("uninstall-commands.jsonl: empty");
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await writeFile(destination, redact === undefined ? bytes : redact(bytes.toString()), { mode: 0o600 });
  return path;
}

export async function keepSetupCommandLogs(receipts: string[], destination: string): Promise<void> {
  await rm(destination, { force: true });
  const paths = new Set<string>();
  for (const receipt of receipts) {
    let text: string;
    try { text = await readFile(receipt, "utf8"); }
    catch (cause) { throw new Error(`setup-commands.jsonl: cannot read receipt ${receipt}`, { cause }); }
    for (const line of text.split(/\r?\n/u).filter(line => line.trim())) {
      let row: unknown;
      try { row = JSON.parse(line); }
      catch (cause) { throw new Error(`setup-commands.jsonl: malformed receipt ${receipt}`, { cause }); }
      if (row !== null && typeof row === "object" && "kind" in row && row.kind === "file" && "path" in row
        && typeof row.path === "string" && win32.basename(row.path) === "setup-commands.jsonl") paths.add(row.path);
    }
  }
  if (paths.size === 0) throw new Error("setup-commands.jsonl: missing from install receipts");
  const logs: string[] = [];
  for (const path of paths) {
    let log: string;
    try { log = (await readFile(path, "utf8")).replace(/\r?\n$/u, ""); }
    catch (cause) { throw new Error(`setup-commands.jsonl: cannot read ${path}`, { cause }); }
    if (!log.trim()) throw new Error(`setup-commands.jsonl: empty ${path}`);
    logs.push(log);
  }
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await writeFile(destination, `${logs.join("\n")}\n`, { mode: 0o600 });
}

export async function requireSetupCommandLog(path: string): Promise<number> {
  const name = basename(path);
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (cause) { throw new Error(`${name}: missing or unreadable`, { cause }); }
  if (!text.trim()) throw new Error(`${name}: empty`);
  const lines = text.replace(/\r?\n$/u, "").split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    let row: unknown;
    try { row = JSON.parse(line); }
    catch (cause) { throw new Error(`${name}: malformed row ${index + 1}`, { cause }); }
    if (row === null || typeof row !== "object" || !["tool", "limit", "exitCode"].every(key => Object.hasOwn(row, key))) {
      throw new Error(`${name}: row ${index + 1} needs tool, limit and exitCode`);
    }
  }
  return lines.length;
}

type SetupChoices = { agents?: string[]; gatewayKinds?: string[]; destination: { modelGatewayMachine?: unknown }; cloudflare?: { relayHostname?: string } };
/** Setup answers for these agents and no gateway. Setup refuses a relay without a gateway. */
export function chooseAgentsWithoutGateway(answers: SetupChoices, agents: string[]): void {
  Object.assign(answers, { agents, gatewayKinds: [] });
  answers.destination.modelGatewayMachine = null;
  delete answers.cloudflare?.relayHostname;
}

export async function prepareRunAnswers(source: string, directory: string, answersFile = join(directory, "answers.json")): Promise<string> {
  const document = JSON.parse(await readFile(source, "utf8")) as { answers: SetupChoices & { destination: { corpusRepository?: unknown }; corpus?: { authoringRoot: string; databasePath: string } } };
  delete document.answers.destination.corpusRepository;
  if (oneComputerAccount() === "claude") chooseAgentsWithoutGateway(document.answers, ["claude"]);
  document.answers.corpus = { authoringRoot: join(directory, "authoring"), databasePath: join(directory, "corpus.db") };
  await writeFile(answersFile, JSON.stringify(document), { flag: "wx", mode: 0o600 });
  return answersFile;
}

/** The private CLI journey log a run's harness writes and its host keeps; one name so both sides agree. */
export const journeyLogName = (runId: string, attempt: string) => `journey-${runId}-${attempt}.log`;
/** Separate from the journey's log, which a failed journey must create itself. */
export const machineCheckLogName = (runId: string, attempt: string) => `machine-check-${runId}-${attempt}.log`;
/** The plane's pane read fails on these runs, so the harness asks the run's herdr directly; this goes only to a private log. An aborted `signal` stops every herdr call, and what finished before it is still returned. */
export async function herdrCapture(tools: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  const herdr = await installedHerdr(tools).catch(() => undefined);
  if (!herdr) return "HERDR_CAPTURE herdr not found\n";
  const run = async (args: string[]) => { const result = await captured(herdr, args, env, signal); return `HERDR_CAPTURE herdr ${args.join(" ")} exit=${result?.code ?? "did not run"}\n${result?.output ?? ""}\n`; };
  const listed = (await run(["agent", "list"])) + (await run(["pane", "list"]));
  const panes = [...new Set([...listed.matchAll(/\bw[0-9A-Za-z]+:p[0-9]+\b/gu)].map(match => match[0]))];
  return listed + (await Promise.all(panes.flatMap(pane => [run(["pane", "process-info", "--pane", pane]), run(["pane", "read", pane, "--source", "visible"]), run(["pane", "read", pane, "--source", "recent", "--lines", "80"])]))).join("");
}

export async function captureVisibleHerdrPanes(tools: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<{ text: string; complete: boolean }> {
  const herdr = await installedHerdr(tools);
  const list = await captured(herdr, ["pane", "list"], env, signal);
  if (list?.code !== 0) throw new Error("Herdr pane list unavailable");
  const panes = (JSON.parse(list.output) as { result?: { panes?: { pane_id: string }[] } }).result?.panes;
  if (!Array.isArray(panes) || panes.length === 0) throw new Error("No Herdr panes");
  const results = await Promise.all(panes.map(async ({ pane_id }) => {
    const result = await captured(herdr, ["pane", "read", pane_id, "--source", "visible", "--format", "text", "--raw"], env, signal);
    const saved = result?.code === 0;
    return { saved, text: saved ? `Pane ${pane_id}\n${result.output}` : `Missing pane ${pane_id}` };
  }));
  return { complete: results.every(result => result.saved), text: results.map(result => result.text).join("\n") };
}

export function captured(program: string, args: string[], env: NodeJS.ProcessEnv, stop?: AbortSignal, includeStderr = true): Promise<{ code: number; output: string } | undefined> {
  const limit = AbortSignal.timeout(30_000);
  return new Promise(resolveRun => {
    const child = spawn(program, args, { env, stdio: ["ignore", "pipe", "pipe"], signal: stop === undefined ? limit : AbortSignal.any([limit, stop]), windowsHide: true });
    const output: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => { if (includeStderr) output.push(chunk); });
    child.once("error", () => resolveRun(undefined));
    child.once("close", code => resolveRun({ code: code ?? 1, output: Buffer.concat(output).toString() }));
  });
}

export function browserFailureEvidence(failed: boolean, logs: string, herdrConfigHome: string): Record<string, string> {
  const where = (name: string) => name === "herdr-server.log" ? join(herdrConfigHome, "herdr", name) : join(logs, name);
  return failed ? Object.fromEntries(["connector.log", "sidecar.log", "herdr.log", "herdr-server.log"].map(name => [name, where(name)] as const)) : {};
}

/** Copies connector.log and sidecar.log aside before uninstall removes them; one line per file, a missing one included. */
export async function keepServiceLogs(logs: string, destination: (name: string) => string): Promise<string[]> {
  return Promise.all(["connector.log", "sidecar.log"].map(async name => {
    let bytes: Buffer;
    try { bytes = await readFile(join(logs, name)); }
    catch (error) { return `Service log ${name}: ${(error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable"} at ${join(logs, name)}`; }
    try { await mkdir(dirname(destination(name)), { recursive: true, mode: 0o700 }); await writeFile(destination(name), bytes, { mode: 0o600 }); return `Service log ${name}: kept privately at ${destination(name)}`; }
    catch (error) { return `Service log ${name}: copy failed (${(error as NodeJS.ErrnoException).code ?? "unknown"})`; }
  }));
}
