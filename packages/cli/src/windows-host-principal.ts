import { enabledTaskDefinitions, systemPowerShell, withPowerShellScript } from "@cairn/host-service";
import { connect as netConnect, type Socket } from "node:net";
import { TextDecoder } from "node:util";
import { execFile } from "node:child_process";
import type { ServiceDefinition, ServiceManager, ToolRunner } from "@cairn/host-service";
import { savedServiceOwnsDefinitions, upgradeOwnsDefinitions, type OwnershipRecord, type ServicePlan } from "./host-install-record.ts";
import type { WindowsPipeConnection } from "./install-shared-types.ts";

export const WINDOWS_TOKEN_UNVERIFIED = "herdr-principal-refused: installer token elevation could not be verified";

export async function checkWindowsInstallerToken(runTool: ToolRunner = runTokenProbe): Promise<string | undefined> {
  const script = "$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()); $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)";
  const result = await withPowerShellScript(script, (argumentList) => runTool("powershell.exe", argumentList));
  if (result.exitCode !== 0 || !["True", "False"].includes(result.stdout.trim())) return WINDOWS_TOKEN_UNVERIFIED;
  return result.stdout.trim() === "True" ? "herdr-principal-refused: elevated administrator installer cannot verify Limited task pipe access; rerun from a non-elevated shell" : undefined;
}

const runTokenProbe: ToolRunner = (program, argumentsList) => new Promise((resolve) => {
  let executable: string;
  try { executable = program === "powershell.exe" ? systemPowerShell() : program; }
  catch (error) { resolve({ exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) }); return; }
  execFile(executable, [...argumentsList], { encoding: "utf8", windowsHide: true, timeout: 60_000 }, (error, stdout, stderr) => resolve({ exitCode: error === null ? 0 : 1, stdout, stderr }));
});

type PrincipalInputs = Readonly<{
  manager: ServiceManager;
  herdrPlan: Pick<ServicePlan, "spec" | "definitions">;
  recordedService: OwnershipRecord | null;
  feedUrl: string;
  clientUrl: string;
  connectPipe?: WindowsPipeConnection;
}>;

export async function checkWindowsHerdrPrincipal(inputs: PrincipalInputs): Promise<readonly string[]> {
  const problems: string[] = [];
  const inspection = await inputs.manager.inspect(inputs.herdrPlan.spec.target);
  const rendered = normalizedFields(inputs.herdrPlan.definitions);
  if (rendered === undefined) return ["herdr-principal-refused: proposed herdr task has unreadable normalized principal fields"];
  const userId = "Task/Principals/Principal/UserId";
  const runLevel = "Task/Principals/Principal/RunLevel";
  if (rendered.get(runLevel) !== "LeastPrivilege" || !/^S-1-\d+(?:-\d+)+$/u.test(rendered.get(userId) ?? "")) {
    return ["herdr-principal-refused: proposed herdr task principal is not the current Limited user"];
  }
  const renderedSignIn = signInTypeProblem(rendered, "proposed herdr task");
  if (renderedSignIn !== undefined) return [renderedSignIn];

  if (inspection.status === "unreadable") return [`herdr-principal-refused: cannot inspect herdr task ${inspection.name}`];
  if (inspection.status === "present") {
    const currentProblem = currentTaskProblem(inputs.recordedService, inspection, rendered.get(userId));
    if (currentProblem !== undefined) return [currentProblem];
  }

  const connectPipe = inputs.connectPipe ?? connectWindowsPipe;
  for (const [label, url] of [["feed", inputs.feedUrl], ["client", inputs.clientUrl]] as const) {
    const path = pipePath(url);
    if (path === undefined) {
      problems.push(`herdr-principal-refused: ${label} pipe URL is invalid`);
      continue;
    }
    const state = await connectPipe(path);
    if (state === "denied") problems.push(`herdr-principal-refused: Limited herdr client cannot access ${label} pipe ${path} (EPERM)`);
    else if (state === "unreadable") problems.push(`herdr-principal-refused: cannot inspect ${label} pipe ${path}`);
    else if (state === "reachable" && inspection.status === "absent") problems.push(`herdr-principal-refused: ${label} pipe ${path} is occupied without an owned herdr task`);
    else if (state === "reachable" && inspection.status === "present" && !inspection.running) problems.push(`herdr-principal-refused: ${label} pipe ${path} is occupied while the owned herdr task is stopped`);
  }
  return problems;
}

function currentTaskProblem(recordedService: PrincipalInputs["recordedService"], inspection: Readonly<{ name: string; definitions: readonly ServiceDefinition[] }>, renderedUserId: string | undefined): string | undefined {
  // The planner's rule decides ownership, so a task it owns and rewrites is not refused here; a stopped task differs only in the Enabled line.
  if (!upgradeOwnsDefinitions(inspection.name, recordedService ?? undefined, inspection.definitions)
    && !savedServiceOwnsDefinitions(recordedService, enabledTaskDefinitions(inspection.definitions))) {
    return `herdr-principal-refused: herdr task ${inspection.name} is not owned by this host install`;
  }
  const current = normalizedFields(inspection.definitions);
  if (current === undefined || current.get("Task/Principals/Principal/RunLevel") !== "LeastPrivilege" || current.get("Task/Principals/Principal/UserId") !== renderedUserId) {
    return `herdr-principal-refused: herdr task ${inspection.name} does not run as this user at Limited privilege`;
  }
  return signInTypeProblem(current, `herdr task ${inspection.name}`);
}

// Noninteractive tasks can elevate despite LeastPrivilege.
function signInTypeProblem(fields: ReadonlyMap<string, string>, subject: string): string | undefined {
  const logonType = fields.get("Task/Principals/Principal/LogonType");
  if (logonType === "InteractiveToken") return undefined;
  return `herdr-principal-refused: ${subject} sign-in type is ${logonType === undefined ? "missing" : JSON.stringify(logonType)}`;
}

function normalizedFields(definitions: readonly ServiceDefinition[]): Map<string, string> | undefined {
  const xml = definitions.find((definition) => definition.path.startsWith("windows-task:\\"))?.text;
  if (xml === undefined) return undefined;
  const fields = new Map<string, string>();
  for (const line of xml.split("\n")) {
    const separator = line.indexOf("=");
    if (separator <= 0) return undefined;
    const key = line.slice(0, separator);
    try {
      if (fields.has(key)) return undefined;
      const encoded = line.slice(separator + 1);
      const bytes = Buffer.from(encoded, "base64");
      if (bytes.toString("base64") !== encoded) return undefined;
      fields.set(key, new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch { return undefined; }
  }
  return fields.has("Task/Principals/Principal/UserId") && fields.has("Task/Principals/Principal/RunLevel") ? fields : undefined;
}

function pipePath(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "unix:") return undefined;
    const path = decodeURIComponent(parsed.pathname);
    return path.startsWith("//./pipe/") ? path : undefined;
  } catch { return undefined; }
}

function connectWindowsPipe(path: string): Promise<"reachable" | "absent" | "denied" | "unreadable"> {
  return new Promise((settle) => {
    const socket: Socket = netConnect(path);
    socket.once("connect", () => { socket.destroy(); settle("reachable"); });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      socket.destroy();
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") settle("absent");
      else if (error.code === "EPERM" || error.code === "EACCES") settle("denied");
      else settle("unreadable");
    });
  });
}
