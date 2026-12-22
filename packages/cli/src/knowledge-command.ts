import { parseArgs } from "node:util";
import { countKnowledgeReads, KnowledgeReadCountError, type KnowledgeReadCount } from "@cairn/corpus-core/knowledge-read-count";
import { emitCommandRun } from "./command-telemetry.ts";

export const KNOWLEDGE_USAGE = "  cairn knowledge reads [--days <n>] [--json]";

const FLOOR = "The number of explanations is unknown, so this is a floor, not a rate.";
const EMPTY = "This does not show that none were needed.";

type KnowledgeContext = Readonly<{
  environment: NodeJS.ProcessEnv;
  print: (line: string) => void;
  warn: (line: string) => void;
}>;

function parse(args: readonly string[]): { days?: number; json: boolean } | undefined {
  try {
    const { values, positionals } = parseArgs({
      args: [...args], allowPositionals: true, options: { days: { type: "string" }, json: { type: "boolean" } },
    });
    if (positionals.length !== 1 || positionals[0] !== "reads") return undefined;
    const json = values.json === true;
    if (values.days === undefined) return { json };
    return /^[1-9][0-9]{0,4}$/u.test(values.days) ? { days: Number(values.days), json } : undefined;
  } catch (error) {
    // parseArgs reports an unknown flag or a missing value this way.
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

function report({ reads, byStatus, damagedLines }: KnowledgeReadCount, days: number | undefined): string[] {
  const period = days === undefined ? "" : ` in the last ${days === 1 ? "day" : `${days} days`}`;
  const counted = reads === 0
    ? [`No knowledge reads were recorded${period}. ${EMPTY}`]
    : [`Knowledge reads recorded${period}: ${reads}`, ...Object.entries(byStatus).sort().map(([status, count]) => `  ${status}: ${count}`)];
  return [...counted, ...damagedLines === 0 ? [] : [`Damaged lines not counted: ${damagedLines}`], FLOOR];
}

async function knowledgeResult(args: readonly string[], context: KnowledgeContext): Promise<number> {
  const request = parse(args);
  if (request === undefined) {
    context.warn(`usage:\n${KNOWLEDGE_USAGE}`);
    return 2;
  }
  try {
    const count = await countKnowledgeReads(context.environment, request.days);
    if (request.json) {
      const note = count.reads === 0 ? `${EMPTY} ${FLOOR}` : FLOOR;
      context.print(JSON.stringify({ days: request.days ?? null, ...count, explanations: "unknown", note }));
    } else {
      for (const line of report(count, request.days)) context.print(line);
    }
    return 0;
  } catch (error) {
    if (!(error instanceof KnowledgeReadCountError)) throw error;
    context.warn(`cairn: [${error.code}] ${error.message}`);
    return 1;
  }
}

export async function runKnowledgeCommand(args: readonly string[], context: KnowledgeContext): Promise<number> {
  const started = process.hrtime.bigint();
  const exitCode = await knowledgeResult(args, context);
  await emitCommandRun("knowledge-command.ts", started, exitCode, context.environment);
  return exitCode;
}
