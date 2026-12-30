import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { ATTACHMENT_LINE_PREFIX, CODEX_SLASH_COMMANDS, MAX_SLASH_COMMANDS, SLASH_COMMAND_NAME_PATTERN, supportedAgentKindFor, type SlashCommand, type MachineSlashCommands, type SupportedAgentKind } from "@cairn/contract";
import type { RawFeedEvent } from "@cairn/contract/fleet";
import { containsPath, LinkResolver, pathKey, refused, unlinkedPath, type Resolution } from "./slash-command-paths.ts";
import { codexSessionFile } from "./sessions/tokens.ts";

type ScopeKind = "user" | "project" | "plugin";
/** One problem found by a scan, named by its root and root-relative path, never the resolved target. */
type SlashDiagnostic = Readonly<{ agent: SupportedAgentKind; scope: ScopeKind; source: string; path: string; problem: string }>;
type RootRecord = Readonly<{ source: string; entries: readonly SlashCommand[] }>;
type DiscoveryOptions = Readonly<{
  homeDirectory?: string;
  previousRoots?: Map<string, RootRecord>;
  claudeHome: string;
  codexHome: string;
  agentKind: SupportedAgentKind;
  cwd?: string;
  projectOnly?: boolean;
  onDiagnostic: (message: string, diagnostic?: SlashDiagnostic) => void;
}>;
type Metadata = Readonly<{ name?: string; description: string; invocable: boolean }>;

const CODEX_COMMANDS = new Set<string>(CODEX_SLASH_COMMANDS);

const commandName = new RegExp(SLASH_COMMAND_NAME_PATTERN, "u");
const ATTACHED_IMAGE_TAIL = new RegExp(`(?:\\r?\\n){2}${ATTACHMENT_LINE_PREFIX} [^\\r\\n]*(?:\\r?\\n${ATTACHMENT_LINE_PREFIX} [^\\r\\n]*)*$`, "u");

export function codexSkillPrompt(text: string, skills: readonly string[], direction: "send" | "display"): string {
  const from = direction === "send" ? "/" : "$";
  const to = direction === "send" ? "$" : "/";
  if (!text.startsWith(from)) return text;
  const typed = direction === "display" ? text.replace(ATTACHED_IMAGE_TAIL, "") : text;
  if (/[\r\n]/u.test(typed)) return text;
  const [token] = typed.split(/\s/u, 1);
  if (token === undefined) return text;
  const slashName = `/${token.slice(1)}`;
  if (!commandName.test(slashName) || CODEX_COMMANDS.has(slashName) || !skills.includes(slashName)) return text;
  // A trailing space closes Codex's `$` skill popup so Enter submits instead of picking from the list.
  const suffix = direction === "send" && token.length === text.length ? " " : "";
  return `${to}${text.slice(1)}${suffix}`;
}

type Scan = Readonly<{
  options: DiscoveryOptions;
  resolver: LinkResolver;
  home: Readonly<{ logical: string; real: string | undefined }>;
  project: Readonly<{ real?: string; failed: boolean }> | undefined;
  previousRoots: Map<string, RootRecord>;
  limits: Set<string>;
  touched: Set<string>;
}>;
type RootScan = { readonly scan: Scan; readonly scope: ScopeKind; readonly source: string; readonly real: string; failed: boolean };
/** Where a link found below this point may resolve: `free` admits any local target (user scope above its first directory link). */
type Descent = Readonly<{ roots: readonly string[]; free: boolean }>;
type Entry = Readonly<{ real: string; details: Stats; descent: Descent }>;
type Collect = (root: RootScan, found: Map<string, SlashCommand>) => Promise<void>;
const MAX_PLUGIN_REGISTRY_BYTES = 1_048_576;
const MAX_SCAN_DEPTH = 16;
const HEADER_BYTES = 16_384;
const MAX_VISITED_ENTRIES = 5_000;
const MAX_LOGGED_PROBLEMS = 1_000;
const MAX_SESSION_META_BYTES = 1_048_576;
const REFRESH_MS = 60_000;
const MUSE_SKILLS_REFRESH_MS = 10 * 60_000;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

async function archivedCodexSessionFile(codexHome: string, sessionId: string): Promise<string | undefined> {
  if (!UUID_SHAPE.test(sessionId)) return undefined;
  const folder = join(codexHome, "archived_sessions");
  const names = await readdir(folder).catch((error: unknown) => {
    if (missing(error)) return [];
    throw error;
  });
  const name = names.find((candidate) => candidate.startsWith("rollout-") && candidate.endsWith(`-${sessionId}.jsonl`));
  return name === undefined ? undefined : join(folder, name);
}

