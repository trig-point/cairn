import { createHash } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, copyFileSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, extname, join } from "node:path";
import { cliVersionAtLeast } from "@cairn/contract/fleet";
import { resolveServiceAgentCli } from "@cairn/host-service/agent-cli-lookup";
import { readRegularFile } from "./seat-repo-tools.ts";
import { externalToolPath, trustedSeatPath } from "./seat-tools.ts";

const museReviewFloor = "1.5.4";
export const museFloorNotice = `Muse ${museReviewFloor} or later is needed; run \`muse\` once to update it`;
const museVersionFileCap = 64;
const museVersionShape = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u;

// Muse updates itself and deletes older builds, so the build in use is read from the file its own wrapper reads.
export function resolveQualifiedMuse(repo: string, directories: string[], excluded: readonly string[] = []): string | undefined {
  const windows = process.platform === "win32";
  const wrapper = resolveReviewExecutable(repo, directories, windows ? "muse.cmd" : "muse", undefined, excluded);
  if (wrapper === undefined) return undefined;
  try {
    const { body, size } = readRegularFile(join(dirname(wrapper), ".muse-version"), museVersionFileCap);
    if (size > museVersionFileCap || Buffer.byteLength(body) !== size) return undefined;
    const version = body.replace(/\r?\n$/u, "");
    if (!museVersionShape.test(version) || !cliVersionAtLeast(version, museReviewFloor)) return undefined;
    const name = `muse-bin-${version}${windows ? ".exe" : ""}`;
    const binary = resolveReviewExecutable(repo, [dirname(wrapper)], name, undefined, excluded);
    return binary === join(dirname(wrapper), name) ? binary : undefined;
  } catch { return undefined; }
}

