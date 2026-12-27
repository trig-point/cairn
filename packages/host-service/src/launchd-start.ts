import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { resolveFleetStatePath } from "@cairn/contract/config";
import { trustedPath } from "./antigravity-service.ts";
import type { ServiceDefinition } from "./service.ts";
import type { ServiceToolRunner } from "./command-policy.ts";
import { escapeXml, launchdProgramArguments, readLaunchdPlist, type PlistValue } from "./launchd-plist.ts";
import { serviceProgramArguments } from "./service-log.ts";

// packages/cli/src/release-link.ts names this folder and these files too: it runs before the build.
const SERVICES_FOLDER = "services";
const LINK = "current";
/** Names the last folder whose start was confirmed. It moves only then, so a killed update never loses the way back. */
const CONFIRMED = "confirmed";
const DEFINITION_FILE = "service.plist";
const SERVICE_FILE_KEYS = ["Label", "UserName", "GroupName", "RunAtLoad", "KeepAlive", "ThrottleInterval"];

/** macOS shows this file's name under Login Items, so it names the service: `cairn-connector`. */
const startFile = (root: string) => basename(root).replaceAll(".", "-");

/** Where one service's start folders are, the fixed program launchd starts, and the service file that names it. */
export type LaunchdStart = Readonly<{ root: string; program: string; file: string }>;

/**
 * `definition` is the full job; the service file keeps only what launchd itself needs, so no build changes it.
 * A system service passes its `account`: launchd runs a system job that names none as root.
 */
export function launchdStart(label: string, definition: string, account?: string): LaunchdStart {
  const plist = readLaunchdPlist(definition);
  const user = plist?.get("UserName");
  if (account !== undefined && (user?.kind !== "string" || user.value !== account)) throw new Error(`The system service ${label} must name the Cairn account`);
  const root = startRoot(label, definition);
  const program = join(root, LINK, startFile(root));
  const entries = SERVICE_FILE_KEYS.flatMap(key => {
    const value = plist?.get(key);
    return value === undefined ? [] : [`<key>${key}</key>${scalarText(value)}`];
  });
  entries.push(`<key>ProgramArguments</key><array><string>${escapeXml(program)}</string></array>`);
  return { root, program, file: `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${entries.join("")}</dict></plist>\n` };
}

function startRoot(label: string, definition: string): string {
  const named = launchdProgramArguments(definition)?.[0];
  if (isStartProgram(named, label)) return dirname(dirname(named));
  const environment = textEntries(readLaunchdPlist(definition)?.get("EnvironmentVariables"));
  return join(dirname(resolveFleetStatePath(undefined, Object.fromEntries(environment))), SERVICES_FOLDER, label);
}

export function isStartProgram(program: string | undefined, label: string): program is string {
  return program?.endsWith(`/${SERVICES_FOLDER}/${label}/${LINK}/${startFile(label)}`) === true;
}

export type InstalledStart = Readonly<{ definition: string; root: string; folder: string }>;

/** The confirmed job behind a service file that names a start program, or the only one there is; undefined when the file holds the whole job, or nothing is behind it. */
export async function readInstalledStart(serviceFile: string, label: string): Promise<InstalledStart | undefined> {
  const program = launchdProgramArguments(serviceFile)?.[0];
  if (!isStartProgram(program, label)) return undefined;
  const root = dirname(dirname(program));
  const [current, confirmed] = await Promise.all([readStartLink(root), readConfirmedStart(root)]);
  // Without `current` launchd has nothing to start, so the file alone stands for the job until a rerun.
  return current === undefined && confirmed !== undefined ? { ...confirmed, definition: serviceFile } : confirmed ?? current;
}

/** The job launchd's next start runs, confirmed or not. */
export async function readNextStart(program: string): Promise<string | undefined> {
  return (await readStartLink(dirname(dirname(program))))?.definition;
}

export function readConfirmedStart(root: string): Promise<InstalledStart | undefined> {
  return readStartLink(root, CONFIRMED);
}

