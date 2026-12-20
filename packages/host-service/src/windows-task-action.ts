import { win32 } from "node:path";
import type { AssetHealth, ServiceDefinition } from "./service.ts";

const COMMAND_KEY = "Task/Actions/Exec/Command";
const ARGUMENTS_KEY = "Task/Actions/Exec/Arguments";
const TASK_PATH_PREFIX = "windows-task:\\";
const LEGACY_COMMAND = "powershell.exe";
const HOST_FILE = /^cairn-task-host-[0-9a-f]{64}\.exe$/u;

type TaskAction = Readonly<{ command: string; arguments: string; launcherPath: string }>;

const legacyArguments = (launcherPath: string): string => `-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${launcherPath}"`;
const decode = (value: string): string => Buffer.from(value, "base64").toString("utf8");
const encode = (value: string): string => Buffer.from(value, "utf8").toString("base64");

/**
 * The fields of a task definition as inspect and render return it: one `<XML path>=<base64 UTF-8 value>` line per
 * field. Undefined for a definition that is not a task, or a line that is not in that form.
 */
export function windowsTaskFields(definition: ServiceDefinition): ReadonlyMap<string, string> | undefined {
  if (!definition.path.startsWith(TASK_PATH_PREFIX)) return undefined;
  const fields = new Map<string, string>();
  for (const line of definition.text.split("\n")) {
    const split = line.indexOf("=");
    if (split <= 0) return undefined;
    fields.set(line.slice(0, split), decode(line.slice(split + 1)));
  }
  return fields;
}

function taskAction(definitions: readonly ServiceDefinition[]): TaskAction | undefined {
  const task = definitions.find((definition) => definition.path.startsWith(TASK_PATH_PREFIX));
  const launcher = definitions.find((definition) => !definition.path.startsWith(TASK_PATH_PREFIX));
  if (task === undefined || launcher === undefined || definitions.length !== 2) return undefined;
  const lines = new Map(task.text.split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const));
  const command = lines.get(COMMAND_KEY);
  const args = lines.get(ARGUMENTS_KEY);
  return command === undefined || args === undefined ? undefined : { command: decode(command), arguments: decode(args), launcherPath: launcher.path };
}

function isLegacyAction(action: TaskAction): boolean {
  return action.command === LEGACY_COMMAND && action.arguments === legacyArguments(action.launcherPath);
}

function isHostAction(action: TaskAction): boolean {
  return action.arguments === `"${action.launcherPath}"` && HOST_FILE.test(win32.basename(action.command))
    && win32.dirname(action.command).toLowerCase() === win32.dirname(action.launcherPath).toLowerCase();
}

/**
 * The definitions this release would have rendered before the host action existed: the host
 * action swapped back for the PowerShell one, launcher unchanged. Undefined unless the rendered
 * action is exactly the host form, so a legacy or foreign task never rebuilds to itself.
 */
export function legacyWindowsTaskDefinitions(rendered: readonly ServiceDefinition[]): readonly ServiceDefinition[] | undefined {
  const action = taskAction(rendered);
  if (action === undefined || !isHostAction(action)) return undefined;
  const swap = new Map([[COMMAND_KEY, LEGACY_COMMAND], [ARGUMENTS_KEY, legacyArguments(action.launcherPath)]]);
  return rendered.map((definition) => !definition.path.startsWith(TASK_PATH_PREFIX) ? definition : {
    path: definition.path,
    text: definition.text.split("\n").map((line) => {
      const key = line.slice(0, line.indexOf("="));
      const replacement = swap.get(key);
      return replacement === undefined ? line : `${key}=${encode(replacement)}`;
    }).join("\n"),
  });
}

/**
 * One health rule for every reader that calls a task good. A backend without a task action has no
 * asset; an exact legacy action has none to check and reads as absent; a host action needs the
 * inspection to have hashed the named file as `ok`. Any other action is never healthy.
 */
export function windowsTaskAssetHealthy(definitions: readonly ServiceDefinition[], assetHealth: AssetHealth | undefined): boolean {
  if (!definitions.some((definition) => definition.path.startsWith(TASK_PATH_PREFIX))) return true;
  const action = taskAction(definitions);
  if (action === undefined) return false;
  if (isLegacyAction(action)) return assetHealth === undefined;
  return isHostAction(action) && assetHealth?.host === "ok";
}

/** The host file a present task's action names, when it is the host form. */
export function windowsTaskHostFile(definitions: readonly ServiceDefinition[]): Readonly<{ path: string; digest: string }> | undefined {
  const action = taskAction(definitions);
  if (action === undefined || !isHostAction(action)) return undefined;
  return { path: action.command, digest: win32.basename(action.command).slice("cairn-task-host-".length, -".exe".length) };
}