async function readFirstLine(filePath: string): Promise<string | undefined> {
  const handle = await open(filePath, "r");
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let line = Buffer.alloc(0);
    while (line.length < MAX_SESSION_META_BYTES) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, line.length);
      if (bytesRead > 0) line = Buffer.concat([line, chunk.subarray(0, bytesRead)]);
      const end = line.indexOf("\n");
      if (end >= 0 || bytesRead === 0) {
        return line.length === 0 ? undefined : (end < 0 ? line : line.subarray(0, end)).toString("utf8");
      }
    }
    return undefined;
  } finally { await handle.close(); }
}

async function readCodexSessionCwd(
  codexHome: string,
  sessionId: string,
  onDiagnostic: (message: string) => void,
): Promise<string | undefined> {
  try {
    const filePath = await codexSessionFile(codexHome, sessionId) ?? await archivedCodexSessionFile(codexHome, sessionId);
    if (filePath === undefined || !(await lstat(filePath)).isFile()) return undefined;
    const text = await readFirstLine(filePath);
    const first = text === undefined ? undefined : object(JSON.parse(text));
    const cwd = first?.type === "session_meta" ? object(first.payload)?.cwd : undefined;
    return typeof cwd === "string" && cwd.length > 0 ? cwd : undefined;
  } catch (error: unknown) {
    if (!missing(error)) {
      onDiagnostic(`Slash commands: cannot read Codex session folder (${error instanceof Error ? error.name : typeof error})`);
    }
    return undefined;
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function missing(error: unknown): boolean {
  return object(error)?.code === "ENOENT";
}

function report(scan: Scan, scope: ScopeKind, source: string, path: string, problem: string): void {
  const diagnostic: SlashDiagnostic = { agent: scan.options.agentKind, scope, source, path, problem };
  scan.options.onDiagnostic(`Slash commands: ${problem}: ${diagnostic.agent} ${scope} ${source}${path === "" ? "" : `/${path}`}`, diagnostic);
}

function rootProblem(root: RootScan, path: string, problem: string): void {
  report(root.scan, root.scope, root.source, path, problem);
}

function limitDiagnostic(root: RootScan, limit: string): void {
  if (root.scan.limits.has(limit)) return;
  root.scan.limits.add(limit);
  rootProblem(root, "", limit);
}

async function readRegistry(path: string): Promise<string | undefined> {
  const details = await stat(path);
  if (!details.isFile()) throw new Error("plugin registry is not a file");
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(MAX_PLUGIN_REGISTRY_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return total > MAX_PLUGIN_REGISTRY_BYTES ? undefined : buffer.subarray(0, total).toString("utf8");
  } finally { await handle.close(); }
}

async function readHeader(path: string): Promise<string> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally { await handle.close(); }
}

async function metadata(real: string, root: RootScan, label: string, known?: Stats): Promise<Metadata | undefined> {
  try {
    if (!(known ?? await stat(real)).isFile()) { rootProblem(root, label, "refused (not a regular file)"); return undefined; }
    const header = await readHeader(real);
    if (!header.startsWith("---\n") && !header.startsWith("---\r\n")) return { description: "", invocable: true };
    const lines = header.split(/\r?\n/u);
    const end = lines.indexOf("---", 1);
    if (end < 0) throw new Error("unterminated frontmatter");
    const { parseDocument } = await import("yaml");
    const document = parseDocument(lines.slice(1, end).join("\n"));
    if (document.errors.length > 0) throw new Error("invalid frontmatter");
    const fields = object(document.toJS({ maxAliasCount: 20 }));
    if (fields === undefined) throw new Error("frontmatter must be an object");
    if (fields.description !== undefined && typeof fields.description !== "string") throw new Error("invalid description");
    if (fields.name !== undefined && typeof fields.name !== "string") throw new Error("invalid name");
    if (fields["user-invocable"] !== undefined && typeof fields["user-invocable"] !== "boolean") throw new Error("invalid user-invocable");
    return {
      ...(typeof fields.name === "string" ? { name: fields.name } : {}),
      description: typeof fields.description === "string" ? fields.description.replace(/\s+/gu, " ").trim().slice(0, 240) : "",
      invocable: fields["user-invocable"] !== false,
    };
  } catch (error) {
    if (!missing(error)) rootProblem(root, label, "cannot read");
    return undefined;
  }
}

/** Only a failure to list the root itself marks the root failed; a deeper folder drops out for this scan. */
async function directory(path: string, root: RootScan, label: string): Promise<string[]> {
  try { return (await readdir(path)).sort(); }
  catch (error) {
    if (!missing(error)) {
      if (label === "") root.failed = true;
      rootProblem(root, label, "cannot read");
    }
    return [];
  }
}

function addCommand(found: Map<string, SlashCommand>, name: string, info: Metadata | undefined, root: RootScan, label: string): void {
  if (info === undefined || !info.invocable) return;
  if (!commandName.test(name)) {
    rootProblem(root, label, "invalid name");
    return;
  }
  if (found.has(name) || found.size < MAX_SLASH_COMMANDS) found.set(name, { name, description: info.description });
  else limitDiagnostic(root, "MAX_SLASH_COMMANDS");
}

function firstDescent(root: RootScan): Descent {
  if (root.scope === "project") return { roots: [root.scan.project?.real ?? root.real], free: false };
  return { roots: [root.real], free: root.scope === "user" };
}

async function resolveEntry(root: RootScan, path: string): Promise<Resolution> {
  if (root.scope === "plugin") return (await lstat(path)).isSymbolicLink() ? refused("link in plugin path") : { kind: "resolved", path, linked: false };
  return root.scan.resolver.resolve(path, root.scope === "project" ? root.scan.project?.real ?? root.real : root.real);
}

/** Outside free mode, every resolved path stays inside the descent's roots, or anywhere in home for user scope. */
function admitted(root: RootScan, descent: Descent, target: string): boolean {
  if (descent.free) return true;
  const home = root.scope === "user" ? root.scan.home.real : undefined;
  return [...descent.roots, ...home === undefined ? [] : [home]].some((allowed) => containsPath(allowed, target));
}

function refuse(root: RootScan, label: string, reason: string): undefined {
  rootProblem(root, label, `refused (${reason})`);
  return undefined;
}

async function entry(root: RootScan, descent: Descent, parent: string, name: string, label: string, ancestors: ReadonlySet<string>): Promise<Entry | undefined> {
  try {
    const resolution = await resolveEntry(root, join(parent, name));
    if (resolution.kind === "missing") return undefined;
    if (resolution.kind === "refused") return refuse(root, label, resolution.reason);
    if (!admitted(root, descent, resolution.path)) return refuse(root, label, "outside its root");
    const details = await stat(resolution.path);
    if (details.isDirectory() && ancestors.has(pathKey(resolution.path))) return refuse(root, label, "link loop");
    const confined = root.scope === "user" && descent.free && resolution.linked && details.isDirectory();
    return { real: resolution.path, details, descent: confined ? { roots: [resolution.path], free: false } : descent };
  } catch (error) {
    if (!missing(error)) rootProblem(root, label, "cannot read");
    return undefined;
  }
}

async function commands(root: RootScan, prefix: string, found: Map<string, SlashCommand>): Promise<void> {
  let examined = 0;
  const walk = async (folder: string, segments: readonly string[], descent: Descent, ancestors: ReadonlySet<string>): Promise<void> => {
    if (segments.length > MAX_SCAN_DEPTH) { limitDiagnostic(root, "MAX_SCAN_DEPTH"); return; }
    if (examined >= MAX_VISITED_ENTRIES) { limitDiagnostic(root, "MAX_VISITED_ENTRIES"); return; }
    for (const name of await directory(folder, root, segments.join("/"))) {
      if (++examined > MAX_VISITED_ENTRIES) { limitDiagnostic(root, "MAX_VISITED_ENTRIES"); break; }
      const label = [...segments, name].join("/");
      const child = await entry(root, descent, folder, name, label, ancestors);
      if (child === undefined) continue;
      if (child.details.isDirectory()) await walk(child.real, [...segments, name], child.descent, new Set([...ancestors, pathKey(child.real)]));
      else if (name.endsWith(".md")) addCommand(found, `/${prefix}${[...segments, name.slice(0, -3)].join(":")}`, await metadata(child.real, root, label, child.details), root, label);
    }
  };
  await walk(root.real, [], firstDescent(root), new Set([pathKey(root.real)]));
}

async function skill(real: string, known: Stats | undefined, fallback: string, prefix: string, found: Map<string, SlashCommand>, root: RootScan, label: string): Promise<void> {
  const info = await metadata(real, root, label, known);
  const name = info?.name ?? fallback;
  addCommand(found, `/${name.startsWith(prefix) ? name : prefix + name}`, info, root, label);
}

async function skills(root: RootScan, prefix: string, found: Map<string, SlashCommand>): Promise<void> {
  const folders = await directory(root.real, root, "");
  if (folders.length > MAX_VISITED_ENTRIES) limitDiagnostic(root, "MAX_VISITED_ENTRIES");
  const ancestors = new Set([pathKey(root.real)]);
  for (const name of folders.slice(0, MAX_VISITED_ENTRIES)) {
    const folder = await entry(root, firstDescent(root), root.real, name, name, ancestors);
    if (folder === undefined || !folder.details.isDirectory()) continue;
    const label = `${name}/SKILL.md`;
    const file = await entry(root, folder.descent, folder.real, "SKILL.md", label, new Set([...ancestors, pathKey(folder.real)]));
    if (file !== undefined) await skill(file.real, file.details, name, prefix, found, root, label);
  }
}

function pluginApplies(installation: Record<string, unknown>, options: DiscoveryOptions): boolean {
  if (installation.scope === "user") return !options.projectOnly;
  if (installation.scope !== "project" && installation.scope !== "local") return !options.projectOnly;
  if (!options.projectOnly || options.cwd === undefined || typeof installation.projectPath !== "string") return false;
  return containsPath(installation.projectPath, options.cwd);
}

async function installedPlugins(registry: RootScan): Promise<Record<string, unknown> | undefined> {
  try {
    const text = await readRegistry(registry.real);
    if (text === undefined) { registry.failed = true; limitDiagnostic(registry, "MAX_PLUGIN_REGISTRY_BYTES"); return undefined; }
    const installed = object(object(JSON.parse(text))?.plugins);
    if (installed === undefined) throw new Error("invalid plugin registry");
    return installed;
  } catch (error) {
    if (!missing(error)) { registry.failed = true; rootProblem(registry, "", "cannot read"); }
    return undefined;
  }
}

async function plugin(found: Map<string, SlashCommand>, scan: Scan, identifier: string, installPath: string, home: Readonly<{ logical: string; real: string }>): Promise<void> {
  const pluginName = identifier.split("@")[0] ?? identifier;
  const prefix = `${pluginName}:`;
  const source = `plugins/${pluginName}`;
  let install: Resolution;
  try { install = await unlinkedPath(installPath, home); }
  catch (error) { if (!missing(error)) report(scan, "plugin", source, "", "cannot read"); return; }
  if (install.kind === "refused") report(scan, "plugin", source, "", `refused (${install.reason})`);
  if (install.kind !== "resolved") return;
  const real = install.path;
  await scanRoot(found, scan, "plugin", `${source}/commands`, join(real, "commands"), (root, rootFound) => commands(root, prefix, rootFound));
  await scanRoot(found, scan, "plugin", `${source}/skills`, join(real, "skills"), (root, rootFound) => skills(root, prefix, rootFound));
  await scanRoot(found, scan, "plugin", `${source}/SKILL.md`, join(real, "SKILL.md"), (root, rootFound) => skill(root.real, undefined, basename(real), prefix, rootFound, root, ""));
}

async function plugins(registry: RootScan, found: Map<string, SlashCommand>): Promise<void> {
  const { scan } = registry;
  const realHome = scan.home.real;
  const installed = realHome === undefined ? undefined : await installedPlugins(registry);
  if (installed === undefined || realHome === undefined) return;
  const home = { logical: scan.home.logical, real: realHome };
  if (Object.keys(installed).length > MAX_VISITED_ENTRIES) limitDiagnostic(registry, "MAX_VISITED_ENTRIES");
  for (const [identifier, versions] of Object.entries(installed).slice(0, MAX_VISITED_ENTRIES)) {
    if (!Array.isArray(versions)) continue;
    for (const version of versions) {
      const installation = object(version);
      if (installation === undefined || !pluginApplies(installation, scan.options) || typeof installation.installPath !== "string") continue;
      await plugin(found, scan, identifier, installation.installPath, home);
    }
  }
}

/** Opens a scan root: user roots are trusted wherever they resolve; project roots must stay inside the real cwd; plugin roots take no links below home. */
async function openRoot(scan: Scan, scope: ScopeKind, source: string, logical: string): Promise<RootScan | "missing" | "failed"> {
  const opened = (real: string): RootScan => ({ scan, scope, source, real, failed: false });
  try {
    if (scope === "user") return opened(await realpath(logical));
    let resolution: Resolution;
    if (scope === "project") {
      if (scan.project?.failed) { report(scan, scope, source, "", "cannot read"); return "failed"; }
      const project = scan.project?.real;
      if (project === undefined) return "missing";
      resolution = await scan.resolver.resolve(logical, project);
      if (resolution.kind === "resolved" && !containsPath(project, resolution.path)) resolution = refused("outside its root");
    } else {
      const home = scan.home.real;
      if (home === undefined) return "failed";
      resolution = await unlinkedPath(logical, { logical: scan.home.logical, real: home });
    }
    if (resolution.kind === "missing") return "missing";
    if (resolution.kind === "refused") { report(scan, scope, source, "", `refused (${resolution.reason})`); return "missing"; }
    return opened(resolution.path);
  } catch (error) {
    if (missing(error)) return "missing";
    report(scan, scope, source, "", "cannot read");
    return "failed";
  }
}

/** Reads one root; a failed root keeps its last good listing, keyed by agent, scope, source and real root path. */
async function scanRoot(entries: Map<string, SlashCommand>, scan: Scan, scope: ScopeKind, source: string, logical: string, collect: Collect): Promise<void> {
  const prefix = `${scan.options.agentKind}\u0000${scope}\u0000`;
  const opened = await openRoot(scan, scope, source, logical);
  const found = new Map<string, SlashCommand>();
  let key: string | undefined;
  let failed = opened === "failed";
  if (typeof opened === "object") {
    key = `${prefix}${source}\u0000${pathKey(opened.real)}`;
    await collect(opened, found);
    failed = opened.failed;
  } else if (failed) {
    key = [...scan.previousRoots].find(([candidate, record]) => candidate.startsWith(prefix) && record.source === source)?.[0];
  }
  if (key !== undefined) scan.touched.add(key);
  const previous = key === undefined ? undefined : scan.previousRoots.get(key);
  const result = failed && previous !== undefined ? previous.entries : [...found.values()];
  if (!failed && key !== undefined) scan.previousRoots.set(key, { source, entries: result });
  const merge: RootScan = typeof opened === "object" ? opened : { scan, scope, source, real: logical, failed };
  for (const command of result) addCommand(entries, command.name, { ...command, invocable: true }, merge, "");
}

/** A project folder that is the user root itself (a pane started in home) is already listed by the user scan; a read error skips the project roots too. */
async function aliased(scan: Scan, source: string, projectFolder: string, userFolder: string): Promise<boolean> {
  const project = scan.project?.real;
  if (project === undefined) return false;
  try {
    const resolution = await scan.resolver.resolve(join(project, projectFolder), project);
    if (resolution.kind !== "resolved") return false;
    return pathKey(resolution.path) === pathKey(await realpath(userFolder));
  } catch (error) {
    if (missing(error)) return false;
    report(scan, "project", source, "", "cannot read");
    return true;
  }
}

async function startScan(options: DiscoveryOptions): Promise<Scan> {
  const logicalHome = options.homeDirectory ?? homedir();
  let realHome: string | undefined;
  try { realHome = await realpath(logicalHome); }
  catch { options.onDiagnostic("Slash commands: cannot read home"); }
  let project: Scan["project"];
  if (options.projectOnly && options.cwd !== undefined) {
    try { project = { real: await realpath(options.cwd), failed: false }; }
    catch (error) { project = { failed: !missing(error) }; }
  }
  return { options, resolver: new LinkResolver(), home: { logical: logicalHome, real: realHome }, project, previousRoots: options.previousRoots ?? new Map<string, RootRecord>(), limits: new Set(), touched: new Set() };
}

async function codexProjectFolders(cwd: string, scan: Scan): Promise<string[]> {
  const folders = [cwd];
  for (let folder = cwd; ; folder = dirname(folder)) {
    try {
      await lstat(join(folder, ".git"));
      return folders;
    } catch (error) {
      if (!missing(error)) {
        scan.options.onDiagnostic(`Slash commands: cannot check Codex project root (${error instanceof Error ? error.name : typeof error})`);
        return [cwd];
      }
    }
    const parent = dirname(folder);
    if (parent === folder) return [cwd];
    folders.push(parent);
  }
}

async function codexCommands(entries: Map<string, SlashCommand>, scan: Scan): Promise<void> {
  const { options } = scan;
  if (!options.projectOnly) {
    const roots = [[".agents/skills", join(scan.home.logical, ".agents", "skills")],
      ["codex/skills", join(options.codexHome, "skills")], ["codex/skills/.system", join(options.codexHome, "skills", ".system")]] as const;
    for (const [source, path] of roots) await scanRoot(entries, scan, "user", source, path, (root, found) => skills(root, "", found));
  } else if (scan.project?.real !== undefined) {
    for (const [index, project] of (await codexProjectFolders(scan.project.real, scan)).reverse().entries()) {
      const projectScan = { ...scan, project: { real: project, failed: false } };
      for (const [folder, userRoot] of [[".agents", join(scan.home.logical, ".agents")], [".codex", options.codexHome]] as const) {
        if (!(await aliased(projectScan, folder, folder, userRoot))) {
          await scanRoot(entries, projectScan, "project", `${index}/${folder}/skills`, join(project, folder, "skills"), (root, found) => skills(root, "", found));
        }
      }
    }
  }
  for (const name of CODEX_COMMANDS) entries.delete(name);
}

export async function discoverSlashCommands(options: DiscoveryOptions): Promise<SlashCommand[]> {
  const entries = new Map<string, SlashCommand>();
  const scan = await startScan(options);
  const cwd = options.cwd;
  if (options.agentKind === "claude") {
    if (!options.projectOnly) {
      await scanRoot(entries, scan, "user", "commands", join(options.claudeHome, "commands"), (root, found) => commands(root, "", found));
      await scanRoot(entries, scan, "user", "skills", join(options.claudeHome, "skills"), (root, found) => skills(root, "", found));
    } else if (cwd !== undefined && !(await aliased(scan, ".claude", ".claude", options.claudeHome))) {
      const project = scan.project?.real ?? cwd;
      await scanRoot(entries, scan, "project", ".claude/commands", join(project, ".claude", "commands"), (root, found) => commands(root, "", found));
      await scanRoot(entries, scan, "project", ".claude/skills", join(project, ".claude", "skills"), (root, found) => skills(root, "", found));
    }
    await scanRoot(entries, scan, "plugin", "plugins/installed_plugins.json", join(options.claudeHome, "plugins", "installed_plugins.json"), plugins);
  } else if (options.agentKind === "codex") {
    await codexCommands(entries, scan);
  } else if (options.agentKind === "gemini") {
    const home = scan.home.logical;
    if (!options.projectOnly) {
      for (const folder of [[".gemini", "antigravity-cli", "builtin", "skills"], [".agents", "skills"], [".gemini", "config", "skills"]]) {
        await scanRoot(entries, scan, "user", folder.join("/"), join(home, ...folder), (root, found) => skills(root, "", found));
      }
    } else if (cwd !== undefined && !(await aliased(scan, ".agents", ".agents", join(home, ".agents")))) {
      await scanRoot(entries, scan, "project", ".agents/skills", join(scan.project?.real ?? cwd, ".agents", "skills"), (root, found) => skills(root, "", found));
    }
  }
  const agentPrefix = `${options.agentKind}\u0000`;
  for (const key of scan.previousRoots.keys()) if (key.startsWith(agentPrefix) && !scan.touched.has(key)) scan.previousRoots.delete(key);
  return [...entries.values()].sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
}

/** The skills Muse lists as not off, as commands; undefined or a throw when the list cannot be read. */
export function museSkillCommands(stdout: string): SlashCommand[] | undefined {
  const listed = object(JSON.parse(stdout.replace(/^\uFEFF/u, "")))?.skills;
  if (!Array.isArray(listed)) return undefined;
  const found = new Map<string, SlashCommand>();
  const valid = new RegExp(SLASH_COMMAND_NAME_PATTERN, "u");
  for (const item of listed) {
    const fields = object(item);
    const name = `/${String(fields?.name)}`;
    if (typeof fields?.name !== "string" || fields.activation === "off" || !valid.test(name)) continue;
    const description = typeof fields.description === "string" ? fields.description.replace(/\s+/gu, " ").trim().slice(0, 240) : "";
    if (found.size < MAX_SLASH_COMMANDS) found.set(name, { name, description });
  }
  return [...found.values()].sort((left, right) => left.name < right.name ? -1 : 1);
}

export type ReadMuseSkills = () => Promise<SlashCommand[] | undefined>;

export function museSkillsReader(run: import("./launch-models.ts").RunCodexCatalog): ReadMuseSkills {
  return async () => {
    const listed = await run();
    if (listed.kind === "missing") return [];
    if (listed.kind === "failed") throw new Error(listed.reason);
    return museSkillCommands(listed.stdout);
  };
}

/** Logs each distinct problem once per owner (the machine, or one project cwd) until that owner is forgotten. */
class ProblemLog {
  readonly #sink: (message: string) => void;
  readonly #owners = new Map<string, Set<string>>();
  #size = 0;
  #overflowed = false;

  public constructor(sink: (message: string) => void) { this.#sink = sink; }
  public report(owner: string, message: string, diagnostic: SlashDiagnostic | undefined): void {
    const key = diagnostic === undefined ? message : JSON.stringify([diagnostic.agent, diagnostic.scope, diagnostic.source, diagnostic.path, diagnostic.problem]);
    const logged = this.#owners.get(owner) ?? new Set<string>();
    if (logged.has(key)) return;
    if (this.#size >= MAX_LOGGED_PROBLEMS) {
      if (!this.#overflowed) this.#sink("Slash commands: further problems are not logged");
      this.#overflowed = true;
      return;
    }
    logged.add(key);
    this.#owners.set(owner, logged);
    this.#size += 1;
    this.#sink(message);
  }
  public forget(owner: string): void {
    this.#size -= this.#owners.get(owner)?.size ?? 0;
    this.#owners.delete(owner);
    if (this.#size < MAX_LOGGED_PROBLEMS) this.#overflowed = false;
  }
}

type ProjectCommandKind = "claude" | "codex" | "gemini";

// Herdr reports a Gemini lane as `agy`; resolve aliases to the contract kind first.
function projectCommandKind(agent: string | undefined): ProjectCommandKind | undefined {
  const kind = supportedAgentKindFor(agent);
  return kind === "claude" || kind === "codex" || kind === "gemini" ? kind : undefined;
}

function projectKey(agentKind: ProjectCommandKind, cwd: string): string {
  return `${agentKind}\u0000${cwd}`;
}

const MACHINE_OWNER = "";
export class SlashCommandReader {
  readonly #options: Omit<DiscoveryOptions, "agentKind" | "cwd" | "projectOnly">;
  readonly #readMuseSkills: ReadMuseSkills | undefined;
  readonly #now: () => number;
  #muse: SlashCommand[] = [];
  #museReadAt: number | undefined;
  #museRead: Promise<void> | undefined;
  readonly #problems: ProblemLog;
  readonly #machineRoots = new Map<string, RootRecord>();
  readonly #projectRoots = new Map<string, Map<string, RootRecord>>();
  readonly #listeners = new Set<(event: RawFeedEvent) => void>();
  #lastListing: Extract<RawFeedEvent, { event: "agent.list" }> | undefined;
  readonly #projects = new Map<string, readonly SlashCommand[]>();
  #current: MachineSlashCommands | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #refreshing: Promise<void> | undefined;

  public constructor(options: Omit<DiscoveryOptions, "agentKind" | "cwd" | "projectOnly"> & Readonly<{ readMuseSkills?: ReadMuseSkills; now?: () => number }>) {
    this.#options = options;
    this.#readMuseSkills = options.readMuseSkills;
    this.#now = options.now ?? (() => performance.now());
    this.#problems = new ProblemLog((message) => { options.onDiagnostic(message); });
  }
  public subscribe(listener: (event: RawFeedEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  public current(): MachineSlashCommands | undefined { return this.#current; }

  public codexSkillNames(cwd: string | undefined): readonly string[] {
    return this.#codexCommands(cwd).map(({ name }) => name);
  }

  public async readCodexSkillNames(cwd: string | undefined): Promise<readonly string[]> {
    if (cwd === undefined || this.#projects.has(projectKey("codex", cwd))) return this.codexSkillNames(cwd);
    const project = await discoverSlashCommands({ ...this.#options, agentKind: "codex", cwd, projectOnly: true });
    const entries = new Map([...this.#current?.codex ?? [], ...project].map((command) => [command.name, command]));
    return [...entries.values()].slice(0, MAX_SLASH_COMMANDS).map(({ name }) => name);
  }

  public async codexSkillNamesForThread(threadId: string): Promise<readonly string[]> {
    const wanted = threadId.toLowerCase();
    const match = this.#lastListing?.agents.find((agent) =>
      projectCommandKind(agent.agent) === "codex"
      && agent.agent_session?.kind === "id"
      && agent.agent_session.value.trim().toLowerCase() === wanted);
    const cwd = match?.cwd ?? await readCodexSessionCwd(this.#options.codexHome, wanted, (message) => {
      this.#options.onDiagnostic(message);
    });
    return await this.readCodexSkillNames(cwd);
  }

  #codexCommands(cwd: string | undefined): readonly SlashCommand[] {
    const project = cwd === undefined ? undefined : this.#projects.get(projectKey("codex", cwd));
    const entries = new Map([...this.#current?.codex ?? [], ...project ?? []].map((command) => [command.name, command]));
    return [...entries.values()].slice(0, MAX_SLASH_COMMANDS);
  }
  public start(): void {
    this.#timer = setInterval(() => { void this.refresh(); }, REFRESH_MS);
    this.#timer.unref();
  }
  public stop(): void { clearInterval(this.#timer); }
  public refresh(): Promise<void> {
    this.#refreshing ??= this.#read().finally(() => { this.#refreshing = undefined; });
    return this.#refreshing;
  }
  #discover(owner: string, previousRoots: Map<string, RootRecord>, rest: Pick<DiscoveryOptions, "agentKind" | "cwd" | "projectOnly">): Promise<SlashCommand[]> {
    return discoverSlashCommands({ ...this.#options, ...rest, previousRoots, onDiagnostic: (message, diagnostic) => {
      // A read still running after apply() dropped its cwd must not refill the forgotten keys.
      if (owner === MACHINE_OWNER || this.#projects.has(owner)) this.#problems.report(owner, message, diagnostic);
    } });
  }
  async #read(): Promise<void> {
    const claude = await this.#discover(MACHINE_OWNER, this.#machineRoots, { agentKind: "claude" });
    const codex = await this.#discover(MACHINE_OWNER, this.#machineRoots, { agentKind: "codex" });
    const gemini = await this.#discover(MACHINE_OWNER, this.#machineRoots, { agentKind: "gemini" });
    void this.refreshMuseSkills();
    const muse = this.#muse;
    const revision = createHash("sha256").update(JSON.stringify({ claude, codex, gemini, muse })).digest("hex");
    this.#current = { revision, claude, codex, muse, gemini };
    for (const key of this.#projects.keys()) {
      const separator = key.indexOf("\u0000");
      const agentKind = projectCommandKind(key.slice(0, separator));
      if (agentKind !== undefined) await this.#readProject(key, agentKind, key.slice(separator + 1));
    }
  }
  async #readProject(key: string, agentKind: ProjectCommandKind, cwd: string): Promise<void> {
    let previousRoots = this.#projectRoots.get(key);
    if (previousRoots === undefined) { previousRoots = new Map(); this.#projectRoots.set(key, previousRoots); }
    const commands = await this.#discover(key, previousRoots, { agentKind, cwd, projectOnly: true });
    if (!this.#projects.has(key)) return;
    const previous = this.#projects.get(key);
    this.#projects.set(key, commands);
    if (JSON.stringify(previous) !== JSON.stringify(commands) && this.#lastListing !== undefined) {
      const event = this.apply(this.#lastListing);
      for (const listener of this.#listeners) listener(event);
    }
  }
  // Not awaited by a refresh: a slow or failing Muse never holds the connector's start.
  public refreshMuseSkills(): Promise<void> {
    const read = this.#readMuseSkills;
    const now = this.#now();
    if (read === undefined || (this.#museReadAt !== undefined && now - this.#museReadAt < MUSE_SKILLS_REFRESH_MS)) {
      return this.#museRead ?? Promise.resolve();
    }
    this.#museReadAt = now;
    // A failed read keeps the last list and is tried again at the next refresh.
    const failed = (cause: string) => {
      this.#museReadAt = undefined;
      this.#problems.report(MACHINE_OWNER, `Slash commands: no Muse skills read (${cause})`, undefined);
    };
    this.#museRead = read().then(
      (skills) => { if (skills === undefined) failed("unreadable list"); else this.#muse = skills; },
      (error: unknown) => { failed(error instanceof SyntaxError ? error.name : String(error)); },
    );
    return this.#museRead;
  }
  public apply(event: RawFeedEvent): RawFeedEvent {
    if (event.event !== "agent.list") return event;
    this.#lastListing = event;
    const active = new Map<string, Readonly<{ agentKind: ProjectCommandKind; cwd: string }>>();
    for (const agent of event.agents) {
      const agentKind = projectCommandKind(agent.agent);
      if (agentKind !== undefined && agent.cwd) active.set(projectKey(agentKind, agent.cwd), { agentKind, cwd: agent.cwd });
    }
    for (const key of this.#projects.keys()) {
      if (active.has(key)) continue;
      this.#projects.delete(key);
      this.#projectRoots.delete(key);
      this.#problems.forget(key);
    }
    for (const [key, target] of active) {
      if (!this.#projects.has(key)) {
        this.#projects.set(key, []);
        void this.#readProject(key, target.agentKind, target.cwd);
      }
    }
    return { ...event, agents: event.agents.map((agent) => {
      const agentKind = projectCommandKind(agent.agent);
      if (agentKind === "codex") return { ...agent, slash_commands: this.#codexCommands(agent.cwd ?? undefined) };
      const entries = agentKind !== undefined && agent.cwd ? this.#projects.get(projectKey(agentKind, agent.cwd)) : undefined;
      return entries === undefined || entries.length === 0 ? agent : { ...agent, slash_commands: entries };
    }) };
  }
}
