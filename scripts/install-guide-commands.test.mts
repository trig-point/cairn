import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import GithubSlugger from "github-slugger";
import { fromMarkdown } from "mdast-util-from-markdown";
import { renderGuideTerms } from "../packages/contract/scripts/guide-terms.mts";
import { CAIRN_COMMAND_GROUPS, CAIRN_COMMANDS, CAIRN_GUIDE_TERMS, CAIRN_ITSELF } from "../packages/contract/src/command-help.ts";

type MarkdownNode = Readonly<{
  type: string;
  lang?: string | null;
  value?: string;
  position?: Readonly<{ start: Readonly<{ line: number }> }>;
  children?: readonly MarkdownNode[];
}>;
type CodeLine = Readonly<{ line: number; text: string }>;
type Finding = Readonly<{ line: number; command: string; reason: string }>;

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const installDirectory = join(repositoryRoot, "docs", "wiki", "install");
const guidePages = [
  join(repositoryRoot, "docs", "wiki", "onboarding.md"),
  join(repositoryRoot, "docs", "install-with-an-agent.md"),
  ...readdirSync(installDirectory).filter((name) => name.endsWith(".md")).sort().map((name) => join(installDirectory, name)),
];
const pinnedNode = readFileSync(join(repositoryRoot, ".nvmrc"), "utf8").trim();

function codeLines(markdown: string): CodeLine[] {
  const lines: CodeLine[] = [];
  const visit = (node: MarkdownNode): void => {
    const start = node.position?.start.line;
    // A Mermaid fence is a diagram; an edge like `admit --> host` is not a command.
    if (node.type === "code" && node.lang !== "mermaid" && node.value !== undefined && start !== undefined) {
      // A fenced block's content starts on the line after its opening fence.
      node.value.split("\n").forEach((text, index) => { lines.push({ line: start + 1 + index, text }); });
    } else if (node.type === "inlineCode" && node.value !== undefined && start !== undefined) {
      lines.push({ line: start, text: node.value });
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(fromMarkdown(markdown) as MarkdownNode);
  return lines;
}

// The bootstrap keeps its Node off the Windows PATH, so a bare node, pnpm or npx in the checkout
// resolves to whatever else the machine has (CAI-3233), and install refuses any Node but the pinned one.
function guideCommandFindings(markdown: string, pinned: string, goingBack = false): Finding[] {
  const findings: Finding[] = [];
  for (const { line, text } of codeLines(markdown)) {
    const command = text.trim();
    if (/^(?:node|pnpm|npx)(?:\s|$)/u.test(command)) {
      findings.push({ line, command, reason: "a bare node, pnpm or npx runs the machine's own tools, not the bootstrap's" });
    }
    if (/^(?:install|uninstall|revoke|admit|setup)\s+--/u.test(command)) {
      findings.push({ line, command, reason: "a Cairn command starts with cairn" });
    }
    // After an update that died, the installed cairn can still be the old release's, which may not know the restore.
    const newRelease = goingBack && command === '& $node "$new\\packages\\cli\\dist\\bin.js" host-state restore $backup';
    if (goingBack && !newRelease && /host-state restore/u.test(command)) {
      findings.push({ line, command, reason: "going back restores with the new release's own command" });
    }
    if (!newRelease && /packages[/\\]cli[/\\]dist[/\\]bin\.js/u.test(command)) {
      findings.push({ line, command, reason: "the CLI runs through the cairn launcher" });
    }
    // It restores one part of the backup and, without a flag, replaces what was written since without a word.
    if (goingBack && /tracked-work restore/u.test(command)) {
      findings.push({ line, command, reason: "going back restores with host-state restore" });
    }
    for (const match of command.matchAll(/node-v(\d+\.\d+\.\d+)/gu)) {
      if (match[1] !== pinned) findings.push({ line, command, reason: `the bootstrap's Node is ${pinned}, not ${match[1]}` });
    }
  }
  return findings;
}


void test("every command the install guide shows runs on a machine whose only Node is the bootstrap's", () => {
  let commands = 0;
  const findings: string[] = [];
  for (const page of guidePages) {
    const markdown = readFileSync(page, "utf8");
    commands += codeLines(markdown).length;
    for (const { line, command, reason } of guideCommandFindings(markdown, pinnedNode, page.endsWith("go-back.md"))) {
      findings.push(`${relative(repositoryRoot, page)}:${line}: ${command} (${reason})`);
    }
  }
  assert.ok(commands > 100, `the guide parsed to only ${commands} code lines`);
  assert.deepEqual(findings, []);
});

// This file is the only test a docs-only pull request runs, so what docs/wiki can break is checked here.
void test("the generated guide words match the guide", () => {
  assert.equal(readFileSync(join(repositoryRoot, "packages/contract/src/generated/guide-terms.ts"), "utf8"), renderGuideTerms());
});

void test("every help row names a guide page and heading that exist", () => {
  for (const [does, page] of [CAIRN_ITSELF, ...CAIRN_COMMANDS.values(), ...CAIRN_COMMAND_GROUPS.values(), ...CAIRN_GUIDE_TERMS.values()]) {
    const [file, anchor] = page.split("#");
    const slugger = new GithubSlugger();
    const headings = [...readFileSync(join(repositoryRoot, "docs/wiki", file!), "utf8").matchAll(/^#{1,6} +(.+)$/gmu)]
      .map(([, heading]) => slugger.slug(heading!.replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1").replaceAll("`", "")));
    assert.ok(anchor === undefined || headings.includes(anchor), `${does} -> ${page}`);
  }
});
