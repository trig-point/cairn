import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { isRecord } from "./transcript/codex/app-server.ts";

export const CODEX_ORCHESTRATOR_SKILL = "skills/orchestrator";
const skillDocument = join(CODEX_ORCHESTRATOR_SKILL, "SKILL.md");

export function codexRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.every(isRecord)) throw new Error("Codex returned unreadable discovery data.");
  return value;
}

function absent(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function optionalPath(path: string): string | undefined {
  try { return realpathSync(path); } catch (error) { if (absent(error)) return undefined; throw error; }
}

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

function overlaps(left: string, right: string): boolean {
  return inside(left, right) || inside(right, left);
}

export function assertSystemSkillsOutsideProfile(home: string, owner: string): void {
  const systemRoot = optionalPath(join(home, "skills", ".system"));
  if (systemRoot !== undefined && overlaps(systemRoot, owner)) {
    throw new Error("An ordinary Codex skill root overlaps private profile storage.");
  }
}

export function nativeDiscoveryConfig(result: unknown) {
  if (!isRecord(result) || !isRecord(result.config)) throw new Error("Codex returned unreadable discovery config.");
  const config = result.config;
  const layers = codexRecords(result.layers).map(layer => {
    if (!isRecord(layer.name) || !isRecord(layer.config)) throw new Error("Codex returned an unreadable config layer.");
    return { name: layer.name, config: layer.config };
  });
  const settings = ["instructions", "developer_instructions", "model_instructions_file",
    "project_doc_max_bytes", "project_doc_fallback_filenames", "project_root_markers", "projects"];
  return { config, layers, instructionSettings: settings.map(key => config[key]) };
}

type NativeConfig = ReturnType<typeof nativeDiscoveryConfig>;

function skillRuleSetting(rule: Record<string, unknown>, destinations: string[], owner: string): boolean | undefined {
  if (typeof rule.enabled !== "boolean") throw new Error("Codex returned unreadable skill settings.");
  const selector = rule.path;
  if (selector === undefined && rule.name === "orchestrator") return rule.enabled;
  if (typeof selector !== "string" || rule.name !== undefined) return undefined;
  if (!isAbsolute(selector)) throw new Error("Codex skill selector could not be resolved.");
  if (destinations.some(path => path.toLowerCase() === selector.toLowerCase())) return rule.enabled;
  const canonical = optionalPath(selector);
  if (canonical === undefined || (inside(owner, canonical) && selector !== canonical)) {
    throw new Error("Codex skill selector could not be resolved unambiguously.");
  }
  return undefined;
}

export function assertOrdinarySkillEnabled(native: NativeConfig, home: string, owner: string, snapshot: string) {
  const destinations = [join(home, skillDocument), join(owner, "current", skillDocument), join(snapshot, skillDocument)];
  let enabled = true;
  for (const layer of native.layers.toReversed()) {
    if (layer.name.type !== "user" && layer.name.type !== "sessionFlags") continue;
    if (layer.config.skills === undefined) continue;
    if (!isRecord(layer.config.skills)) throw new Error("Codex returned unreadable skill settings.");
    for (const rule of codexRecords(layer.config.skills.config ?? [])) {
      enabled = skillRuleSetting(rule, destinations, owner) ?? enabled;
    }
  }
  if (!enabled) throw new Error("Codex launch settings disable the approved orchestrator skill.");
}

function systemConfigPaths(native: NativeConfig): string[] {
  return native.layers.flatMap(layer => {
    const file = layer.name.file;
    if (typeof file !== "string" || !isAbsolute(file)) return [];
    if (layer.name.type !== "system") return [file];
    return [file, join(dirname(file), "requirements.toml")];
  });
}

function filenames(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value) || !value.every(name => typeof name === "string" && name !== "." && name !== ".." && basename(name) === name)) {
    throw new Error("Codex returned unreadable instruction paths.");
  }
  return value as string[];
}

function recordProjectMarkers(native: NativeConfig, cwd: string, files: Set<string>): string {
  const configured = native.layers.find(layer => layer.name.type !== "project"
    && layer.config.project_root_markers !== undefined)?.config.project_root_markers;
  const markers = configured === undefined ? [".git"] : filenames(configured);
  if (markers.length === 0) return cwd;
  for (let folder = cwd; ; folder = dirname(folder)) {
    const paths = markers.map(marker => join(folder, marker));
    for (const path of paths) files.add(path);
    if (paths.some(path => optionalPath(path) !== undefined)) return folder;
    if (folder === dirname(folder)) return cwd;
  }
}

function discoveryEntry(path: string, info: BigIntStats, recursive: boolean, owner: string) {
  const target = info.isSymbolicLink() ? readlinkSync(path) : null;
  const canonical = target === null && !recursive ? optionalPath(path) : realpathSync(path);
  if (recursive && canonical !== undefined && overlaps(canonical, owner)) {
    throw new Error("An ordinary Codex skill root overlaps private profile storage.");
  }
  if (target !== null && canonical === undefined) throw new Error("A Codex discovery input could not be resolved.");
  const resolved = target === null ? info : statSync(path, { bigint: true });
  if (!resolved.isDirectory() && !resolved.isFile()) throw new Error("A Codex discovery input is unreadable.");
  const bytes = resolved.isFile() && (!recursive || ["SKILL.md", "plugin.json", "marketplace.json"].includes(basename(path)));
  if (bytes && (resolved.size > 2_097_152n || (resolved.mode & 0o444n) === 0n)) throw new Error("A Codex discovery input is unreadable.");
  const identities = resolved.isDirectory()
    ? [info.ino, info.dev, info.mode, resolved.ino, resolved.dev, resolved.mode]
    : [info.ino, info.dev, info.mode, resolved.ino, resolved.dev, resolved.mode, resolved.size, resolved.mtimeNs, resolved.ctimeNs];
  return { target, canonical, resolved, bytes, identities };
}

