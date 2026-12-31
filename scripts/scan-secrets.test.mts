import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { scanSecrets, type ScanRunner } from "./scan-secrets.mts";

function scan(run: ScanRunner, args: readonly string[] = ["--log-opts=origin/main..HEAD"]) {
  let printed = "";
  const append = (text: string) => { printed += text; };
  const status = scanSecrets(args, run, { out: append, err: append });
  return { status, printed };
}

const finished = (status: number, stderr: string): ScanRunner => () => ({ status, stdout: "", stderr });

void test("a leak that only a merge commit adds fails the scan", () => {
  const run: ScanRunner = (_command, args) => args.includes("--log-opts=--diff-merges=remerge origin/main..HEAD")
    ? { status: 1, stdout: "", stderr: "leaks found: 1\n" }
    : { status: 0, stdout: "", stderr: "1 commits scanned.\n" };
  assert.deepEqual(scan(run), { status: 1, printed: "leaks found: 1\n" });
});

const readNothing = (stderr: string, commits: string): ScanRunner => command =>
  command === "git" ? { status: 0, stdout: commits, stderr: "" } : { status: 0, stdout: "", stderr };

void test("a scan that read nothing fails", () => {
  const empty = readNothing("\u001b[32mINF\u001b[0m 0 commits scanned.\n", "0\n");
  const gitError = readNothing("ERR [git] fatal: unknown revision\n0 commits scanned.\n", "3\n");
  for (const run of [empty, gitError, finished(0, "no leaks found\n")]) {
    const result = scan(run);
    assert.equal(result.status, 1);
    assert.match(result.printed, /nothing was checked/u);
  }
});

void test("a range whose commits add no text passes and says so", () => {
  const result = scan(readNothing("0 commits scanned.\n", "2\n"));
  assert.equal(result.status, 0);
  assert.match(result.printed, /no commit added text/u);
});

void test("a clean range passes with its count", () => {
  assert.deepEqual(scan(finished(0, "10 commits scanned.\n")), { status: 0, printed: "10 commits scanned.\n".repeat(2) });
  assert.equal(scan((_command, args) => args.includes(".gitleaks-app-surface.toml")
    ? { status: 1, stdout: "", stderr: "leaks found: 1\n" }
    : { status: 0, stdout: "", stderr: "10 commits scanned.\n" }).status, 1);
});

void test("an error part way through a range fails the scan", () => {
  const result = scan(finished(0, "\u001b[31mERR\u001b[0m [git] fatal: unable to read a blob\n300 commits scanned.\n"));
  assert.equal(result.status, 1);
  assert.match(result.printed, /not everything was read/u);
});

void test("a missing gitleaks fails and says so", () => {
  const result = scan(() => ({ status: null, stdout: null, stderr: null, error: new Error("spawnSync gitleaks ENOENT") }));
  assert.equal(result.status, 1);
  assert.match(result.printed, /could not run gitleaks.*ENOENT/u);
});

void test("pnpm secrets runs this script", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  assert.equal(manifest.scripts.secrets, "node scripts/scan-secrets.mts");
});
