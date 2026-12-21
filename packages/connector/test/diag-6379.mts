// DIAGNOSTIC ONLY (CAI-6379): times child starts on windows-latest; removed before the fix.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const here = import.meta.dirname;
const root = resolve(here, "..", "..", "..");
const packageRoot = resolve(here, "..");
const time = (label: string, file: string, args: string[], env: NodeJS.ProcessEnv = process.env): void => {
  const started = performance.now();
  const result = spawnSync(file, args, { encoding: "utf8", env, windowsHide: true });
  console.log(`DIAG9 ${label}: ${(performance.now() - started).toFixed(0)} ms exit=${String(result.status)}${result.error === undefined ? "" : ` error=${result.error.message}`}`);
};
if (process.platform === "win32") {
  const scratch = mkdtempSync(join(tmpdir(), "diag-6379-"));
  for (const round of [1, 2, 3]) time(`original node.exe -e 0 #${String(round)}`, process.execPath, ["-e", "0"]);
  for (const name of ["gh.exe", "git.exe"]) {
    const target = join(scratch, name);
    const started = performance.now();
    copyFileSync(process.execPath, target);
    console.log(`DIAG9 copy node.exe to ${name}: ${(performance.now() - started).toFixed(0)} ms`);
    for (const round of [1, 2, 3]) time(`fresh ${name} -e 0 #${String(round)}`, target, ["-e", "0"]);
  }
  for (const round of [1, 2]) time(`powershell -NoProfile -Command exit #${String(round)}`, "powershell.exe", ["-NoProfile", "-Command", "exit"]);
  for (const round of [1, 2]) time(`cmd /d /c exit #${String(round)}`, "cmd.exe", ["/d", "/c", "exit"]);
  for (const round of [1, 2]) time(`git --version #${String(round)}`, "git", ["--version"]);
  for (const round of [1, 2]) time(`git init in a fresh folder #${String(round)}`, "git", ["-C", scratch, "init", "-q"]);
  const preload = pathToFileURL(join(here, "diag-6379-preload.mts")).href;
  const guard = pathToFileURL(join(root, "scripts", "test-process-guard.mts")).href;
  const cases: Array<[string, string]> = [
    ["test/github-git-relay.test.mts", "scheduled fetch validates origin"],
    ["test/github-git-relay.test.mts", "real Git push -u routes each owner"],
    ["test/github-lane-command.test.mts", "Windows shell setup sets the Claude env file"],
    ["test/github-lane-command.test.mts", "Windows shell setup for a lane with no repository"],
    ["test/github-lane-command.test.mts", "a Windows upgrade installs new shims"],
    ["test/github-lane-command.test.mts", "gh uses only the connector executable"],
  ];
  for (const [file, pattern] of cases) {
    const log = join(scratch, `log-${String(cases.findIndex((entry) => entry[1] === pattern))}.txt`);
    writeFileSync(log, "");
    const started = performance.now();
    const result = spawnSync(process.execPath, ["--import", guard, "--test", "--test-timeout=300000", "--test-name-pattern", pattern, file], {
      cwd: packageRoot, encoding: "utf8", windowsHide: true, env: { ...process.env, DIAG_6379_LOG: log, NODE_OPTIONS: `--import=${preload}` },
    });
    const summary = `${result.stdout ?? ""}${result.stderr ?? ""}`.split(/\r?\n/u).filter((line) => /^ℹ (pass|fail)|^✖ /u.test(line)).join(" | ");
    console.log(`DIAG9 CASE "${pattern}": ${(performance.now() - started).toFixed(0)} ms exit=${String(result.status)} ${summary}`);
    const lines = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
    const byStep = new Map<string, { count: number; total: number; max: number }>();
    for (const line of lines) {
      const match = /^\s*(\d+) ms (\S+) pid=\d+ (\S+) ?(\S*)/u.exec(line);
      if (match === null) continue;
      const key = `${match[2]} ${match[3]} ${match[4]}`.trim();
      const entry = byStep.get(key) ?? { count: 0, total: 0, max: 0 };
      const ms = Number(match[1]);
      byStep.set(key, { count: entry.count + 1, total: entry.total + ms, max: Math.max(entry.max, ms) });
    }
    for (const [key, entry] of [...byStep].sort((left, right) => right[1].total - left[1].total).slice(0, 12)) {
      console.log(`DIAG9   step ${key}: count=${String(entry.count)} total=${String(entry.total)} ms max=${String(entry.max)} ms`);
    }
    for (const line of lines.map((text) => [Number(/^\s*(\d+)/u.exec(text)?.[1] ?? 0), text] as const).sort((left, right) => right[0] - left[0]).slice(0, 8)) {
      console.log(`DIAG9   slowest ${line[1].trim().slice(0, 220)}`);
    }
  }
}
