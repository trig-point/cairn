#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { configuredWorkflowDirectory, installRoutesFile, installWorkflowDirectory } from "./install-repository.mts";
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

const LINTED_WORKFLOWS = ["build-archive", "build-proof", "install-hosted", "install-route-guard"];

/** The `.yml` and `.yaml` workflow files in a directory, refused when the directory is missing or holds none. */
export function installWorkflowFiles(directory: string): string[] {
  let names: string[];
  try { names = readdirSync(directory).filter(name => /\.ya?ml$/u.test(name)).sort(); }
  catch (error) { throw new Error(`Install workflow directory ${directory} cannot be read`, { cause: error }); }
  if (!names.length) throw new Error(`Install workflow directory ${directory} holds no .yml or .yaml file`);
  return names;
}

/** What --lint checks: this checkout's Install workflows, or every workflow in the configured directory and its actionlint config. */
export function lintTargets(environment: NodeJS.ProcessEnv = process.env): { paths: string[]; config: string; repository?: string } {
  const configured = configuredWorkflowDirectory(environment);
  if (!configured) return { paths: LINTED_WORKFLOWS.map(name => `.github/workflows/${name}.yml`), config: ".github/actionlint.yaml" };
  const names = installWorkflowFiles(resolve(configured));
  // git reports real paths, so a directory reached through a link must be compared by its real path.
  const directory = realpathSync(resolve(configured));
  return { paths: names.map(name => join(directory, name)), config: resolve(directory, "..", "actionlint.yaml"), repository: directory };
}

/** Changed files as git names them from its top level, resolved to absolute paths to compare with the targets. */
export function changedTargets(listed: string, top: string): string[] {
  return listed.split("\n").filter(Boolean).map(file => resolve(top, file));
}

/** The actionlint arguments; a configured directory brings its own config, which actionlint would not find from this checkout. */
export function actionlintArgs(selected: string[], config: string, repository?: string): string[] {
  return ["-shellcheck=", "-pyflakes=", ...repository ? ["-config-file", config] : [], ...selected];
}

// The linter's own code, as git names it. A configured directory is another repository, so these never match there.
const LINTER_SOURCES = ["ci/install-route-jobs.mts", "ci/install-workflow-expressions.mts"];

/** The targets a pull request changed, or all of them when the lint config or the linter changed or nothing names a diff. */
export function lintSelection(paths: string[], config: string, changed: string[] | null): string[] {
  return !changed || [config, ...LINTER_SOURCES].some(file => changed.includes(file)) ? paths : paths.filter(path => changed.includes(path));
}

/** The paths a pull request diff is limited to. */
export function lintPathspec(paths: string[], config: string, repository?: string): string[] {
  return [...paths, config, ...repository ? [] : LINTER_SOURCES];
}

function changedFiles(paths: string[], config: string, repository?: string): string[] {
  const git = (args: string[]) => execFileSync("git", repository ? ["-C", repository, ...args] : args, { encoding: "utf8", windowsHide: true }).trim();
  const listed = git(["diff", "--name-only", "--no-renames", "HEAD^1", "HEAD", "--", ...lintPathspec(paths, config, repository)]);
  return repository ? changedTargets(listed, realpathSync(git(["rev-parse", "--show-toplevel"]))) : listed.split("\n");
}

async function lintWorkflows() {
  const { paths, config, repository } = lintTargets();
  const changed = process.env.GITHUB_EVENT_NAME === "pull_request" ? changedFiles(paths, config, repository) : null;
  const selected = lintSelection(paths, config, changed);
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
  execFileSync(join(process.env.RUNNER_TEMP, "actionlint"), actionlintArgs(selected, config, repository), { stdio: "inherit", windowsHide: true });
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try {
    const selected = process.argv[2];
    if (selected === "--lint") await lintWorkflows();
    else {
      const { passed, failed } = verifyRoutes(selected);
      for (const line of passed) console.log(line);
      for (const line of failed) console.error(line);
      if (failed.length) process.exitCode = 1;
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  } finally {
    await emitHelperRun("install-route-jobs.mts", started, Number(process.exitCode ?? 0), process.env);
  }
}

function workflowDirectory(environment: NodeJS.ProcessEnv): string {
  return environment.CI_RUNNER_WORKFLOW_DIR ?? installWorkflowDirectory(environment);
}

/** Reads an Install workflow file; CI_RUNNER_WORKFLOW_DIR still points a test run at another directory. */
export function readInstallWorkflow(file: string, environment: NodeJS.ProcessEnv = process.env): string {
  return readFileSync(join(workflowDirectory(environment), file), "utf8");
}

/** Checks the selected routes, or every current one, against the workflows; a missing or empty workflow directory fails first. */
export function verifyRoutes(selected?: string, environment: NodeJS.ProcessEnv = process.env): { passed: string[]; failed: string[] } {
  installWorkflowFiles(workflowDirectory(environment));
  const routes = parse(readFileSync(installRoutesFile(environment), "utf8")) as Record<string, Route>;
  const entries = Object.entries(routes).filter(([name, route]) => selected ? name === selected : !route.revision);
  if (!entries.length) throw new Error("No install routes selected");
  const passed: string[] = [], failed: string[] = [];
  for (const [name, route] of entries) {
    try { passed.push(checkRoute(name, route, file => readInstallWorkflow(file, environment))); }
    catch (error) { failed.push((error as Error).message); }
  }
  return { passed, failed };
}
