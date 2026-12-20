import assert from "node:assert/strict";
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";

const statusCalls = new Set(["always", "cancelled", "failure", "success"]);
type DependencyJob = { needs?: string | readonly string[]; if?: string };
type RunState = { cancelled?: boolean; needs?: readonly string[]; jobs?: Record<string, DependencyJob>; implicitSuccess?: boolean; results?: Record<string, string> };
/** GitHub's default success check includes transitive job dependencies. */
export function evaluateExpression(source: string | readonly string[] | undefined, context: Record<string, unknown>, run: RunState = {}): unknown {
  assert.equal(typeof source, "string");
  const body = (source as string).replace(/^\s*\$\{\{\s*/u, "").replace(/\s*\}\}$/u, "");
  const needs = (context.needs ?? {}) as Record<string, { result?: string }>;
  const dependencies = new Set(run.needs ?? Object.keys(needs));
  if (run.jobs) for (const name of dependencies)
    [run.jobs[name]!.needs ?? []].flat().forEach(ancestor => dependencies.add(ancestor));
  const results = [...dependencies].map(name => run.results?.[name] ?? needs[name]?.result);
  const cancelled = run.cancelled === true;
  const status = { always: true, cancelled, failure: results.includes("failure"), success: !cancelled && results.every(result => result === "success") };
  const functions = new Map(Object.entries(status).map(([name, value]) => [name, { name, minArgs: 0, maxArgs: 0, call: () => new data.BooleanData(value) }]));
  const tokens = new Lexer(body).lex().tokens;
  const hasStatusCall = tokens.some((token, index) => statusCalls.has(token.lexeme.toLowerCase()) && tokens[index + 1]?.lexeme === "(");
  const condition = run.implicitSuccess && !hasStatusCall ? new Lexer(`success() && (${body})`).lex().tokens : tokens;
  const ast = new Parser(condition, ["inputs", "vars", "github", "matrix", "needs", "steps", "env", "jobs"], [...functions.values()]).parse();
  const result = new Evaluator(ast, JSON.parse(JSON.stringify(context), data.reviver) as data.Dictionary, functions).evaluate();
  return JSON.parse(JSON.stringify(result, data.replacer)) as unknown;
}

export const evaluateCondition = (source: string | undefined, context: Record<string, unknown>, run: RunState = {}) =>
  evaluateExpression(source, context, { needs: [], ...run, implicitSuccess: true });

export function evaluateJob(job: DependencyJob | undefined, context: Record<string, unknown>, run: RunState = {}): unknown {
  assert.ok(job);
  return evaluateCondition(job.if ?? "${{ true }}", context, { ...run, needs: [job.needs ?? []].flat() });
}
