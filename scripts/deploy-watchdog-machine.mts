/** The watchdog's machine file, last finished cycle and alerts, read by the watchdog and by the host update that needs it alive. */
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** The watchdog runs every few minutes, so one late cycle passes and a stopped watchdog does not. */
const LAST_CYCLE_LIMIT_MS = 10 * 60_000;
export type Machine = { sshHost: string; origin: string; stateFile: string; folder: string; alertCommand: string[]; agentCommand?: string[]; accessFile?: string };
export const lastCyclePath = (folder: string): string => join(folder, "last-cycle.json");
export const alertsPath = (folder: string): string => join(folder, "alerts.json");
/** The open condition of a watchdog that cannot check at all. */
export const BLIND = "blind";
export const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function parseMachine(value: unknown): Machine {
  const fields = record(value) ?? {};
  const text = (name: string, valid: (found: string) => boolean, shape: string): string => {
    const found = fields[name];
    if (typeof found !== "string" || found === "") throw new Error(`machine file is missing ${name}`);
    if (!valid(found)) throw new Error(`machine file field ${name} must be ${shape}`);
    return found;
  };
  const command = (name: string): string[] => {
    const found = fields[name];
    if (found === undefined) throw new Error(`machine file is missing ${name}`);
    if (!Array.isArray(found) || found.length === 0 || !found.every((part) => typeof part === "string" && part !== "")) {
      throw new Error(`machine file field ${name} must be a list: the program, then its arguments`);
    }
    return found as string[];
  };
  const alertCommand = command("alertCommand");
  return {
    // A leading dash would reach ssh as an option.
    sshHost: text("sshHost", (found) => !found.startsWith("-"), "an ssh host name"),
    origin: text("origin", (found) => URL.parse(found)?.protocol === "https:", "an https address"),
    stateFile: text("stateFile", isAbsolute, "an absolute path"),
    folder: text("folder", isAbsolute, "an absolute path"),
    alertCommand,
    ...(fields.agentCommand === undefined ? {} : { agentCommand: command("agentCommand") }),
    ...(fields.accessFile === undefined ? {} : { accessFile: text("accessFile", isAbsolute, "an absolute path") }),
  };
}

/** A JSON error quotes the text it could not parse, and the machine file is never printed. */
function readPrivateJson(path: string, name: string): unknown {
  let failure: string;
  try { return JSON.parse(readFileSync(path, "utf8")) as unknown; }
  catch (error) { failure = error instanceof SyntaxError ? "not JSON" : String(record(error)?.code); }
  throw new Error(`${name} cannot be read (${failure})`);
}

export const readMachine = (path: string): Machine => parseMachine(readPrivateJson(path, "machine file"));

/** Other open conditions pass: the update may be their repair. Every cycle writes this file, so a missing one is a fault. */
function alertProblems(folder: string): string[] {
  const { open, pending } = record(readPrivateJson(alertsPath(folder), "the watchdog's alerts")) ?? {};
  if (!Array.isArray(open) || !Array.isArray(pending)) return ["the watchdog's alerts are not an alert queue"];
  return [...(pending.length > 0 ? ["the watchdog has an alert it could not send"] : []), ...(open.includes(BLIND) ? ["the watchdog cannot check"] : [])];
}

/** Why an update must not start: nobody would alert if it failed. The machine file is read again on each call. */
export function watchdogProblems(machinePath: string, statePath: string, now: number): string[] {
  try {
    const { folder, stateFile } = readMachine(machinePath);
    if (stateFile !== statePath) return ["the watchdog watches another state file"];
    const finishedAt = Date.parse(String(record(readPrivateJson(lastCyclePath(folder), "the watchdog's last cycle"))?.finishedAt));
    if (Number.isNaN(finishedAt)) return ["the watchdog's last cycle has no finish time"];
    const age = now - finishedAt;
    if (Math.abs(age) <= LAST_CYCLE_LIMIT_MS) return alertProblems(folder);
    return [`the watchdog's last cycle finished ${String(Math.ceil(Math.abs(age) / 60_000))} min ${age > 0 ? "ago" : "in the future"}; the limit is ${String(LAST_CYCLE_LIMIT_MS / 60_000)} min`];
  } catch (error) { return [error instanceof Error ? error.message : String(error)]; }
}
