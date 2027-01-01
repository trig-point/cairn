import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { CAIRN_COMMAND_GROUPS, CAIRN_COMMANDS, CAIRN_COMMANDS_WITHOUT_OPERANDS } from "@cairn/contract/command-help";

/** A place in the program that compares the word it was given: the file, the pattern, and the function to stay in. */
type Place = readonly [file: string, pattern: RegExp, within?: string];

const word = String.raw`"([a-z][a-z-]*)"`;
const compared = (name: string): RegExp => new RegExp(String.raw`(?<![.\w])(?:${name}) [!=]== ${word}`, "gu");
const listed = (opening: RegExp): RegExp => new RegExp(String.raw`(?<=${opening.source}[^\]]*)${word}`, "gu");
const cases = new RegExp(`case ${word}:`, "gu");

async function source([file, , within]: Place): Promise<string> {
  const text = await readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
  if (within === undefined) return text;
  const start = text.indexOf(`function ${within}(`);
  assert.notEqual(start, -1, `${within} in ${file}`);
  return text.slice(start, text.indexOf("\n}\n", start));
}

/** For each command that compares a further word. */
const DISPATCHERS: Readonly<Record<string, readonly Place[]>> = {
  "": [["cli-main.ts", cases], ["cli-main.ts", compared(String.raw`argumentList\[0\]`)], ["cli-main.ts", /command !== "(install)"/gu], ["bin.ts", compared("command")]],
  "lane": [["lane-start.ts", compared(String.raw`(?:args|commandArgs)\[0\]|positionals\[0\]`)], ["lane-start.ts", cases], ["cli-main.ts", compared(String.raw`args\[0\]`), "runLaneHelpOrStarts"], ["cli-main.ts", compared(String.raw`args\[0\]`), "isLaneHelp"], ["cli-main.ts", compared(String.raw`laneArgs\[0\]`)], ["bin.ts", /command === "lane" && process\.argv\[3\] === "([a-z][a-z-]*)"/gu]],
  "lane starts": [["lane-starts.ts", compared("action")]],
  "lane direct": [["lane-direct.ts", compared("action")]],
  "lane not-back": [["lane-not-back.ts", compared("action")]],
  "agent": [["bin.ts", /command === "agent" && process\.argv\[3\] === "([a-z][a-z-]*)"/gu], ["cli-main.ts", compared(String.raw`argumentList\[1\]`)]],
  "agent inbox": [["agent-inbox.ts", compared("action"), "parseInbox"]],
  "director": [["director-command.ts", compared(String.raw`action|args\[0\]`)]],
  "director role": [["director-role-command.ts", compared("action")]],
  "director crew": [["director-crew-command.ts", compared("action")]],
  "ruling": [["ruling-command.ts", listed(/OPERATIONS = new Set\(\[/u)]],
  "ask": [["ask-command.ts", compared("action"), "readOperation"], ["ask-command.ts", compared(String.raw`args\[0\]`), "runAskCommand"]],
  "answer": [["ask-command.ts", compared("action"), "readAnswerOperation"]],
  "receipt": [["receipt-command.ts", /positionals\.join\(" "\) !== "([a-z][a-z-]*)"/gu]],
  "repository": [["repository-command.ts", compared("action")]],
  "workflow-change": [["workflow-change-command.ts", compared("action")]],
  "decision": [["decision-command.ts", compared("action")]],
  "knowledge": [["knowledge-command.ts", compared(String.raw`positionals\[0\]`)]],
  "tracked-work": [["tracked-work-command.ts", compared("subcommand")], ["tracked-work-items.ts", compared("verb"), "runTrackedWorkItems"], ["tracked-work-items.ts", compared("verb"), "parseTrackedWorkItemsCommand"]],
  "keel": [["keel-command.ts", compared(String.raw`args\[0\]`)]],
  "pull-request": [["pull-request-merge.ts", compared(String.raw`args\[0\]`), "runPullRequestCommand"]],
  "architecture": [["architecture-command.ts", compared("action")]],
  "corpus": [["corpus-init.ts", compared(String.raw`argumentsList\[0\]`)], ["cli-main.ts", compared("command"), "runCorpus"]],
  "backup": [["backup/commands.ts", cases, "runBackupCommand"]],
  "mcp": [["mcp-command.ts", compared(String.raw`argumentsList\[0\]`)], ["mcp-command.ts", listed(/!\[/u)]],
  "setup": [["setup-parts.ts", listed(/SETUP_PARTS = \[/u)]],
  "machine": [["machine-rename.ts", compared("command")]],
  "settings": [["settings.ts", compared("command")]],
  "host-state": [["host-state-command.ts", compared("action")]],
  "role-move": [["role-move-command.ts", cases, "parseRoleMoveAction"]],
  "bot-round-sweep": [["bot-round-sweep/command.ts", compared(String.raw`args\[0\]`)]],
  "usage": [["usage-command.ts", compared(String.raw`args\[0\]`)]],
  "guide": [["guide-command.ts", compared("name")]],
  "paths": [["paths-command.ts", compared(String.raw`args\[0\]`)]],
  "profile": [["profile-command.ts", /mode [!=]== "(--(?!help)[a-z-]+)"/gu]],
  "profile --host": [["profile-command.ts", cases, "argumentCount"]],
  "profile --lane": [["profile-command.ts", compared("action"), "runProfileCommand"]],
  "profile --member": [["profile-command.ts", compared("action"), "validProfileArgs"]],
  "profile --codex": [["profile-command.ts", compared("action"), "validCodexArgs"]],
  "model-gateway": [["model-gateway-cli.ts", /argumentList\[1\] === "([a-z-]+)"/gu], ["commands.ts", compared(String.raw`action|args\[0\]`)]],
  "model-gateway endpoint": [["cliproxy-endpoint-command.ts", compared("action")]],
  "model-gateway grok": [["cliproxy-endpoint-command.ts", compared(String.raw`args\[0\]`), "runGrokClaimCommand"]],
  "review-panel": [["cli-main.ts", compared(String.raw`args\[0\]`), "reviewPanel"], ["review-panel/command.ts", listed(/const verb = \(\[(?="store", "record", "activate"\] as const\)\.find)/u)]],
  "review-panel ship": [["review-panel/ship-review.ts", compared("verb")]],
};

void test("every command the program answers has a help row, and every row is a command it answers", async () => {
  const rows = new Set([...CAIRN_COMMANDS.keys(), ...CAIRN_COMMAND_GROUPS.keys()]);
  const under = (parent: string): string[] => [...rows].filter((path) => path.startsWith(parent === "" ? "" : `${parent} `))
    .map((path) => path.slice(parent === "" ? 0 : parent.length + 1)).filter((rest) => !rest.includes(" ")).sort();
  for (const [parent, places] of Object.entries(DISPATCHERS)) {
    const found = new Set<string>();
    for (const place of places) {
      for (const match of (await source(place)).matchAll(place[1])) found.add(match.slice(1).find((part) => part !== undefined)!);
    }
    assert.deepEqual([...found].sort(), under(parent), `subcommands of "cairn ${parent}"`);
  }
  // A row two words or more deep needs its parent compared above, and a row of the parent's own.
  for (const path of rows) {
    const parent = path.split(" ").slice(0, -1).join(" ");
    assert.ok(parent === "" || (rows.has(parent) && parent in DISPATCHERS), path);
  }
});

void test("every command listed as taking flags only is a command or a group of the table", () => {
  assert.deepEqual([...CAIRN_COMMANDS_WITHOUT_OPERANDS].filter((path) => !CAIRN_COMMANDS.has(path) && !CAIRN_COMMAND_GROUPS.has(path)), []);
});
