import { readdir, readlink } from "node:fs/promises";
import { posix } from "node:path";
import { AGY_LAUNCHER_PATH_KEY, AGY_PATH_KEY, serviceFileExists } from "./antigravity-service.ts";
import type { ToolRunner } from "./command-policy.ts";
import type { VerifiedAntigravityPaths } from "./service.ts";

const SYSTEMD_BUS = "org.freedesktop.systemd1";
const MANAGER_PATH = "/org/freedesktop/systemd1";
const MANAGER = `${SYSTEMD_BUS}.Manager`;
const SERVICE = `${SYSTEMD_BUS}.Service`;
const ANTIGRAVITY_CHECK = [
  '[ "$PATH" = "$1" ]',
  `[ "\${${AGY_PATH_KEY}-}" = "$2" ]`,
  `[ "\${${AGY_LAUNCHER_PATH_KEY}-}" = "$3" ]`,
  '[ -f "$2" ] && [ -x "$2" ]',
  '[ -f "$3" ] && [ -x "$3" ]',
  '[ "$(command -v agy)" -ef "$2" ]',
  '[ "$(command -v agy-launcher)" -ef "$3" ]',
].join(" && ");

const ANTIGRAVITY_BINARY_CHECK = [
  '[ "$PATH" = "$1" ]',
  `[ "\${${AGY_PATH_KEY}-}" = "$2" ]`,
  `[ -z "\${${AGY_LAUNCHER_PATH_KEY}-}" ]`,
  '[ -f "$2" ] && [ -x "$2" ]',
  '[ "$(command -v agy)" -ef "$2" ]',
].join(" && ");

export const SOURCE_PROPERTIES = ["Names", "DropInPaths", "NeedDaemonReload"];
export const INSTANCE_PROPERTIES = ["InvocationID", "InactiveExitTimestampMonotonic", "ExecMainStartTimestampMonotonic"];

export function antigravityCheckCommand(path: string, pair: VerifiedAntigravityPaths): readonly string[] {
  return pair.launcher === undefined
    ? ["/bin/sh", "-c", ANTIGRAVITY_BINARY_CHECK, "cairn-antigravity-check", path, pair.binary]
    : ["/bin/sh", "-c", ANTIGRAVITY_CHECK, "cairn-antigravity-check", path, pair.binary, pair.launcher];
}

async function busReading(runTool: ToolRunner, type: string, command: string, ...argumentsList: string[]): Promise<readonly unknown[]> {
  const run = await runTool("busctl", ["--user", "--json=short", command, SYSTEMD_BUS, ...argumentsList]);
  if (run.exitCode !== 0) throw new Error(`systemd could not read ${argumentsList.at(-1)}`);
  const reply: unknown = JSON.parse(run.stdout);
  if (typeof reply !== "object" || reply === null || !("type" in reply) || reply.type !== type
      || !("data" in reply) || !Array.isArray(reply.data)) throw new Error("systemd returned unreadable D-Bus evidence");
  return reply.data as unknown[];
}

type UnitSource = Readonly<{ unit: string; state: ReadonlyMap<string, string> }>;

export async function verifySystemdSources(runTool: ToolRunner, directory: string, sources: readonly UnitSource[], allowStale = false): Promise<void> {
  const unitPaths = await busReading(runTool, "as", "get-property", MANAGER_PATH, MANAGER, "UnitPath");
  if (!unitPaths.every((path): path is string => typeof path === "string" && posix.isAbsolute(path)) || !unitPaths.includes(directory)) {
    throw new Error("systemd did not report the unit directory in its search path");
  }
  const units = new Set(sources.map(({ unit }) => unit));
  await verifyNoForeignAliases(unitPaths, units);
  for (const { unit, state } of sources) {
    const load = state.get("LoadState");
    const expectedFragment = posix.join(directory, unit);
    const loaded = load === "loaded" && state.get("FragmentPath") === expectedFragment;
    const absent = load === "not-found" && state.get("FragmentPath") === "";
    if ((!loaded && !absent) || state.get("Names") !== unit || state.get("DropInPaths") !== "") {
      throw new Error(`${unit} has a foreign fragment, alias or drop-in in systemd`);
    }
    await verifyFragmentAndDropIns(unitPaths, unit, expectedFragment);
    const reload = state.get("NeedDaemonReload");
    if (reload !== "no" && !(reload === "yes" && (allowStale || absent))) throw new Error(`${unit} has stale systemd source evidence`);
  }
}

