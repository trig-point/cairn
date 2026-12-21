#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { installWorkflowDirectory } from "./install-repository.mts";
import { evaluateExpression, evaluateJob } from "./install-workflow-expressions.mts";
import { isMainModule } from "../scripts/main-module.mts";

type Value = string | boolean | number;
type Outputs = Record<string, string>;
type JobResult = "success" | "failure" | "cancelled";
type Result = { result: string; outputs: Outputs };
export type WorkflowJob = {
  if?: string; needs?: string | readonly string[]; uses?: string;
  with?: Record<string, Value>; outputs?: Outputs;
};
type Trigger = {
  inputs?: Record<string, { type?: string; default?: Value }>;
  outputs?: Record<string, { value: string }>;
};
type Workflow = { on?: { workflow_call?: Trigger | null; workflow_dispatch?: Trigger; schedule?: unknown[] }; jobs: Record<string, WorkflowJob> };
type AssumedOutput = { expression: string; value: string };
type Route = {
  workflow?: string; revision?: string; run: number | null;
  trigger: "schedule" | "workflow_dispatch"; defaultJobResult: JobResult;
  inputs?: Record<string, Value>; vars?: Outputs; cancelled?: boolean;
  results?: Record<string, JobResult>; outputs?: Record<string, Record<string, AssumedOutput>>;
  expected: string[];
};

function inputDefaults(trigger?: Trigger | null): Record<string, Value> {
  return Object.fromEntries(Object.entries(trigger?.inputs ?? {}).map(([name, input]) => [
    name, input.default ?? (input.type === "boolean" ? false : input.type === "number" ? 0 : ""),
  ]));
}

function evaluateValue(value: Value, context: Record<string, unknown>): Value {
  if (typeof value !== "string" || !value.includes("${{")) return value;
  if (!/^\$\{\{(?:(?!\}\})[\s\S])*\}\}$/u.test(value)) throw new Error("Expected one complete expression");
  return (evaluateExpression(value, context) ?? "") as Value;
}

function routeJobs(route: Route, read: (file: string) => string): string[] {
  const inventory: string[] = [];
  const github = { event_name: route.trigger, run_attempt: "1" };
  const vars = route.vars ?? {};
  function visit(file: string, prefix: string, callers: string[], supplied?: Record<string, Value>): Result {
    if (callers.includes(file)) throw new Error(`Recursive workflow call: ${file}`);
    const workflow = parse(read(file)) as Workflow;
    if (!Object.keys(workflow?.jobs ?? {}).length) throw new Error(`${file}: expected jobs`);
    if (!supplied && !Object.hasOwn(workflow.on ?? {}, route.trigger)) throw new Error(`${file}: missing ${route.trigger} trigger`);
    const call = workflow.on?.workflow_call;
    const defaults = supplied ? inputDefaults(call) : github.event_name === "workflow_dispatch" ? inputDefaults(workflow.on?.workflow_dispatch) : {};
    const inputs = { ...defaults, ...(supplied ?? route.inputs) };
    const jobs = Object.create(null) as Record<string, Result>;
    const visiting = new Set<string>();
    function jobResult(name: string): Result {
      if (Object.hasOwn(jobs, name)) return jobs[name]!;
      const location = `${file} job ${name}`;
      if (!Object.hasOwn(workflow.jobs, name)) throw new Error(`${location}: missing dependency`);
      if (visiting.has(name)) throw new Error(`${location}: cyclic needs`);
      visiting.add(name);
      try {
        const job = workflow.jobs[name]!;
        const key = prefix + name;
        const needs = Object.fromEntries([job.needs ?? []].flat().map(dependency => [dependency, jobResult(dependency)]));
        const context = { github, vars, inputs, needs };
        const results = Object.fromEntries(Object.entries(jobs).map(([id, result]) => [id, result.result]));
        const outputs = Object.fromEntries(Object.entries(route.outputs?.[key] ?? {}).map(([name, assumption]) => {
          if (job.outputs?.[name] !== assumption.expression) throw new Error(`outputs.${name} expression changed`);
          return [name, assumption.value];
        }));
        let result: Result = { result: "skipped", outputs: {} };
        if (evaluateJob(job, context, { jobs: workflow.jobs, results, cancelled: route.cancelled === true })) {
          if (job.uses) {
            const callee = /^\.\/\.github\/workflows\/([\w.-]+\.ya?ml)$/u.exec(job.uses)?.[1];
            if (!callee) throw new Error("Expected a local reusable workflow");
            const passed = Object.fromEntries(Object.entries(job.with ?? {}).map(([input, value]) => [input, evaluateValue(value, context)]));
            result = visit(callee, key + "/", [...callers, file], passed);
          } else {
            inventory.push(key);
            result = { result: route.results?.[key] ?? route.defaultJobResult, outputs };
          }
        }
        jobs[name] = result;
        visiting.delete(name);
        return result;
      } catch (error) {
        throw new Error(`${location}: ${(error as Error).message}`, { cause: error });
      }
    }
    for (const name of Object.keys(workflow.jobs)) jobResult(name);
    const outputs = Object.fromEntries(Object.entries(call?.outputs ?? {}).map(([name, output]) => [
      name, String(evaluateValue(output.value, { github, vars, inputs, jobs })),
    ]));
    const results = Object.values(jobs).map(job => job.result);
    return { result: results.includes("failure") ? "failure" : results.includes("cancelled") ? "cancelled" : "success", outputs };
  }
  visit(route.workflow ?? "install-runs.yml", "", []);
  return inventory.sort();
}