export function stageQualifiedMuse(command: string, scratch: string, expected: string | null | undefined) {
  if (expected === null) throw new Error("Muse launcher was not fingerprinted");
  const path = join(scratch, basename(command));
  const wanted = expected ?? reviewLauncherFingerprint(command);
  copyFileSync(command, path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  chmodSync(path, 0o700);
  const digest = reviewLauncherFingerprint(path);
  if (digest !== wanted) throw new Error("Muse launcher changed during preparation");
  return { path, digest };
}

export function resolveReviewExecutable(repo: string, directories: string[], name: string, override?: string, excluded: readonly string[] = []): string | undefined {
  if (name === "codex" || name === "claude") {
    return resolveReviewAgentCli(repo, directories, name, name === "codex" ? override : undefined, excluded)?.executable;
  }
  for (const directory of directories) {
    try {
      const path = qualifyReviewExecutable(repo, join(directory, process.platform === "win32" && (name === "git" || name === "agy") ? `${name}.exe` : name), excluded);
      if (path === undefined || !statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch { continue; }
  }
  return undefined;
}

export function resolveWindowsReviewGit(repo: string): string | undefined {
  const { ProgramFiles, LOCALAPPDATA } = process.env;
  const installed = [ProgramFiles && join(ProgramFiles, "Git", "cmd"),
    LOCALAPPDATA && join(LOCALAPPDATA, "Programs", "Git", "cmd")];
  return resolveReviewExecutable(repo, trustedSeatPath(repo, installed.filter(Boolean).join(delimiter)), "git");
}

function qualifyReviewExecutable(repo: string, candidate: string, excluded: readonly string[]): string | undefined {
  try {
    const path = externalToolPath(repo, candidate, "CLI executable");
    for (const root of excluded) externalToolPath(root, candidate, "CLI executable");
    return path;
  } catch { return undefined; }
}

function windowsAgentExecutable(repo: string, candidate: string, name: "codex" | "claude", excluded: readonly string[]): string | undefined {
  const executable = qualifyReviewExecutable(repo, candidate, excluded);
  if (executable === undefined) return undefined;
  try {
    const info = statSync(executable);
    if (!info.isFile()) return undefined;
    const extension = extname(executable).toLowerCase();
    if (extension === ".exe" || name === "codex" && basename(executable).toLowerCase() === "codex.js") return executable;
    if (extension !== ".cmd" || info.size > 8192) return undefined;
    const entry = name === "codex" ? ["node_modules", "@openai", "codex", "bin", "codex.js"]
      : ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"];
    const relative = entry.join("\\");
    const commands = readFileSync(executable, "utf8").toLowerCase().split(/\r?\n/u);
    const matches = commands.some(line => ["%dp0%\\", "%~dp0"].some(prefix =>
      line.trimEnd().replace(/\s+/gu, " ").endsWith(`"${prefix}${relative}" %*`)));
    if (!matches) return undefined;
    const target = qualifyReviewExecutable(repo, join(dirname(executable), ...entry), excluded);
    return target && statSync(target).isFile() ? target : undefined;
  } catch { return undefined; }
}

export function resolveReviewAgentCli(repo: string, directories: readonly string[], name: "codex" | "claude",
  override?: string, excluded: readonly string[] = []) {
  if (process.platform === "win32") {
    const candidates = override === undefined ? directories.flatMap(directory => [join(directory, `${name}.exe`), join(directory, `${name}.cmd`)]) : [override];
    for (const candidate of candidates) {
      const executable = windowsAgentExecutable(repo, candidate, name, excluded);
      if (executable !== undefined) return { executable, environment: { PATH: reviewAgentPath(repo, directories, excluded) } };
    }
    return undefined;
  }
  const result = resolveServiceAgentCli(name, { PATH: reviewAgentPath(repo, directories, excluded) }, {
    searchPath: directories, ...(override === undefined ? {} : { executable: override }),
    qualifyExecutable: candidate => qualifyReviewExecutable(repo, candidate, excluded),
  });
  if (!result.found || result.environment.PATH === undefined) return undefined;
  return { ...result, environment: { PATH: result.environment.PATH } };
}

export function reviewAgentPath(repo: string, directories: readonly string[], excluded: readonly string[] = []): string {
  const runtime = qualifyReviewExecutable(repo, process.execPath, excluded);
  const nodePath = runtime === undefined ? [] : trustedSeatPath(repo, dirname(runtime), excluded);
  return [...new Set([...directories, ...nodePath])].join(delimiter);
}

function launcherFiles(path: string): string[] {
  if (realpathSync.native(path) !== path) throw new Error("Expected a canonical review launcher");
  if (basename(path) !== "codex.js" || basename(dirname(path)) !== "bin" ||
    !["darwin", "linux", "win32"].includes(process.platform) || !["arm64", "x64"].includes(process.arch)) return [path];
  const requireFromLauncher = createRequire(path);
  const nativePackage = ["@openai", `codex-${process.platform}-${process.arch}`, "package.json"].join("/");
  const architecture = process.arch === "arm64" ? "aarch64" : "x86_64";
  const windows = process.platform === "win32";
  const target = `${architecture}-${windows ? "pc-windows-msvc" : process.platform === "darwin" ? "apple-darwin" : "unknown-linux-musl"}`;
  let root: string;
  try { root = dirname(requireFromLauncher.resolve(nativePackage)); }
  catch { root = dirname(dirname(path)); }
  const native = realpathSync.native(join(root, "vendor", target, "bin", windows ? "codex.exe" : "codex"));
  return windows ? [path, native, realpathSync.native(process.execPath)] : [path, native];
}

function fileStamp(info: BigIntStats): string {
  if (!info.isFile()) throw new Error("Expected a review launcher file");
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

function launcherStamps(files: string[]): string {
  return JSON.stringify(files.map(file => [file, fileStamp(statSync(file, { bigint: true }))]));
}

const fingerprints = new Map<string, { stamps: string; digest: string }>();
const fingerprintLimit = 32;

export function reviewLauncherFingerprint(path: string, excluded: readonly string[] = []): string {
  const files = launcherFiles(path);
  for (const root of excluded) for (const file of files) externalToolPath(root, file, "CLI executable");
  const stamps = launcherStamps(files);
  const cached = fingerprints.get(path);
  if (cached?.stamps === stamps) return cached.digest;
  const buffer = Buffer.alloc(256 * 1024);
  const digests = files.map(file => {
    accessSync(file, constants.X_OK);
    const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fileStamp(fstatSync(descriptor, { bigint: true }));
      const digest = createHash("sha256");
      for (let length = readSync(descriptor, buffer); length > 0; length = readSync(descriptor, buffer)) digest.update(buffer.subarray(0, length));
      if (before !== fileStamp(statSync(file, { bigint: true }))) throw new Error("Review launcher changed");
      return digest.digest("hex");
    } finally { closeSync(descriptor); }
  });
  if (stamps !== launcherStamps(launcherFiles(path))) throw new Error("Review launcher changed");
  const digest = createHash("sha256").update(JSON.stringify(digests)).digest("hex");
  if (fingerprints.size >= fingerprintLimit) {
    const oldest = fingerprints.keys().next();
    if (!oldest.done) fingerprints.delete(oldest.value);
  }
  fingerprints.set(path, { stamps, digest });
  return digest;
}

export function verifyReviewLauncher(path: string, digest: string): boolean {
  try {
    const cached = fingerprints.get(path);
    return cached?.digest === digest && cached.stamps === launcherStamps(launcherFiles(path));
  } catch { return false; }
}
