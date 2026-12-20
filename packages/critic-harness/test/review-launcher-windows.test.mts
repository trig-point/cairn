import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveReviewExecutable, reviewLauncherFingerprint } from "../src/review-launcher.ts";

void test("Windows review resolves recognized npm shims and native Git to direct targets", {
  skip: process.platform !== "win32",
}, context => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-windows-review-launcher-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "checkout");
  const bin = join(root, "npm");
  const codexRoot = join(bin, "node_modules", "@openai", "codex");
  const claudeBin = join(bin, "node_modules", "@anthropic-ai", "claude-code", "bin");
  const nativeBin = join(codexRoot, "vendor", process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc", "bin");
  for (const directory of [repo, join(codexRoot, "bin"), claudeBin, nativeBin]) mkdirSync(directory, { recursive: true });
  const codex = join(codexRoot, "bin", "codex.js");
  const native = join(nativeBin, "codex.exe");
  const claude = join(claudeBin, "claude.exe");
  const git = join(bin, "git.exe");
  for (const target of [codex, native, claude, git]) writeFileSync(target, "fixture");
  const codexShim = join(bin, "codex.cmd");
  writeFileSync(codexShim, 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  writeFileSync(join(bin, "claude.cmd"), '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n');
  assert.equal(resolveReviewExecutable(repo, [bin], "codex"), codex);
  assert.equal(resolveReviewExecutable(repo, [bin], "claude"), claude);
  assert.equal(resolveReviewExecutable(repo, [bin], "git"), git);
  const digest = reviewLauncherFingerprint(codex);
  writeFileSync(native, "replacement fixture");
  assert.notEqual(reviewLauncherFingerprint(codex), digest);
  writeFileSync(codexShim, "@echo unsupported shim\r\n");
  assert.equal(resolveReviewExecutable(repo, [bin], "codex"), undefined);
});