export function checkRoute(name: string, route: Route, read: (file: string) => string): string {
  let actual: string[];
  try { actual = routeJobs(route, read); }
  catch (error) { throw new Error(`${name}: ${(error as Error).message}`, { cause: error }); }
  const added = actual.filter(job => !route.expected.includes(job));
  const missing = route.expected.filter(job => !actual.includes(job));
  if (added.length || missing.length) throw new Error(`${name}: added [${added.join(", ")}], missing [${missing.join(", ")}]`);
  return `${name} (run ${route.run ?? "none"}): ${actual.join(", ")}`;
}

async function lintWorkflows() {
  const files = ["build-archive", "install-runs", "install-stage-result", "install-windows", "install-windows-member", "installed-product", "install-route-guard"];
  const paths = files.map(name => `.github/workflows/${name}.yml`);
  const config = ".github/actionlint.yaml";
  const changed = process.env.GITHUB_EVENT_NAME === "pull_request"
    ? execFileSync("git", ["diff", "--name-only", "--no-renames", "HEAD^1", "HEAD", "--", ...paths, config], { encoding: "utf8", windowsHide: true }).trim().split("\n")
    : null;
  const selected = !changed || changed.includes(config) ? paths : paths.filter(path => changed.includes(path));
  if (!selected.length) return;
  const assets = {
    x64: ["amd64", "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8"],
    arm64: ["arm64", "325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6"],
  };
  const asset = assets[process.arch as keyof typeof assets];
  if (process.platform !== "linux" || !asset || !process.env.RUNNER_TEMP || !process.env.GITHUB_SERVER_URL) throw new Error("Missing Linux actionlint configuration");
  const [arch, checksum] = asset;
  const response = await fetch(`${process.env.GITHUB_SERVER_URL}/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_${arch}.tar.gz`);
  if (!response.ok) throw new Error(`actionlint download HTTP ${response.status}`);
  const bundle = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bundle).digest("hex") !== checksum) throw new Error("actionlint checksum mismatch");
  execFileSync("tar", ["-xzf", "-", "-C", process.env.RUNNER_TEMP, "actionlint"], { input: bundle, windowsHide: true });
  execFileSync(join(process.env.RUNNER_TEMP, "actionlint"), ["-shellcheck=", "-pyflakes=", ...selected], { stdio: "inherit", windowsHide: true });
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try {
    const selected = process.argv[2];
    if (selected === "--lint") await lintWorkflows();
    else verifyRoutes(selected);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  } finally {
    await emitHelperRun("install-route-jobs.mts", started, Number(process.exitCode ?? 0), process.env);
  }
}

/** Reads an Install workflow file; CI_RUNNER_WORKFLOW_DIR still points a test run at another directory. */
export function readInstallWorkflow(file: string, environment: NodeJS.ProcessEnv = process.env): string {
  return readFileSync(join(environment.CI_RUNNER_WORKFLOW_DIR ?? installWorkflowDirectory(environment), file), "utf8");
}

function verifyRoutes(selected?: string) {
  const routes = parse(readFileSync(new URL("./install-route-jobs.yml", import.meta.url), "utf8")) as Record<string, Route>;
  const entries = Object.entries(routes).filter(([name, route]) => selected ? name === selected : !route.revision);
  if (!entries.length) throw new Error("No install routes selected");
  for (const [name, route] of entries) {
    try { console.log(checkRoute(name, route, file => readInstallWorkflow(file))); }
    catch (error) { console.error((error as Error).message); process.exitCode = 1; }
  }
}
