import { readFileSync } from "node:fs";
import { serviceName, type ServiceDefinition, type ServiceSpec } from "@cairn/host-service";

type Forms = Readonly<Record<string, readonly ServiceDefinition[]>>;
const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`../../../host-service/test/fixtures/windows-task/${name}.json`, import.meta.url), "utf8")) as Record<string, unknown>;

/** Definitions rendered by the unchanged manager (the previous action). */
export const LEGACY_FORMS = fixture("legacy-action-definitions").definitions as Forms;
/** The same specs rendered with the host action by the real XML builder and policy. */
export const HOST_FORMS = Object.fromEntries(Object.entries(fixture("host-action-definitions").definitions as Record<string, { definitions: ServiceDefinition[] }>)
  .map(([label, form]) => [label, form.definitions])) as Forms;

const CAPTURED_TASK = LEGACY_FORMS.always![0]!;
const CAPTURED_LAUNCHER_PATH = LEGACY_FORMS.always![1]!.path;

/** Just the action lines of the captured previous-form task, for fixtures that build the rest of the task text themselves. */
export function legacyActionLines(launcherPath: string): string[] {
  return legacyTaskText(launcherPath).split("\n").filter((line) => line.startsWith("Task/Actions/"));
}

/** The captured previous-form task text, pointed at the given launcher. Only the action argument names it. */
export function legacyTaskText(launcherPath: string): string {
  return CAPTURED_TASK.text.split("\n").map((line) => {
    if (!line.startsWith("Task/Actions/Exec/Arguments=")) return line;
    const value = Buffer.from(line.slice("Task/Actions/Exec/Arguments=".length), "base64").toString("utf8");
    return `Task/Actions/Exec/Arguments=${Buffer.from(value.replace(CAPTURED_LAUNCHER_PATH, launcherPath), "utf8").toString("base64")}`;
  }).join("\n");
}

export function fixtureLauncherText(spec: ServiceSpec): string {
  const serialized = JSON.stringify(spec);
  if (!/\.(?:connector|herdr|relay|sidecar)$/u.test(serviceName(spec.target))) return serialized;
  const quote = (value: string) => "'" + value.replaceAll(/['‘’‚‛]/gu, (mark) => mark + mark) + "'";
  return [
    `# ${serialized}`,
    ...Object.entries(spec.environment).map(([key, value]) => `$env:${key} = ${quote(value)}`),
    `$program = ${quote(spec.program)}`,
    `$programArguments = @(${spec.arguments.map(quote).join(", ")})`,
    "",
  ].join("\r\n");
}