async function readStartLink(root: string, link = LINK): Promise<InstalledStart | undefined> {
  try { return { definition: await readFile(join(root, link, DEFINITION_FILE), "utf8"), root, folder: await readlink(join(root, link)) }; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Whether `live` is the service file of the recorded job and its start folder is gone: with the folder there, `live` is the whole job. */
export function launchdStartMissing(label: string, recorded: readonly ServiceDefinition[] | null, live: readonly ServiceDefinition[]): boolean {
  const [job, file] = [recorded?.[0], live[0]];
  return recorded?.length === 1 && live.length === 1 && job!.path === file!.path && isStartProgram(launchdProgramArguments(file!.text)?.[0], label)
    && launchdStart(label, job!.text).file === file!.text;
}

export function startFolderName(definition: string): string {
  return createHash("sha256").update(startScript(definition)).update("\0").update(definition).digest("hex").slice(0, 32);
}

/** Writes the whole folder aside and tries its start program, so the link can only name one that works. */
export async function writeStartFolder(root: string, definition: string, runTool: ServiceToolRunner): Promise<string> {
  const name = startFolderName(definition);
  const next = join(root, `.next-${randomUUID()}`);
  await mkdir(next, { recursive: true, mode: 0o700 });
  try {
    await writeFile(join(next, DEFINITION_FILE), definition, { mode: 0o600 });
    await writeFile(join(next, startFile(root)), startScript(definition), { mode: 0o700 });
    await tryStart(join(next, startFile(root)), definition, runTool);
    if (!await sameFolder(join(root, name), next, startFile(root))) {
      await rm(join(root, name), { recursive: true, force: true });
      await rename(next, join(root, name));
    }
  } finally { await rm(next, { recursive: true, force: true }); }
  return name;
}

/** The rename replaces the link in one step, so launchd finds the old folder or the new one, never none. */
export async function moveStartLink(root: string, name: string, link = LINK): Promise<void> {
  const user = process.getuid?.();
  if (user === undefined) throw new Error("The start link needs a POSIX user");
  await trustedPath(join(root, name, startFile(root)), user, "The service's start program");
  const next = join(root, `.link-${randomUUID()}`);
  await symlink(name, next);
  try { await rename(next, join(root, link)); }
  catch (error) { await rm(next, { force: true }); throw error; }
}

export function confirmStartFolder(root: string, name: string): Promise<void> {
  return moveStartLink(root, name, CONFIRMED);
}

export async function pruneStartFolders(root: string, kept: readonly string[]): Promise<void> {
  for (const name of await readdir(root)) {
    if (name !== LINK && name !== CONFIRMED && !kept.includes(name)) await rm(join(root, name), { recursive: true, force: true });
  }
}

/**
 * The program launchd starts. It ends as the real program under the same process ID, so `ps` names the release.
 * With `--check` it prints the command it would become instead of starting it.
 */
function startScript(definition: string): string {
  const { directory, environment, words } = launchParts(definition);
  const program = serviceProgramArguments(words) ?? words;
  const files = [...new Set([words[0]!, ...program.slice(0, 2).filter(word => word.startsWith("/"))])];
  return [
    "#!/bin/sh",
    `cd ${shellQuote(directory)} || exit 1`,
    ...[...environment].map(([key, value]) => `export ${key}=${shellQuote(value)}`),
    `launch() { exec "$@" ${words.map(shellQuote).join(" ")}; }`,
    "if [ \"$1\" = --check ]; then",
    `  for file in ${files.map(shellQuote).join(" ")}; do [ -r "$file" ] || { echo "Cannot read $file" >&2; exit 1; }; done`,
    ...(program === words ? [] : [`  ${shellQuote(words[0]!)} --version >/dev/null || exit 1`]),
    "  launch /usr/bin/printf '%s\\0'",
    "fi",
    "launch",
    "",
  ].join("\n");
}

async function tryStart(path: string, definition: string, runTool: ServiceToolRunner): Promise<void> {
  const tried = await runTool(path, ["--check"]);
  if (tried.exitCode !== 0) throw new Error(`The new start program failed its check: ${tried.stderr.trim() || `exit ${String(tried.exitCode)}`}`);
  if (tried.stdout !== launchParts(definition).words.map(word => `${word}\0`).join("")) throw new Error("The new start program would run another command.");
}

function launchParts(definition: string) {
  const plist = readLaunchdPlist(definition);
  const words = launchdProgramArguments(definition);
  const directory = plist?.get("WorkingDirectory");
  if (words === undefined || words.length === 0 || directory?.kind !== "string") throw new Error("The service definition has no command or folder");
  return { words, directory: directory.value, environment: textEntries(plist?.get("EnvironmentVariables")) };
}

function textEntries(value: PlistValue | undefined): ReadonlyMap<string, string> {
  return new Map(value?.kind !== "dict" ? [] : [...value.entries].flatMap(([key, entry]) => entry.kind === "string" ? [[key, entry.value] as const] : []));
}

function scalarText(value: PlistValue): string {
  if (value.kind === "boolean") return value.value ? "<true/>" : "<false/>";
  if (value.kind !== "string" && value.kind !== "integer") throw new Error(`Unexpected ${value.kind} in the service definition`);
  return `<${value.kind}>${escapeXml(value.value)}</${value.kind}>`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function sameFolder(existing: string, next: string, program: string): Promise<boolean> {
  const present = await lstat(existing).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (present === undefined) return false;
  const texts = await Promise.all([existing, next].flatMap(folder => [DEFINITION_FILE, program].map(name => readFile(join(folder, name), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }))));
  return texts[0] === texts[2] && texts[1] === texts[3];
}
