import { AGY_LAUNCHER_PATH_KEY, AGY_PATH_KEY, SERVICE_ENVIRONMENT_KEYS, windowsTaskFields, type ServiceDefinition } from "@cairn/host-service";
import { HERDR_CONSENT_CODE, type HerdrChangeCause, type InstallReasonCode } from "./install-shared-types.ts";

const LAUNCHD_RENDERED_FIELDS = new Set([
  "Label", "Program", "ProgramArguments", "WorkingDirectory", "EnvironmentVariables", "RunAtLoad",
  "KeepAlive", "StartInterval", "ThrottleInterval", "StandardOutPath", "StandardErrorPath",
  ...[...SERVICE_ENVIRONMENT_KEYS, "PATH", AGY_PATH_KEY, AGY_LAUNCHER_PATH_KEY].map(key => `EnvironmentVariables.${key}`),
]);

const WINDOWS_TASK_FIELDS = new Set([
  "Task/@version", "Task/RegistrationInfo/URI", "Task/Actions/@Context",
  ...["Command", "Arguments", "WorkingDirectory"].map(name => `Task/Actions/Exec/${name}`),
  ...["@id", "UserId", "RunLevel", "LogonType"].map(name => `Task/Principals/Principal/${name}`),
  ...["MultipleInstancesPolicy", "DisallowStartIfOnBatteries", "StopIfGoingOnBatteries", "AllowHardTerminate", "StartWhenAvailable",
    "RunOnlyIfNetworkAvailable", "AllowStartOnDemand", "Enabled", "Hidden", "RunOnlyIfIdle", "WakeToRun", "ExecutionTimeLimit", "Priority",
    "UseUnifiedSchedulingEngine", "IdleSettings/Duration", "IdleSettings/WaitTimeout", "IdleSettings/StopOnIdleEnd", "IdleSettings/RestartOnIdle",
    "RestartOnFailure/Count", "RestartOnFailure/Interval"].map(name => `Task/Settings/${name}`),
  ...["UserId", "Enabled", "Delay", "StartBoundary", "EndBoundary", "ExecutionTimeLimit"].map(name => `Task/Triggers/LogonTrigger/${name}`),
  ...["Enabled", "StartBoundary", "EndBoundary", "ExecutionTimeLimit", "RandomDelay", "Repetition/Interval", "Repetition/Duration",
    "Repetition/StopAtDurationEnd"].map(name => `Task/Triggers/TimeTrigger/${name}`),
]);

const LAUNCHER_FIELDS = new Map([
  ["Launcher.Program", "$program = "], ["Launcher.ProgramArguments", "$programArguments = "],
  ["Launcher.WorkingDirectory", "Set-Location -LiteralPath "],
  ...[...new Set([...SERVICE_ENVIRONMENT_KEYS, "HOME", "USERPROFILE", "PATH", "HERDR_SOCKET_PATH", AGY_PATH_KEY, AGY_LAUNCHER_PATH_KEY])]
    .map<[string, string]>(key => [`Launcher.EnvironmentVariables.${key}`, `$env:${key} = `]),
]);
const WINDOWS_CHANGE_NAMES = new Set(["other Windows task fields", "Launcher", ...WINDOWS_TASK_FIELDS, ...LAUNCHER_FIELDS.keys()]);

function taskParts(definitions: readonly ServiceDefinition[]) {
  const task = definitions.find(definition => definition.path.startsWith("windows-task:\\"));
  const launcher = definitions.find(definition => !definition.path.startsWith("windows-task:\\"));
  return { task, fields: task === undefined ? undefined : windowsTaskFields(task), launcher };
}

/** Names changes against the recorded task without printing any definition values. */
export function windowsHerdrChangedFields(recorded: readonly ServiceDefinition[], proposed: readonly ServiceDefinition[], comparison: "live" | "rendered"): string[] {
  const before = taskParts(recorded), after = taskParts(proposed);
  const names = new Set<string>();
  if (before.task?.path !== after.task?.path) names.add("other Windows task fields");
  for (const key of new Set([...(before.fields?.keys() ?? []), ...(after.fields?.keys() ?? [])])) {
    if (before.fields?.get(key) !== after.fields?.get(key)) names.add(WINDOWS_TASK_FIELDS.has(key) ? key : "other Windows task fields");
  }
  if (names.size === 0 && before.task?.text !== after.task?.text) names.add("other Windows task fields");
  if (before.launcher?.path !== after.launcher?.path || before.launcher?.text !== after.launcher?.text) {
    const oldLines = before.launcher?.text.split(/\r?\n/u) ?? [], newLines = after.launcher?.text.split(/\r?\n/u) ?? [];
    const changed = [...LAUNCHER_FIELDS].filter(([, prefix]) => oldLines.filter(line => line.startsWith(prefix)).join("\n")
      !== newLines.filter(line => line.startsWith(prefix)).join("\n"));
    if (changed.length === 0 || before.launcher?.path !== after.launcher?.path) names.add("Launcher");
    for (const [name] of changed) names.add(name);
  }
  return [...names].sort().map(name => `${comparison} ${name}`);
}

function supportedChangeName(field: string): boolean {
  return LAUNCHD_RENDERED_FIELDS.has(field) || field === "appliedDigest" || ["live ", "rendered "].some(prefix =>
    field.startsWith(prefix) && WINDOWS_CHANGE_NAMES.has(field.slice(prefix.length)));
}

const CAUSE_LABELS: Readonly<Record<HerdrChangeCause, string>> = {
  "definition-changed": "definition changed", "task-host-changed": "task host changed", "pending-restart": "pending restart",
  "not-owned": "not owned", "not-loaded": "not loaded", "task-asset-unhealthy": "task asset unhealthy", "not-running": "not running",
  "antigravity-unverified": "Antigravity unverified", "legacy-removal": "old Herdr service removal",
};

const SAME_COMMAND = "Rerun the same command with --restart-herdr.";

/** The refusal text for a plan that would restart Herdr. */
export function herdrConsentReason(cause: HerdrChangeCause, changedFields?: readonly string[]): string {
  const fields = cause === "definition-changed" ? (changedFields ?? []) : [];
  const supported = fields.filter(supportedChangeName);
  if (supported.length < fields.length) supported.push("other launchd fields");
  const detail = supported.length ? `: ${supported.join(", ")}` : "";
  return `Herdr would restart (${CAUSE_LABELS[cause]}${detail}), which ends its panes. ${SAME_COMMAND}`;
}

/** The install's own refusal, with its context, telling a setup run to rerun setup with its consent option. */
export function setupConsentReason(reason: string, command = "cairn setup"): string {
  const retry = `Rerun ${command} with --restart-herdr.`;
  return reason.includes(SAME_COMMAND) ? reason.replace(SAME_COMMAND, retry) : `${reason} ${retry}`;
}

export function herdrConsentCode(cause: HerdrChangeCause): InstallReasonCode {
  return { code: HERDR_CONSENT_CODE, cause };
}

/** The line a runner matches: the code and cause first, then the text. */
export function codedReason(reasonCode: InstallReasonCode, reason: string): string {
  return `${reasonCode.code} (${reasonCode.cause}): ${reason}`;
}
