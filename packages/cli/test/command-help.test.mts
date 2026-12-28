import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { CAIRN_COMMAND_GROUPS, CAIRN_COMMANDS, CAIRN_GUIDE_TERMS, CAIRN_ITSELF } from "@cairn/contract/command-help";
import GithubSlugger from "github-slugger";

const source = (file: string): Promise<string> => readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
const word = String.raw`"([a-z][a-z-]*)"`;
const compared = (name: string): RegExp => new RegExp(String.raw`(?<![.\w])(?:${name}) [!=]== ${word}`, "gu");
const listed = (opening: RegExp): RegExp => new RegExp(String.raw`(?<=${opening.source}[^\]]*)${word}`, "gu");
const cases = new RegExp(`case ${word}:`, "gu");

/** For each command that takes a subcommand: the places in the program that compare the word it was given. */
const DISPATCHERS: Readonly<Record<string, readonly (readonly [string, RegExp])[]>> = {
  "": [["cli-main.ts", cases], ["cli-main.ts", compared(String.raw`argumentList\[0\]`)], ["cli-main.ts", /command !== "(install)"/gu], ["bin.ts", compared("command")]],
  "lane": [["lane-start.ts", compared(String.raw`(?:args|commandArgs)\[0\]|positionals\[0\]`)], ["lane-start.ts", cases],
    ["cli-main.ts", /args\[0\] === "(starts)"/gu], ["cli-main.ts", /laneArgs\[0\] === "(direct)"/gu], ["bin.ts", /argv\[3\] === "(parent)"/gu]],
  "lane starts": [["lane-starts.ts", compared("action")]],
  "lane direct": [["lane-direct.ts", compared("action")]],
  "lane not-back": [["lane-not-back.ts", compared("action")]],
  "agent": [["bin.ts", /argv\[3\] === "(report)"/gu], ["cli-main.ts", /argumentList\[1\] === "(command)"/gu]],
  "director": [["director-command.ts", compared(String.raw`action|args\[0\]`)]],
  "director role": [["director-role-command.ts", compared("action")]],
  "director crew": [["director-crew-command.ts", compared("action")]],
  "ruling": [["ruling-command.ts", listed(/OPERATIONS = new Set\(\[/u)]],
  "ask": [["ask-command.ts", /(?<![.\w])(?:action|args\[0\]) [!=]== "([a-z]+)"/gu]],
  "answer": [["ask-command.ts", /(?<=function readAnswerOperation[^]{0,250})action [!=]== "([a-z]+)"/gu]],
  "repository": [["repository-command.ts", compared("action")]],
  "workflow-change": [["workflow-change-command.ts", compared("action")]],
  "decision": [["decision-command.ts", compared("action")]],
  "knowledge": [["knowledge-command.ts", compared(String.raw`positionals\[0\]`)]],
  "tracked-work": [["tracked-work-command.ts", compared("subcommand")], ["tracked-work-items.ts", compared("verb")]],
  "keel": [["keel-command.ts", compared(String.raw`args\[0\]`)]],
  "architecture": [["architecture-command.ts", compared("action")]],
  "corpus": [["corpus-init.ts", compared(String.raw`argumentsList\[0\]`)], ["cli-main.ts", /command === "(restore)"/gu]],
  "backup": [["backup/commands.ts", cases]],
  "mcp": [["mcp-command.ts", compared(String.raw`argumentsList\[0\]`)], ["mcp-command.ts", listed(/!\[/u)]],
  "setup": [["setup-parts.ts", listed(/SETUP_PARTS = \[/u)]],
  "machine": [["machine-rename.ts", compared("command")]],
  "settings": [["settings.ts", compared("command")]],
  "host-state": [["host-state-command.ts", compared("action")]],
  "role-move": [["role-move-command.ts", compared("action")]],
  "bot-round-sweep": [["bot-round-sweep/command.ts", compared(String.raw`args\[0\]`)]],
  "model-gateway": [["model-gateway-cli.ts", compared(String.raw`argumentList\[1\]`)], ["commands.ts", compared(String.raw`action|args\[0\]`)]],
  "model-gateway endpoint": [["cliproxy-endpoint-command.ts", compared("action")]],
  "review-panel": [["cli-main.ts", /args\[0\] === "(ship|calibrate)"/gu], ["review-panel/command.ts", compared(String.raw`args\[0\]`)]],
};

const paths = [...CAIRN_COMMANDS.keys(), ...CAIRN_COMMAND_GROUPS.keys()].map((path) => path.split(" "));
const rowsUnder = (parent: string): string[] => {
  const prefix = parent === "" ? [] : parent.split(" ");
  return [...new Set(paths.filter((path) => path.length > prefix.length && prefix.every((part, at) => path[at] === part)).map((path) => path[prefix.length]!))].sort();
};

void test("every command the program answers has a help row, and every row is a command it answers", async () => {
  for (const [parent, places] of Object.entries(DISPATCHERS)) {
    const found = new Set<string>();
    for (const [file, pattern] of places) {
      for (const match of (await source(file)).matchAll(pattern)) found.add(match.slice(1).find((part) => part !== undefined)!);
    }
    assert.deepEqual([...found].sort(), rowsUnder(parent), `subcommands of "cairn ${parent}"`);
  }
  const parents = paths.flatMap((path) => path.slice(0, -1).map((_, at) => path.slice(0, at + 1).join(" ")));
  assert.deepEqual(parents.filter((parent) => !(parent in DISPATCHERS)), []);
});

void test("every help row names a guide page and heading that exist", async () => {
  for (const [does, page] of [CAIRN_ITSELF, ...CAIRN_COMMANDS.values(), ...CAIRN_COMMAND_GROUPS.values(), ...CAIRN_GUIDE_TERMS.values()]) {
    const [file, anchor] = page.split("#");
    const slugger = new GithubSlugger();
    const headings = [...(await readFile(new URL(`../../../docs/wiki/${file}`, import.meta.url), "utf8")).matchAll(/^#{1,6} +(.+)$/gmu)]
      .map(([, heading]) => slugger.slug(heading!.replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1").replaceAll("`", "")));
    assert.ok(anchor === undefined || headings.includes(anchor), `${does} -> ${page}`);
  }
});
