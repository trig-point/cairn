#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parse } from "yaml";
import { truthy } from "@actions/expressions/result";
import { Lexer, Parser } from "@actions/expressions";
import { Binary, ContextAccess, type Expr, FunctionCall, Grouping, IndexAccess, Literal, Logical, Unary } from "@actions/expressions/ast";
import { installWorkflowDirectory } from "../ci/install-repository.mts";
import { isMainModule } from "./main-module.mts";

type Binding = string | boolean | number;
type Input = { required?: boolean; default?: Binding };
type Step = { id?: string; if?: string; env?: Record<string, Binding>; with?: Record<string, Binding>; run?: string };
type Job = Step & { uses?: string; steps?: Step[] };
type Workflow = { on: { workflow_call?: { inputs?: Record<string, Input> }; workflow_dispatch?: { inputs: Record<string, Input> } }; env?: Step["env"]; jobs: Record<string, Job> };
type Scope = { inputs: Map<string, string | undefined>; dispatch: boolean; jobGuard(name: string, asDependency?: boolean): string };
const contexts = ["vars", "inputs", "needs", "steps", "github", "env", "runner", "matrix", "secrets", "job"];
const functions = ["always", "success", "cancelled", "failure"].map(name => ({ name, minArgs: 0, maxArgs: 0 }));
const expression = (source: string) => new Parser(new Lexer(source).lex().tokens, contexts, functions).parse();
const matches = (source: string) => [...source.matchAll(/\$\{\{\s*([\s\S]*?)\s*\}\}/gu)].map(match => match[1]!);
const string = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const access = (context: string, key: string) => /^[A-Za-z_][A-Za-z0-9_-]*$/u.test(key) ? context + "." + key : context + "[" + string(key) + "]";

function combine(operator: "&&" | "||", parts: string[]): string {
  const and = operator === "&&", stop = String(!and), identity = String(and);
  if (parts.includes(stop)) return stop;
  const values = [...new Set(parts.filter(part => part !== identity))];
  return values.length > 1 ? "(" + values.join(" " + operator + " ") + ")" : values[0] ?? identity;
}

function path(expr: Expr): string[] {
  if (expr instanceof ContextAccess) return [expr.name.lexeme];
  if (expr instanceof IndexAccess && expr.index instanceof Literal) return [...path(expr.expr), expr.index.literal.coerceString()];
  return [];
}

function render(expr: Expr, scope: Scope): string | undefined {
  const [context, key] = path(expr);
  if (context === "inputs" && key) return scope.dispatch ? access("inputs", key) : scope.inputs.get(key);
  if (context === "vars" || context === "github" || context === "matrix") return path(expr).reduce(access);
  if (expr instanceof Literal) return expr.token.lexeme;
  if (expr instanceof Grouping) return render(expr.group, scope);
  if (expr instanceof Unary) {
    const operand = render(expr.expr, scope);
    return operand === undefined ? undefined : "!(" + operand + ")";
  }
  if (expr instanceof Binary || expr instanceof Logical) {
    const args = (expr instanceof Binary ? [expr.left, expr.right] : expr.args).map(arg => render(arg, scope));
    return args.includes(undefined) ? undefined : "(" + args.join(" " + expr.operator.lexeme + " ") + ")";
  }
  if (expr instanceof FunctionCall) {
    if (expr.functionName.lexeme === "always") return "true";
    const args = expr.args.map(arg => render(arg, scope));
    if (functions.some(fn => fn.name === expr.functionName.lexeme) || args.includes(undefined)) return undefined;
    return expr.functionName.lexeme + "(" + args.join(", ") + ")";
  }
  return undefined;
}

// A later job or step can still fail. Keep both outcomes possible until its result exists.
function possible(expr: Expr, scope: Scope, desired = true): string {
  if (expr instanceof Grouping) return possible(expr.group, scope, desired);
  if (expr instanceof Literal) return String(truthy(expr.literal) === desired);
  if (expr instanceof Unary) return possible(expr.expr, scope, !desired);
  if (expr instanceof Logical) return combine((expr.operator.lexeme === "&&") === desired ? "&&" : "||", expr.args.map(arg => possible(arg, scope, desired)));
  if (expr instanceof Binary && expr.right instanceof Literal) {
    const [context, name, field] = path(expr.left);
    const equal = (expr.operator.lexeme === "==") === desired;
    if (context === "needs" && name && field === "result" && equal !== (expr.right.literal.coerceString() === "skipped")) return scope.jobGuard(name, true);
    if (["==", "!="].includes(expr.operator.lexeme) && render(expr.left, scope) === expr.right.token.lexeme) return String(equal);
  }
  const known = render(expr, scope);
  return known === undefined ? "true" : desired ? known : "!(" + known + ")";
}

function callInputs(job: Job, scope: Scope): Map<string, string | undefined> {
  const supplied = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(job.with ?? {})) {
    const sources = typeof value === "string" ? matches(value) : [];
    supplied.set(key, sources.length ? render(expression(sources[0]!), scope) : typeof value === "string" ? string(value) : String(value));
  }
  return supplied;
}