async function verifyNoForeignAliases(unitPaths: readonly string[], units: ReadonlySet<string>): Promise<void> {
  for (const root of unitPaths) {
    for (const entry of await entries(root)) {
      if (entry.isSymbolicLink() && !units.has(entry.name) && /\.(?:service|timer)$/u.test(entry.name)
          && units.has(posix.basename(await readlink(posix.join(root, entry.name))))) {
        throw new Error(`systemd has a foreign alias at ${posix.join(root, entry.name)}`);
      }
    }
  }
}

async function verifyFragmentAndDropIns(unitPaths: readonly string[], unit: string, expectedFragment: string): Promise<void> {
  const dropIns = candidateDropIns(unit);
  for (const root of unitPaths) {
    const fragment = posix.join(root, unit);
    if (fragment !== expectedFragment && await serviceFileExists(fragment)) throw new Error(`${unit} has a competing fragment at ${fragment}`);
    for (const dropIn of dropIns) {
      const folder = posix.join(root, dropIn);
      if ((await entries(folder)).some(entry => entry.name.endsWith(".conf"))) throw new Error(`${unit} has a foreign drop-in in ${folder}`);
    }
  }
}

function candidateDropIns(unit: string): readonly string[] {
  const [name, kind] = [unit.slice(0, unit.lastIndexOf(".")), posix.extname(unit)];
  const prefixes = [...name.matchAll(/-/gu)].map(match => `${name.slice(0, match.index + 1)}${kind}.d`);
  return [`${unit}.d`, ...prefixes, `${kind.slice(1)}.d`];
}

async function entries(path: string) {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function systemdAntigravityReady(runTool: ToolRunner, unit: string, state: ReadonlyMap<string, string>,
    path: string, pair: VerifiedAntigravityPaths): Promise<boolean> {
  if (state.get("ActiveState") !== "active" || !/^[1-9]\d*$/u.test(state.get("MainPID") ?? "")
      || !/^[0-9a-f]{32}$/u.test(state.get("InvocationID") ?? "")) return false;
  const activation = Number(state.get("InactiveExitTimestampMonotonic"));
  const main = Number(state.get("ExecMainStartTimestampMonotonic"));
  if (!Number.isSafeInteger(activation) || activation <= 0 || !Number.isSafeInteger(main) || main < activation) return false;
  const [object] = await busReading(runTool, "o", "call", MANAGER_PATH, MANAGER, "GetUnit", "s", unit);
  if (typeof object !== "string" || !object.startsWith(`${MANAGER_PATH}/unit/`)) return false;
  const records = await busReading(runTool, "a(sasbttttuii)", "get-property", object, SERVICE, "ExecStartPre");
  const [command] = records;
  if (records.length !== 1 || !Array.isArray(command)) return false;
  const [program, argv, ignoreFailure, , started, , ended, pid, code, status] = command as unknown[];
  const expected = antigravityCheckCommand(path, pair);
  // systemd can fork ExecStartPre before recording the transition out of inactive.
  return program === expected[0] && Array.isArray(argv) && argv.length === expected.length
    && expected.every((part, index) => argv[index] === part) && ignoreFailure === false
    && typeof started === "number" && Number.isSafeInteger(started) && started > 0
    && typeof ended === "number" && Number.isSafeInteger(ended) && ended >= started && ended >= activation && ended <= main
    && typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && code === 1 && status === 0;
}
