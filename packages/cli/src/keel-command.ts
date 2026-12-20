import { readFile } from "node:fs/promises";
import { readKeel } from "@cairn/contract/keel";
import { emitCommandRun } from "./command-telemetry.ts";

const EXIT_VALID = 0;
const EXIT_UNREADABLE = 1;
const EXIT_USAGE = 2;
const EXIT_NO_BLOCK = 3;
const EXIT_REJECTED = 4;

export const KEEL_USAGE = "  cairn keel check <tasks.md | -> (exit 0 valid, 1 unreadable, 2 usage, 3 no keel block, 4 rejected)";

type KeelCommandContext = Readonly<{
  environment: NodeJS.ProcessEnv;
  stdin: AsyncIterable<string | Buffer>;
  print: (line: string) => void;
  warn: (line: string) => void;
}>;

export async function runKeelCommand(args: readonly string[], context: KeelCommandContext): Promise<number> {
  const started = process.hrtime.bigint();
  const exitCode = await keelCheck(args, context);
  await emitCommandRun("keel-command.ts", started, exitCode, context.environment);
  return exitCode;
}

async function keelCheck(args: readonly string[], context: KeelCommandContext): Promise<number> {
  const source = args[0] === "check" && args.length === 2 ? args[1]! : undefined;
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

async function readAll(stream: AsyncIterable<string | Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}
