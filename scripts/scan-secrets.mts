#!/usr/bin/env node
// gitleaks skips text that only a merge commit adds, and exits 0 when it read no commit.
import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { isMainModule } from "./main-module.mts";

// Node gives no output streams for a program it could not start.
type ScanResult = { status: number | null; stdout: string | null; stderr: string | null; error?: Error };
export type ScanRunner = (command: string, args: readonly string[]) => ScanResult;
type Output = { out: (text: string) => void; err: (text: string) => void };

const logOptsFlag = "--log-opts=";

export function scanSecrets(args: readonly string[], run: ScanRunner, output: Output): number {
  const [first, ...rest] = args;
  if (rest.length > 0 || (first !== undefined && !first.startsWith(logOptsFlag))) {
    output.err("usage: pnpm secrets [--log-opts=<git log options>]\n");
    return 1;
  }
  // Passing any log options drops gitleaks' own whole-history defaults.
  const range = first === undefined ? "--full-history --all" : first.slice(logOptsFlag.length);
  return scanRange(".gitleaks.toml", range, run, output) || scanRange(".gitleaks-app-surface.toml", range, run, output);
}

function scanRange(config: string, range: string, run: ScanRunner, output: Output): number {
  const result = run("gitleaks", ["git", ".", "--config", config, "--no-banner", "--redact", `${logOptsFlag}--diff-merges=remerge ${range}`]);
  if (result.error !== undefined) {
    output.err(`secret scan failed: could not run gitleaks, install it and put it on PATH (${result.error.message})\n`);
    return 1;
  }
  output.out(result.stdout ?? "");
  output.err(result.stderr ?? "");
  if (result.status !== 0) return result.status ?? 1;
  const log = stripVTControlCharacters(result.stderr ?? "");
  const scanned = /\b(\d+) commits scanned\./u.exec(log)?.[1];
  // gitleaks exits 0 when git dies part way, after counting the commits it did read.
  const logged = /\bERR\b/u.test(log);
  if (scanned !== undefined && Number(scanned) > 0) {
    if (!logged) return 0;
    output.err("secret scan failed: gitleaks logged an error, so not everything was read\n");
    return 1;
  }
  // gitleaks counts only commits that add text, so 0 can also mean a range of deletions or renames.
  if (scanned === "0" && !logged) {
    const listed = run("git", ["rev-list", "--count", ...range.split(" ")]);
    if (listed.status === 0 && Number(listed.stdout) > 0) {
      output.out("secret scan passed: no commit added text\n");
      return 0;
    }
    output.err(listed.stderr ?? "");
  }
  output.err("secret scan failed: gitleaks read nothing, so nothing was checked\n");
  return 1;
}

const runProcess: ScanRunner = (command, args) => spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true });

if (isMainModule(process.argv[1], import.meta.url)) {
  process.exitCode = scanSecrets(process.argv.slice(2), runProcess, {
    out: text => { process.stdout.write(text); },
    err: text => { process.stderr.write(text); },
  });
}
