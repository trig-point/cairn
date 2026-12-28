import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { readKeel, refusedSectionNames, sectionNameRefusal } from "@cairn/contract/keel";
import { checkKeelLog, KEEL_LOG_FILE, keelLogRefusal, type KeelLogInput, type KeelLogResult } from "@cairn/contract/keel-log";
import { emitCommandRun } from "./command-telemetry.ts";

const EXIT_VALID = 0;
const EXIT_UNREADABLE = 1;
const EXIT_USAGE = 2;
const EXIT_NO_BLOCK = 3;
const EXIT_REJECTED = 4;

const run = promisify(execFile);

export const KEEL_USAGE = "  cairn keel check <tasks.md | -> [--base <ref>] (exit 0 valid, 1 unreadable, 2 usage, 3 no keel block, 4 rejected)";

type KeelCommandContext = Readonly<{
  environment: NodeJS.ProcessEnv;
  stdin: AsyncIterable<string | Buffer>;
  print: (line: string) => void;
  warn: (line: string) => void;
  git?: Git;
}>;

type Git = (args: string[], cwd: string) => Promise<string>;

export async function runKeelCommand(args: readonly string[], context: KeelCommandContext): Promise<number> {
  const started = process.hrtime.bigint();
  const exitCode = await keelCheck(args, context);
  await emitCommandRun("keel-command.ts", started, exitCode, context.environment);
  return exitCode;
}

async function keelCheck(args: readonly string[], context: KeelCommandContext): Promise<number> {
  const base = args.length === 4 && args[2] === "--base" && args[1] !== "-" ? args[3] : undefined;
  const source = args[0] === "check" && (args.length === 2 || base !== undefined) ? args[1] : undefined;
  if (source === undefined) {
    context.warn(`usage:\n${KEEL_USAGE}`);
    return EXIT_USAGE;
  }
  let document: string;
  try {
    document = source === "-" ? await readAll(context.stdin) : await readFile(source, "utf8");
  } catch {
    context.warn(`cairn: cannot read ${source}`);
    return EXIT_UNREADABLE;
  }
  const result = readKeel(document, null);
  if (warnRefusedNames(document, context)) return EXIT_REJECTED;
  // Without a base, a removed block answers as before; with one, its removed tasks need log lines.
  if (source !== "-" && (result.status === "read" || (result.status === "unavailable" && base !== undefined))) {
    const refused = await logCheck(source, document, base, context);
    if (refused !== EXIT_VALID) return refused;
  }
  if (result.status === "read") {
    const unknown = result.plan.tasks.filter(task => task.state === "unknown").length;
    context.print(`Valid: ${result.tasks.length} tasks, ${result.plan.ready.length} ready${unknown === 0 ? "" : `, ${unknown} ticket state unknown`}`);
    return EXIT_VALID;
  }
  if (result.status === "unavailable") {
    context.warn("cairn: no keel block; convert this file to a json keel block first");
    return EXIT_NO_BLOCK;
  }
  const where = [result.line === null ? "" : `line ${result.line}`, result.task === null ? "" : `task ${result.task}`].filter(Boolean).join(", ");
  context.warn(`cairn: ${result.reason}${where === "" ? "" : ` at ${where}`}: ${result.detail}`.replace(/[\n\r\u2028\u2029\u0085\v\f]+/gu, " "));
  return EXIT_REJECTED;
}

function warnRefusedNames(document: string, context: KeelCommandContext): boolean {
  const names = refusedSectionNames(document);
  for (const name of names) context.warn(`cairn: ${sectionNameRefusal(name)}`);
  return names.length > 0;
}

async function logCheck(source: string, document: string, base: string | undefined, context: KeelCommandContext): Promise<number> {
  let log: KeelLogResult;
  try {
    log = checkKeelLog(await keelLogInput(source, document, base, context.git ?? gitRunner(context.environment)));
  } catch (error) {
    context.warn(`cairn: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_UNREADABLE;
  }
  if (log.status === "passed") return EXIT_VALID;
  const [first, ...rest] = keelLogRefusal(log, new Date().toLocaleDateString("sv-SE"));
  context.warn(`cairn: ${first}`);
  for (const line of rest) context.warn(line);
  return EXIT_REJECTED;
}

function gitRunner(environment: NodeJS.ProcessEnv): Git {
  // An inherited GIT_DIR, as a Git hook sets, would read a repository other than the file's.
  const env = { ...process.env, ...environment };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  return async (args, cwd) => (await run("git", args, { cwd, env, maxBuffer: 32 * 1024 * 1024, windowsHide: true })).stdout;
}

async function keelLogInput(source: string, after: string, base: string | undefined, git: Git): Promise<KeelLogInput> {
  const directory = dirname(resolve(source));
  const newLog = await readFile(join(directory, KEEL_LOG_FILE), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw new Error(`cannot read ${KEEL_LOG_FILE}: ${error.message}`, { cause: error });
  });
  if (base === undefined) return { before: null, after, oldLog: null, newLog };
  const read = (args: string[], doing: string): Promise<string> =>
    git(args, directory).catch((error: NodeJS.ErrnoException & { stderr?: string }) => {
      const reason = error.code === "ENOENT" ? "git is not installed or not on PATH"
        : `cannot ${doing}: ${error.stderr?.trim().split("\n")[0] || "no common commit with HEAD"}`;
      throw new Error(reason, { cause: error });
    });
  const ancestor = (await read(["merge-base", "--end-of-options", base, "HEAD"], `compare with --base ${base}`)).trim();
  const name = basename(source);
  const present = (await read(["ls-tree", "--name-only", "-z", ancestor, "--", name, KEEL_LOG_FILE], "read the base")).split("\0");
  const show = async (file: string): Promise<string | null> => present.includes(file) ? read(["show", `${ancestor}:./${file}`], "read the base") : null;
  return { before: await show(name), after, oldLog: await show(KEEL_LOG_FILE), newLog };
}

async function readAll(stream: AsyncIterable<string | Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}
