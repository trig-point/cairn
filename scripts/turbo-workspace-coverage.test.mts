import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolveCommandLaunch } from "./command-launch.mts";

type PnpmWorkspaceProject = {
  name: string;
  path: string;
};

type TurboDryRun = {
  packages: string[];
  tasks: TurboDryRunTask[];
};

type TurboDryRunTask = {
  command: string;
  package: string;
  task: string;
};

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const requiredTurboTaskNames = ["build", "test", "typecheck"];
const requiredTurboTaskNameSet = new Set(requiredTurboTaskNames);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPnpmWorkspaceProject(value: unknown): value is PnpmWorkspaceProject {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    typeof value.path === "string" &&
    value.path.length > 0
  );
}

function isTurboDryRunTask(value: unknown): value is TurboDryRunTask {
  return (
    isRecord(value) &&
    typeof value.command === "string" &&
    typeof value.package === "string" &&
    typeof value.task === "string"
  );
}

function parsePnpmWorkspaceProjects(rawReport: string): PnpmWorkspaceProject[] {
  const parsedReport: unknown = JSON.parse(rawReport) as unknown;
  if (
    !Array.isArray(parsedReport) ||
    parsedReport.length === 0 ||
    !parsedReport.every((project) => isPnpmWorkspaceProject(project))
  ) {
    throw new Error("pnpm returned an invalid recursive workspace report");
  }
  return parsedReport;
}

function parseTurboDryRun(rawReport: string): TurboDryRun {
  const parsedReport: unknown = JSON.parse(rawReport) as unknown;
  if (
    !isRecord(parsedReport) ||
    !Array.isArray(parsedReport.packages) ||
    !parsedReport.packages.every((packageName) => typeof packageName === "string") ||
    !Array.isArray(parsedReport.tasks) ||
    !parsedReport.tasks.every((task) => isTurboDryRunTask(task))
  ) {
    throw new Error("Turbo returned an invalid dry-run JSON report");
  }
  return {
    packages: parsedReport.packages,
    tasks: parsedReport.tasks,
  };
}

function runPnpmJson(argumentsList: string[], commandLabel: string): string {
  const launch = resolveCommandLaunch("pnpm", argumentsList);
  const commandRun = spawnSync(launch.command, launch.args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    shell: launch.shell,
    windowsHide: true,
  });
  if (commandRun.error) {
    throw commandRun.error;
  }
  if (commandRun.signal !== null) {
    throw new Error(`${commandLabel} terminated by signal ${commandRun.signal}`);
  }
  if (commandRun.status !== 0) {
    throw new Error(
      `${commandLabel} exited ${commandRun.status ?? "without a status"}: ${commandRun.stderr.trim()}`,
    );
  }
  if (commandRun.stdout.trim().length === 0) {
    throw new Error(`${commandLabel} produced no JSON output: ${commandRun.stderr.trim()}`);
  }
  return commandRun.stdout;
}

function workspacePackageNames(
  projects: PnpmWorkspaceProject[],
  workspaceRoot: string,
): string[] {
  const normalizedWorkspaceRoot = resolve(workspaceRoot);
  return projects
    .filter((project) => resolve(project.path) !== normalizedWorkspaceRoot)
    .map((project) => project.name)
    .sort();
}

function turboCoverageProblems(
  workspacePackages: string[],
  turboReport: TurboDryRun,
): string[] {
  const problems: string[] = [];
  const workspacePackageSet = new Set(workspacePackages);
  if (workspacePackageSet.size !== workspacePackages.length) {
    problems.push("pnpm reported duplicate workspace package names");
  }

  const turboPackageSet = new Set(turboReport.packages);
  if (turboPackageSet.size !== turboReport.packages.length) {
    problems.push("Turbo reported duplicate package names");
  }
  for (const task of turboReport.tasks) {
    if (!turboPackageSet.has(task.package)) {
      problems.push(`Turbo task belongs to an unreported package: ${task.package}#${task.task}`);
    }
  }

  const scheduledTaskNamesByPackage = new Map<string, Set<string>>();
  for (const task of turboReport.tasks) {
    if (
      requiredTurboTaskNameSet.has(task.task) &&
      task.command.trim().length > 0 &&
      task.command !== "<NONEXISTENT>"
    ) {
      const scheduledTaskNames = scheduledTaskNamesByPackage.get(task.package) ?? new Set<string>();
      scheduledTaskNames.add(task.task);
      scheduledTaskNamesByPackage.set(task.package, scheduledTaskNames);
    }
  }

  for (const packageName of workspacePackageSet) {
    const scheduledTaskNames = scheduledTaskNamesByPackage.get(packageName);
    for (const requiredTaskName of requiredTurboTaskNames) {
      if (!scheduledTaskNames?.has(requiredTaskName)) {
        problems.push(
          `workspace package is missing a real Turbo task: ${packageName}#${requiredTaskName}`,
        );
      }
    }
  }
  for (const packageName of scheduledTaskNamesByPackage.keys()) {
    if (!workspacePackageSet.has(packageName)) {
      problems.push(`Turbo scheduled a package outside the pnpm workspace report: ${packageName}`);
    }
  }
  return problems;
}



void test("Turbo schedules every pnpm workspace package", () => {
  const workspaceProjects = parsePnpmWorkspaceProjects(
    runPnpmJson(["list", "--recursive", "--depth", "-1", "--json"], "pnpm workspace list"),
  );
  const workspacePackages = workspacePackageNames(workspaceProjects, repositoryRoot);
  const turboReport = parseTurboDryRun(
    runPnpmJson(
      ["turbo", "run", "build", "test", "typecheck", "--dry=json"],
      "Turbo dry run",
    ),
  );
  const problems = turboCoverageProblems(workspacePackages, turboReport);
  assert.deepEqual(
    problems,
    [],
    `Turbo workspace coverage failed:\n  - ${problems.join("\n  - ")}`,
  );
});
