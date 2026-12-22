#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint, Linter, type Rule } from "eslint";
import typescriptEslint from "typescript-eslint";
import { createRequire } from "node:module";
import { isMainModule } from "./main-module.mts";

const { default: rule, SHAPES, enclosingName } = createRequire(import.meta.url)("../eslint-rules/no-swallowed-error.mjs") as {
  default: Rule.RuleModule;
  SHAPES: Record<string, string>;
  enclosingName: (node: Rule.Node) => string;
};

export type Allowances = Record<string, { count: number; reason: string }>;
type Found = { function: string; shape: string };
type Captured = Found & { line: number; column: number; messageId: string };

const ruleId = "cairn/no-swallowed-error";
const allowancePath = "scripts/no-swallowed-error-allowances.json";

/** The next allowance file, plus the files whose counts would rise or be added; those need `--raise`. */
export function planAllowances(current: Allowances, measured: Allowances): { next: Allowances; raised: string[] } {
  const entries = Object.entries(measured).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const raised = entries.filter(([path, entry]) => entry.count > (current[path]?.count ?? 0)).map(([path]) => path);
  return { next: Object.fromEntries(entries), raised };
}

/** One allowance entry from the violations found in a file: each function with its shapes, in source order. */
export function allowanceFor(found: Found[]): { count: number; reason: string } {
  const counts = new Map<string, number>();
  for (const item of found) counts.set(`${item.function}: ${item.shape}`, (counts.get(`${item.function}: ${item.shape}`) ?? 0) + 1);
  const parts = [...counts].map(([label, count]) => (count === 1 ? label : `${label} (x${String(count)})`));
  return { count: found.length, reason: `${parts.join("; ")}.` };
}

/** The violations lint would report in one file, after applying its disable directives, with the function that holds each. */
export function collect(sourceText: string, filename: string, root: string): Found[] {
  const { meta } = rule;
  if (meta === undefined) throw new Error(`${ruleId} has no meta, so its messages and options cannot be checked`);
  const captured: Captured[] = [];
  let ran = false;
  const capture: Rule.RuleModule = {
    meta,
    create(context) {
      ran = true;
      const report = (descriptor: { node: Rule.Node; messageId: string }) => {
        const start = descriptor.node.loc?.start;
        if (start === undefined) throw new Error(`${filename}: a reported node has no location`);
        const { line, column } = start;
        captured.push({ function: enclosingName(descriptor.node), shape: SHAPES[descriptor.messageId] ?? descriptor.messageId, line, column: column + 1, messageId: descriptor.messageId });
        context.report(descriptor);
      };
      return rule.create(Object.create(context, { options: { value: [] }, report: { value: report } }) as Rule.RuleContext);
    },
  };
  const messages = new Linter({ configType: "flat", cwd: root }).verify(sourceText, [{
    files: ["**/*.{ts,tsx,mts,cts}"],
    languageOptions: { parser: typescriptEslint.parser },
    plugins: { cairn: { rules: { "no-swallowed-error": capture } } },
    rules: { [ruleId]: "error" },
  }], filename);
  const fatal = messages.find(message => message.fatal === true);
  if (fatal !== undefined) throw new Error(`${filename}: ${fatal.message}`);
  // A file outside the Linter's cwd gets no configuration, so the rule never runs and zero violations would mean nothing.
  if (!ran) throw new Error(`${filename}: the rule did not run (${messages.map(message => message.message).join("; ") || "no message"})`);
  const surviving = new Set(messages.filter(message => message.ruleId === ruleId).map(message => `${String(message.line)}:${String(message.column)}:${message.messageId ?? ""}`));
  return captured.filter(item => surviving.has(`${String(item.line)}:${String(item.column)}:${item.messageId}`))
    .map(({ function: name, shape }) => ({ function: name, shape }));
}

/** Allowances for the given in-scope sources. No source in scope means the config did not turn the rule on. */
export function measureSources(sources: { path: string; absolute: string; text: string }[], root: string): Allowances {
  if (sources.length === 0) throw new Error(`no file in scope for ${ruleId}; the repository config did not turn it on`);
  const measured: Allowances = {};
  for (const source of sources) {
    const found = collect(source.text, source.absolute, root);
    if (found.length > 0) measured[source.path] = allowanceFor(found);
  }
  return measured;
}

/** Listed paths still on disk; a deleted file that git still lists is skipped. */
export const existingPaths = (root: string, listed: string[]) => listed.filter(path => existsSync(join(root, path)));

export const allowanceText = (allowances: Allowances) => `${JSON.stringify(allowances, null, 2)}\n`;

/** Every file the repository config runs the rule on, with its measured allowance. */
async function measureAllowances(root: string): Promise<Allowances> {
  const listed = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", "packages", "apps", "scripts"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true }).split("\n").filter(path => /\.(?:m?ts|tsx|cts)$/u.test(path));
  const eslint = new ESLint({ cwd: root });
  const sources = [];
  for (const path of existingPaths(root, listed)) {
    const absolute = join(root, path);
    if (await eslint.isPathIgnored(absolute)) continue;
    const config = (await eslint.calculateConfigForFile(absolute)) as { rules?: Record<string, unknown> } | undefined;
    const severity = [config?.rules?.[ruleId]].flat()[0];
    if (severity === 2 || severity === "error") sources.push({ path, absolute, text: readFileSync(absolute, "utf8") });
  }
  return measureSources(sources, root);
}

async function main(): Promise<number> {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const write = process.argv.includes("--write");
  const raise = process.argv.includes("--raise");
  const current = JSON.parse(readFileSync(join(root, allowancePath), "utf8")) as Allowances;
  const { next, raised } = planAllowances(current, await measureAllowances(root));
  if (raised.length > 0 && !raise) {
    console.error(`no-swallowed-error: these files would gain allowance; fix them, or rerun with --write --raise for a reviewed raise:\n${raised.join("\n")}`);
    return 1;
  }
  const text = allowanceText(next);
  if (text === readFileSync(join(root, allowancePath), "utf8")) {
    console.log(`no-swallowed-error: ${allowancePath} is current (${String(Object.keys(next).length)} files)`);
    return 0;
  }
  if (!write) {
    console.error(`no-swallowed-error: ${allowancePath} is out of date; run node scripts/no-swallowed-error-allowances.mts --write`);
    return 1;
  }
  writeFileSync(join(root, allowancePath), text);
  console.log(`no-swallowed-error: wrote ${allowancePath} (${String(Object.keys(next).length)} files)`);
  return 0;
}

if (isMainModule(process.argv[1], import.meta.url)) process.exitCode = await main();
