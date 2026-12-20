import { launchdLaunchCommand, launchdProgramArguments } from "./launchd-plist.ts";
import { serviceProgramArguments } from "./service-log.ts";
import type { ServiceDefinition, ServiceTarget } from "./service.ts";
import { systemdExecStartLine } from "./systemd-user.ts";
import { windowsTaskAssetHealthy } from "./windows-task-action.ts";
import { quote } from "./windows-powershell.ts";

const ARGUMENTS_PREFIX = "$programArguments = @(";
const EXEC_START_PREFIX = "ExecStart=";
const SYSTEMD_WORD = /"((?:[^"\\]|\\.)*)"/gu;
const QUOTE_MARKS =new Set(["'", "‘", "’", "‚", "‛"]);

/**
 * The program and arguments a recorded service definition launches, or undefined when they are missing,
 * repeated or malformed. A launchd plist is read by structure, so a plutil reformat reads the same; a
 * Windows launcher line is returned only when rendering it again gives back exactly the recorded text.
 */
export function recordedProgramArguments(definitions: readonly ServiceDefinition[], kind: ServiceTarget["kind"]): readonly string[] | undefined {
  if (kind === "launchd") return serviceProgramArguments(launchdArguments(definitions));
  if (kind === "windows-task") return windowsLauncherArguments(definitions);
  return undefined;
}

/**
 * The executable a service definition runs followed by its arguments, for deciding whether two definitions launch the
 * same thing. Unlike recordedProgramArguments, a launchd `Program` override counts. Undefined when unreadable.
 */
export function recordedLaunchCommand(definitions: readonly ServiceDefinition[], kind: ServiceTarget["kind"]): readonly string[] | undefined {
  if (kind === "systemd-user") return systemdCommandWords(definitions);
  if (kind === "launchd") return definitions.length === 1 ? launchdLaunchCommand(definitions[0]!.text) : undefined;
  const launcher = definitions.find((definition) => !definition.path.startsWith("windows-task:"));
  const program = launcher === undefined || !windowsTaskRunsLauncher(definitions) ? undefined : launcherLineValue(launcher.text, "$program = ");
  const words = program === undefined ? undefined : windowsLauncherArguments(definitions);
  return words === undefined ? undefined : [program!, ...words];
}

/** Every word of a systemd unit's one ExecStart line, any wrapper included, only when rendering them again gives back that line. */
export function systemdCommandWords(definitions: readonly ServiceDefinition[]): readonly string[] | undefined {
  const lines = definitions.flatMap((definition) => definition.text.split("\n").filter((line) => line.startsWith(EXEC_START_PREFIX)));
  if (lines.length !== 1) return undefined;
  const words = [...lines[0]!.slice(EXEC_START_PREFIX.length).matchAll(SYSTEMD_WORD)]
    .map((match) => match[1]!.replaceAll("$$", "$").replaceAll("%%", "%").replaceAll(/\\(.)/gu, "$1"));
  return systemdExecStartLine(words) === lines[0] ? words : undefined;
}

/** Whether a launchd or systemd definition starts its service through the log runner, so the job's process is the runner and the service is its child. */
export function runsThroughServiceLog(definitions: readonly ServiceDefinition[], kind: ServiceTarget["kind"]): boolean {
  const words = kind === "launchd" ? launchdArguments(definitions) : kind === "systemd-user" ? systemdCommandWords(definitions) : undefined;
  return words !== undefined && serviceProgramArguments(words) !== words;
}

function launchdArguments(definitions: readonly ServiceDefinition[]): readonly string[] | undefined {
  return definitions.length === 1 ? launchdProgramArguments(definitions[0]!.text) : undefined;
}

/** The launcher arguments line as a Windows task definition renders it. */
export function launcherArgumentsLine(argumentList: readonly string[]): string {
  return `$programArguments = @(${argumentList.map(quote).join(", ")})`;
}

/**
 * The single-quoted value of the single launcher line that starts with `prefix`, such as `$program = `, or undefined when
 * the line is missing, repeated, or not exactly what quote() writes.
 */
export function launcherLineValue(launcherText: string, prefix: string): string | undefined {
  const lines = launcherText.split("\r\n").filter((line) => line.startsWith(prefix));
  if (lines.length !== 1) return undefined;
  const literal = quotedLiteral(lines[0]!, prefix.length);
  return literal !== undefined && `${prefix}${quote(literal.value)}` === lines[0] ? literal.value : undefined;
}

function windowsLauncherArguments(definitions: readonly ServiceDefinition[]): readonly string[] | undefined {
  const launchers = definitions.filter((definition) => !definition.path.startsWith("windows-task:"));
  if (launchers.length !== 1) return undefined;
  const lines = launchers[0]!.text.split("\r\n").filter((line) => line.startsWith(ARGUMENTS_PREFIX));
  if (lines.length !== 1 || !lines[0]!.endsWith(")")) return undefined;
  const values = quotedList(lines[0]!.slice(ARGUMENTS_PREFIX.length, -1));
  // The parser accepts only what quote() writes; this keeps the two from drifting apart.
  return values !== undefined && launcherArgumentsLine(values) === lines[0] ? values : undefined;
}

/** A comma-separated list of PowerShell single-quoted literals, with doubled quote marks undone. */
function quotedList(text: string): string[] | undefined {
  const values: string[] = [];
  let index = 0;
  while (index < text.length) {
    if (values.length > 0) {
      if (!text.startsWith(", ", index)) return undefined;
      index += 2;
    }
    const literal = quotedLiteral(text, index);
    if (literal === undefined) return undefined;
    values.push(literal.value);
    index = literal.end;
  }
  return values;
}

/** One single-quoted literal starting at `start`, and the index just past its closing quote. */
function quotedLiteral(text: string, start: number): { value: string; end: number } | undefined {
  if (text[start] !== "'") return undefined;
  let value = "";
  let index = start + 1;
  for (;;) {
    const mark = text[index];
    if (mark === undefined) return undefined;
    if (!QUOTE_MARKS.has(mark)) { value += mark; index += 1; continue; }
    if (text[index + 1] === mark) { value += mark; index += 2; continue; }
    return mark === "'" ? { value, end: index + 1 } : undefined;
  }
}

// Only a host or legacy action can read as healthy, so asking under both readings recognizes exactly those two forms.
function windowsTaskRunsLauncher(definitions: readonly ServiceDefinition[]): boolean {
  return definitions.some((definition) => definition.path.startsWith("windows-task:\\"))
    && (windowsTaskAssetHealthy(definitions, { host: "ok" }) || windowsTaskAssetHealthy(definitions, undefined));
}