export function discoveryInputs(native: NativeConfig, home: string, owner: string, cwd: string, userHome?: string) {
  const files = new Set([join(home, "config.toml"), join(home, "hooks.json"),
    join(home, "AGENTS.md"), join(home, "AGENTS.override.md"), join(home, skillDocument),
    join(home, "workflows", "managed-lane-launch.md"), join(owner, "current"),
    join(owner, "pending.json"), join(owner, "ready.json"), ...systemConfigPaths(native)]);
  const legacySkills = join(home, "skills");
  const systemSkills = join(legacySkills, ".system");
  const roots = new Set([legacySkills, join(userHome || userInfo().homedir, ".agents", "skills"), join(home, "plugins", "cache")]);
  for (const layer of native.layers) {
    if (layer.name.type === "system" && typeof layer.name.file === "string") roots.add(join(dirname(layer.name.file), "skills"));
  }

  const instructionNames = ["AGENTS.md", "AGENTS.override.md", ...filenames(native.config.project_doc_fallback_filenames)];
  const projectRoot = recordProjectMarkers(native, cwd, files);
  for (let folder = cwd; ; folder = dirname(folder)) {
    for (const name of instructionNames) files.add(join(folder, name));
    files.add(join(folder, ".codex", "config.toml"));
    roots.add(join(folder, ".codex", "skills"));
    roots.add(join(folder, ".agents", "skills"));
    if (folder === projectRoot) break;
  }
  for (const layer of native.layers) {
    const folder = layer.name.dotCodexFolder;
    if (layer.name.type !== "project" || typeof folder !== "string") continue;
    files.add(join(folder, "config.toml"));
    roots.add(join(folder, "skills"));
  }
  const modelInstructions = native.config.model_instructions_file;
  if (typeof modelInstructions === "string") {
    if (!isAbsolute(modelInstructions)) throw new Error("Codex model instruction path could not be resolved.");
    files.add(modelInstructions);
  }
  const managedSkill = join(home, CODEX_ORCHESTRATOR_SKILL);

  return () => {
    assertSystemSkillsOutsideProfile(home, owner);
    const fingerprint = createHash("sha256");
    const visited = new Set<string>();
    let entries = 0;
    function record(path: string, recursive: boolean, ancestors: ReadonlySet<string>) {
      if (++entries > 50_000) throw new Error("Codex discovery inputs exceed the inspection limit.");
      let info;
      try { info = lstatSync(path, { bigint: true }); }
      catch (error) {
        if (!absent(error)) throw error;
        fingerprint.update(JSON.stringify([path, null]));
        return;
      }
      const { target, canonical, resolved, bytes, identities } = discoveryEntry(path, info, recursive, owner);
      fingerprint.update(JSON.stringify([path, target, canonical, identities.map(String)]));
      if (bytes) fingerprint.update(createHash("sha256").update(readFileSync(path)).digest());
      if (!recursive || !resolved.isDirectory() || canonical === undefined) return;
      if (ancestors.has(canonical)) throw new Error("A Codex skill root contains a symlink cycle.");
      if (visited.has(canonical)) return;
      visited.add(canonical);
      const next = new Set([...ancestors, canonical]);
      for (const entry of readdirSync(path).sort()) {
        const child = join(path, entry);
        if (child === systemSkills || child === managedSkill) continue;
        record(child, true, next);
      }
    }
    for (const path of [...files].sort()) record(path, false, new Set());
    for (const path of [...roots].sort()) record(path, true, new Set());
    return fingerprint.digest("hex");
  };
}

const instructionHeader = "# AGENTS.md instructions";
const instructionOpening = "\n\n<INSTRUCTIONS>\n";
const instructionEnd = "\n</INSTRUCTIONS>";
const projectSeparator = "\n\n--- project-doc ---\n\n";

export function nativeInstructions(value: unknown): string {
  const items = codexRecords(value).filter(message => message.role === "user")
    .flatMap(message => codexRecords(message.content))
    .map(item => item.text)
    .filter((text): text is string => typeof text === "string" && text.startsWith(instructionHeader));
  if (items.length === 0) return "";
  const [text] = items;
  const start = text?.indexOf(instructionOpening) ?? -1;
  if (items.length !== 1 || text === undefined || start < 0 || !text.endsWith(instructionEnd)) {
    throw new Error("Codex returned unreadable instructions.");
  }
  return text.slice(start + instructionOpening.length, -instructionEnd.length).trim();
}

export function projectInstructionSuffix(instructions: string, rules: string | undefined): string {
  if (rules === undefined) return instructions;
  const managed = rules.trim();
  if (instructions === managed) return "";
  if (!instructions.startsWith(managed + projectSeparator)) {
    throw new Error("Codex did not discover the approved rules.");
  }
  return instructions.slice(managed.length + projectSeparator.length);
}

export function nativeOrchestratorSkills(result: unknown, cwd: string, strict = true): string[] {
  const details = isRecord(result) ? codexRecords(result.data)[0] : undefined;
  if (details?.cwd !== cwd || (strict && (!Array.isArray(details.errors) || details.errors.length !== 0))) {
    throw new Error("Codex skill discovery failed.");
  }
  return codexRecords(details.skills).filter(skill => skill.name === "orchestrator").flatMap(skill => {
    if (typeof skill.enabled !== "boolean" || typeof skill.path !== "string" || !isAbsolute(skill.path)) {
      throw new Error("Codex returned an unreadable orchestrator skill.");
    }
    return skill.enabled ? [realpathSync(skill.path)] : [];
  });
}
