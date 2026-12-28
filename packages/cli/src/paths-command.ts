import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { loadConfig, type ConfigEnvironment } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { CLI_ONLY_RECEIPT_WRITER, readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { serviceName } from "@cairn/host-service";
import { readInstallRecord } from "./host-install-record.ts";
import { launcherDigests, launcherHashes, launcherManifestPath } from "./launcher-source.ts";
import { readOptionalText } from "./optional-text.ts";
import { pathRulesFor } from "./path-identity.ts";
import { bootstrapPaths, type UninstallEnvironment } from "./uninstall-layout.ts";

export const PATHS_USAGE = "  cairn paths (prints this computer's Cairn folders, commands and services as JSON)";

/** Raised only when a field changes meaning or goes away; programs outside this repository read it. */
const PATHS_VERSION = 1;
const EXIT_UNREADABLE = 1;
const EXIT_USAGE = 2;
const EXIT_NOT_INSTALLED = 3;

type PathsReport = Readonly<{
  version: typeof PATHS_VERSION;
  role: "host" | "member" | "cli";
  configFolder: string | null;
  configFile: string | null;
  stateFolder: string | null;
  toolsFolder: string | null;
  commands: Readonly<Record<string, string>>;
  /** What the install record confirms registered; a planned service and a task only the receipt names are left out. */
  services: readonly string[];
}>;

type PathsContext = Readonly<{
  environment: ConfigEnvironment & UninstallEnvironment;
  platform: NodeJS.Platform;
  print: (line: string) => void;
  warn: (line: string) => void;
}>;

export async function runPathsCommand(args: readonly string[], context: PathsContext): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    context.print(PATHS_USAGE);
    return 0;
  }
  if (args.length !== 0) {
    context.warn(`usage:\n${PATHS_USAGE}`);
    return EXIT_USAGE;
  }
  try {
    const report = await readPaths(context);
    if (report === undefined) {
      context.warn("cairn: Cairn is not installed on this computer.");
      return EXIT_NOT_INSTALLED;
    }
    context.print(JSON.stringify(report));
    return 0;
  } catch (error) {
    context.warn(`cairn: cannot read this install: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_UNREADABLE;
  }
}

/** A host or member has an install record; a computer with only the command line tool has its receipt and command. */
async function readPaths(context: PathsContext): Promise<PathsReport | undefined> {
  const { environment, platform } = context;
  const paths = resolveHostInstallPaths(environment, "");
  const bootstrap = bootstrapPaths(environment, platform, paths.home);
  if (bootstrap === undefined) throw new Error("LOCALAPPDATA is not set, so Cairn's tools folder is unknown.");
  const toolsFolder = await present(bootstrap.tools) ? bootstrap.tools : null;
  const commands = toolsFolder === null ? {} : await installedCommands(toolsFolder, platform);
  const found = { version: PATHS_VERSION, toolsFolder, commands } as const;

  if (!await present(paths.recordPath)) {
    if (Object.keys(commands).length === 0 || !await cliOnlyReceipt(context)) return undefined;
    const config = await readOptionalText(paths.configPath) !== undefined;
    return { ...found, role: "cli", configFolder: config ? dirname(paths.configPath) : null, configFile: config ? paths.configPath : null, stateFolder: await present(paths.cairnState) ? paths.cairnState : null, services: [] };
  }
  const problems: string[] = [];
  const record = await readInstallRecord(paths.recordPath, problems);
  if (problems.length > 0) throw new Error(problems.join("; "));
  const config = await loadConfig({ environment, onWarning: context.warn });
  const saved = [...Object.values(record.services), ...record.corpusSyncService === undefined ? [] : [record.corpusSyncService]];
  const services = saved.filter((entry) => entry.recorded !== null).map((entry) => serviceName(entry.target));
  return {
    ...found,
    role: record.member === undefined && config.sidecar.fleet?.uplink !== undefined ? "host" : "member",
    configFolder: dirname(paths.configPath),
    configFile: paths.configPath,
    stateFolder: paths.cairnState,
    services: services.sort(),
  };
}

async function cliOnlyReceipt({ environment, platform }: PathsContext): Promise<boolean> {
  const path = receiptPath(environment, platform);
  if (path === undefined) return false;
  const receipt = await readReceipt(path);
  if (receipt === undefined) return false;
  if (receipt.entries.some((entry) => entry.writer === CLI_ONLY_RECEIPT_WRITER)) return true;
  if (receipt.torn || receipt.unreadable.length > 0) throw new Error(`damaged install receipt ${path}`);
  return false;
}

/** The commands the bootstrap recorded that are still as it wrote them; a replaced one is the person's. */
async function installedCommands(tools: string, platform: NodeJS.Platform): Promise<Record<string, string>> {
  const manifest = launcherManifestPath(tools);
  const text = await readOptionalText(manifest);
  if (text === undefined) return {};
  let recorded: unknown;
  try { recorded = JSON.parse(text); }
  catch (error) { throw new Error(`invalid command record ${manifest}`, { cause: error }); }
  const hashes = launcherHashes(recorded);
  const rules = pathRulesFor(platform);
  const commands = Object.create(null) as Record<string, string>;
  for (const path of Object.keys(hashes).sort()) {
    // Each command also has a .mjs script, which nobody runs by name.
    if (path.endsWith(".mjs")) continue;
    const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw new Error(`cannot read ${path}`, { cause: error });
    });
    if (bytes !== undefined && launcherDigests(hashes, platform, path).includes(createHash("sha256").update(bytes).digest("hex"))) {
      commands[rules.basename(path, ".cmd")] = path;
    }
  }
  return commands;
}

async function present(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(`cannot read ${path}`, { cause: error });
  }
}