export function inputRows(directory = resolve(process.cwd(), installWorkflowDirectory()), entry = "install-runs.yml"): string[] {
  const required = new Map<string, { missing: string; guards: Set<string> }>();
  function add(name: string, missing: string, guard: string): void {
    const check = required.get(name) ?? { missing, guards: new Set<string>() };
    if (check.missing !== missing) throw new Error("Conflicting workflow inputs: " + name);
    check.guards.add(guard);
    required.set(name, check);
  }
  function collect(expr: Expr, scope: Scope, guard: string): void {
    if (expr instanceof Grouping) return collect(expr.group, scope, guard);
    const [context, key] = path(expr);
    if (context === "vars" && key) {
      add(key, access("vars", key) + " == ''", guard);
      return;
    }
    if (expr instanceof Logical) {
      const last = expr.args.at(-1)!;
      if (expr.operator.lexeme === "&&") return collect(last, scope, combine("&&", [guard, ...expr.args.slice(0, -1).map(arg => possible(arg, scope))]));
      // A direct variable with a fallback is optional. A guarded binding still applies on its selected route.
      for (const [index, arg] of expr.args.slice(0, -1).entries()) if (arg instanceof Logical || arg instanceof Grouping) {
        const fallbackEmpty = expr.args.slice(index + 1).map(fallback => possible(fallback, scope, false));
        collect(arg, scope, combine("&&", [guard, ...fallbackEmpty]));
      }
      return collect(last, scope, combine("&&", [guard, ...expr.args.slice(0, -1).map(arg => possible(arg, scope, false))]));
    }
    if (expr instanceof FunctionCall) for (const arg of expr.args) collect(arg, scope, guard);
    if (expr instanceof IndexAccess && expr.expr instanceof ContextAccess && expr.expr.name.lexeme === "vars" && !key) throw new Error("A dynamic repository variable name cannot be checked before install");
  }
  function requiredInputs(workflow: Workflow, call: Map<string, string | undefined> | undefined, parent: string): void {
    const inputs = (call ? workflow.on.workflow_call : workflow.on.workflow_dispatch)?.inputs ?? {};
    for (const [name, input] of Object.entries(inputs)) {
      if (call && !call.has(name) && input.default !== undefined) call.set(name, typeof input.default === "string" ? string(input.default) : String(input.default));
      if (!input.required) continue;
      const provided = call ? call.get(name) : "inputs[" + string(name) + "]";
      if (call?.has(name) && provided === undefined) continue;
      add("INPUT_" + name.replaceAll("-", "_"), "format('{0}', " + (provided ?? "''") + ") == ''", call ? parent : "github.event_name == 'workflow_dispatch'");
    }
  }
  function visit(file: string, call: Map<string, string | undefined> | undefined, parent: string): void {
    const workflow = parse(readFileSync(join(directory, file), "utf8")) as Workflow;
    const guards = new Map<string, string>();
    const scope: Scope = {inputs: call ?? new Map<string, string | undefined>(), dispatch: !call, jobGuard(name, asDependency) {
      const known = asDependency && !call && name === "harness-preflight" ? parent : guards.get(name);
      if (known !== undefined) return known;
      const result = selected(workflow.jobs[name]!.if, parent);
      guards.set(name, result);
      return result;
    }};
    function selected(condition: string | undefined, inherited: string): string {
      return !condition ? inherited : combine("&&", [inherited, possible(expression(matches(condition)[0] ?? condition), scope)]);
    }
    function check(value: unknown, guard: string): void {
      if (typeof value === "string") for (const source of matches(value)) collect(expression(source), scope, guard);
      if (value && typeof value === "object") for (const entry of Object.values(value)) check(entry, guard);
    }
    requiredInputs(workflow, call, parent);
    for (const [name, job] of Object.entries(workflow.jobs)) {
      const guard = scope.jobGuard(name);
      if (guard === "false") continue;
      if (job.uses?.startsWith("./.github/workflows/")) {
        const supplied = callInputs(job, scope);
        check(job.with, guard);
        visit(basename(job.uses), supplied, guard);
        continue;
      }
      const { steps, env, ...settings } = job;
      check(settings, guard);
      check({...workflow.env, ...env}, guard);
      for (const step of steps ?? []) if (step.id !== "workflow-inputs") {
        const { if: condition, ...bindings } = step;
        check(bindings, selected(condition, guard));
      }
    }
  }
  visit(entry, undefined, "true");
  return [...required].sort(([left], [right]) => left.localeCompare(right)).map(([name, check]) => {
    const conditions = [...check.guards];
    const missing = combine("&&", [combine("||", conditions), check.missing]);
    return `          CAIRN_PREFLIGHT_MISSING_${name}: ${"${{"} ${missing} }}`;
  });
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const directory = resolve(process.cwd(), installWorkflowDirectory()), entry = process.argv[2] ?? "install-runs.yml";
  const file = join(directory, entry), yaml = readFileSync(file, "utf8");
  const region = /( {10}# Begin generated input checks\n)[\s\S]*?( {10}# End generated input checks)/u;
  if (!region.test(yaml)) throw new Error(`Missing generated input checks in ${entry}`);
  writeFileSync(file, yaml.replace(region, (_match, start: string, end: string) => start + inputRows(directory, entry).join("\n") + "\n" + end));
}
