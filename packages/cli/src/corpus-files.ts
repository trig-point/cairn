import { constants, type BigIntStats } from "node:fs";
import { access, lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BootstrapTemplate } from "@cairn/corpus-core";
import { HERDR_SIGNING_OSASCRIPT_PROGRAM } from "@cairn/contract/config";
import { readWindowsFileDescriptor } from "@cairn/host-service";
import { moveWindowsCorpus, windowsCorpusFileIsPrivate, type WindowsCorpusMoveRunner } from "./windows-corpus-files.ts";

const runFile = promisify(execFile);
const EXCLUSIVE_MOVE_PROGRAM = HERDR_SIGNING_OSASCRIPT_PROGRAM;
const EXCLUSIVE_MOVE_SCRIPT = [
  'ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);',
  'function run(argv) { var result = $.renamex_np(argv[0], argv[1], 4);',
  'if (result !== 0) throw Error("CORPUS_MOVE_REFUSED"); return "CORPUS_MOVE_COMPLETE"; }',
].join("\n");

export { absentPathIdentity } from "@cairn/connector";

export async function requireAbsent(path: string): Promise<void> {
  try { await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  throw new Error(`CORPUS_PATH_EXISTS: ${path}; choose an absent destination`);
}

export async function requirePrivateFile(path: string, unsafeCode: "CORPUS_KEY_UNSAFE" | "CORPUS_CONFIG_UNSAFE" | "CORPUS_PUBLISHER_CONFIG_UNSAFE" | "CORPUS_KNOWN_HOSTS_UNSAFE" | "CORPUS_PENDING_UNSAFE" = "CORPUS_KEY_UNSAFE", platform = process.platform, readDescriptor = readWindowsFileDescriptor): Promise<void> {
  const metadata = await lstat(path);
  const privateEnough = platform === "win32" ? windowsCorpusFileIsPrivate(await readDescriptor(path))
    : (metadata.mode & 0o077) === 0 && (process.getuid === undefined || metadata.uid === process.getuid());
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size === 0 || !privateEnough) throw new Error(`${unsafeCode}: ${path}`);
  await access(path, constants.R_OK);
}

export async function requireProgram(path: string): Promise<void> {
  if (!isAbsolute(path) || !(await lstat(await realpath(path))).isFile()) throw new Error("CORPUS_PROGRAM_INVALID");
  await access(path, constants.R_OK | constants.X_OK);
}

export async function writeTemplate(root: string, template: BootstrapTemplate): Promise<void> {
  for (const file of template.files) {
    const destination = join(root, file.path);
    await mkdir(dirname(destination), { recursive: true });
    const handle = await open(destination, "wx", 0o644);
    try { await handle.writeFile(file.text, "utf8"); await handle.sync(); }
    finally { await handle.close(); }
  }
}

export function corpusDirectoryIdentity(path: string): Promise<BigIntStats> { return lstat(path, { bigint: true }); }

export async function exclusiveCorpusMove(source: string, destination: string, platform = process.platform, runMove = runFile, options: Readonly<{ readIdentity?: typeof corpusDirectoryIdentity; windowsRunner?: WindowsCorpusMoveRunner }> = {}): Promise<void> {
  await requireAbsent(destination);
  const readIdentity = options.readIdentity ?? corpusDirectoryIdentity;
  const sourceMetadata = await readIdentity(source);
  const parent = await readIdentity(dirname(destination));
  if (!sourceMetadata.isDirectory() || sourceMetadata.isSymbolicLink() || !parent.isDirectory()
    || sourceMetadata.dev !== parent.dev) throw new Error("CORPUS_MOVE_CROSS_DEVICE_OR_UNSAFE");
  if (platform === "win32") await moveWindowsCorpus(source, destination, options.windowsRunner);
  else if (platform === "darwin") {
    // The kernel enforces RENAME_EXCL; it cannot replace a racing destination or copy across volumes.
    const result = await runMove(EXCLUSIVE_MOVE_PROGRAM, ["-l", "JavaScript", "-e", EXCLUSIVE_MOVE_SCRIPT, source, destination]);
    if (result.stdout.trim() !== "CORPUS_MOVE_COMPLETE") throw new Error("CORPUS_MOVE_UNCONFIRMED");
  } else throw new Error("CORPUS_MOVE_PLATFORM_UNQUALIFIED");
  const moved = await readIdentity(destination);
  if (moved.dev !== sourceMetadata.dev || moved.ino !== sourceMetadata.ino) throw new Error("CORPUS_MOVE_IDENTITY_CHANGED");
}

export async function authoringFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (directory === root && entry.name === ".git") continue;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error("CORPUS_CHECKOUT_SYMLINK");
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push(relative(root, path).split(sep).join("/"));
      else throw new Error("CORPUS_CHECKOUT_SPECIAL_FILE");
    }
  }
  await walk(root);
  return files.sort();
}
