import assert from "node:assert/strict";
import test from "node:test";
import { directorInboxRequestSchema } from "@cairn/contract";
import { processReleaseBuild } from "@cairn/contract/config";
import { GUIDES, guideWithVersion } from "@cairn/contract/guides";
import { AGENT_SEND_USAGE, parseAgentSendCommand } from "../src/agent-send.ts";
import { ASK_USAGE } from "../src/ask-command.ts";
import { runCliEntry } from "../src/cli-main.ts";
import { DIRECTOR_USAGE, parseOperation } from "../src/director-command.ts";
import { GUIDE_USAGE, runGuideCommand } from "../src/guide-command.ts";
import { LANE_SET_PARENT_USAGE, parseLaneSetParentRequest } from "../src/lane-set-parent.ts";
import { LANE_START_USAGE, parseLaneStartArguments } from "../src/lane-start.ts";
import { LANE_STOP_USAGE, parseLaneStopRequest } from "../src/lane-stop.ts";
import { parsePullRequestMerge, PULL_REQUEST_MERGE_USAGE } from "../src/pull-request-merge.ts";
import { parseReviewPanelOptions, REVIEW_PANEL_USAGE } from "../src/review-panel/options.ts";
import { parseRepairOptions, REPAIR_USAGE } from "../src/review-panel/repair.ts";
import { parseTrackedWorkItemsCommand, TRACKED_WORK_ITEMS_USAGE } from "../src/tracked-work-items.ts";

const PLACEHOLDER_VALUES = new Map<string, string>([
  ["<path of that file>", "/tmp/ask.json"],
  ["<uuid>", "11111111-1111-4111-8111-111111111111"],
  ["<folder>", "/work/review"],
  ["<full commit>", "a".repeat(40)],
  ["<branch>", "main"],
  ["<remote>", "origin"],
  ["<ID>", "pr-12-aaaaaaaaaaaa"],
  ["<path>", "/tmp/payload.json"],
  ["<project folder>", "/work/repo"],
  ["<number>", "12"],
  ["<repository>", "owner/repo"],
  ["<head-sha>", "a".repeat(40)],
  ["<owner/name>", "owner/repo"],
  ["<repaired commit>", "b".repeat(40)],
  ["<model>", "claude-sonnet-5-6"],
  ["<new ID>", "repair-12-bbbbbbbbbbbb"],
  ["<item id>", "item-1"],
  ["<ticket key>", "ABC-123"],
  ["<name>", "worker"],
  ["<KEY>", "ABC-123"],
  ["<kind>", "claude"],
  ["<dir>", "/work/repo"],
  ["<file>", "/tmp/brief.md"],
  ["<effort>", "high"],
  ["<id>", "22222222-2222-4222-8222-222222222222"],
  ["<your name>", "lead"],
]);

const USAGE_BY_COMMAND = new Map<string, string>([
  ["ask post", ASK_USAGE],
  ["ask get", ASK_USAGE],
  ["director read", DIRECTOR_USAGE],
  ["director ack", DIRECTOR_USAGE],
  ["guide", GUIDE_USAGE],
  ["review-panel", REVIEW_PANEL_USAGE],
  ["review-panel record", REVIEW_PANEL_USAGE],
  ["review-repair", REPAIR_USAGE],
  ["pull-request merge", PULL_REQUEST_MERGE_USAGE],
  ["tracked-work list", TRACKED_WORK_ITEMS_USAGE],
  ["tracked-work show", TRACKED_WORK_ITEMS_USAGE],
  ["tracked-work may-start", TRACKED_WORK_ITEMS_USAGE],
  ["lane start", LANE_START_USAGE],
  ["lane set-parent", LANE_SET_PARENT_USAGE],
  ["lane stop", LANE_STOP_USAGE],
  ["agent send", AGENT_SEND_USAGE],
]);

function extractCairnCommands(text: string): string[] {
  const commands: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const cleaned = raw.trim().replace(/[.)`]+$/u, "");
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      commands.push(cleaned);
    }
  };
  for (const line of text.split("\n")) {
    const indented = /^\s{4,}(cairn .+)$/u.exec(line);
    if (indented !== null) {
      add(indented[1]!);
      continue;
    }
    for (const match of line.matchAll(/`(cairn [^`]+)`/gu)) add(match[1]!);
    const prose = /(?:Run:\s*|in the background:\s*|\()(cairn [^\n.)`]+)/gu;
    for (const match of line.matchAll(prose)) {
      const candidate = match[1]!.replace(/--help\b.*$/u, "--help");
      if (!line.includes(`\`${candidate}\``)) add(candidate);
    }
  }
  return commands;
}

function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  for (const match of command.matchAll(/"([^"]+)"|(<[^>]+>)|(\S+)/gu)) {
    tokens.push(match[1] ?? match[2] ?? match[3]!);
  }
  return tokens;
}

function commandKey(tokens: readonly string[]): string {
  const [, first, second] = tokens;
  if (first === undefined) return "";
  const twoWord = `${first} ${second ?? ""}`.trim();
  return USAGE_BY_COMMAND.has(twoWord) ? twoWord : first;
}

async function parseGuideCommand(
  key: string,
  command: string,
  resolved: readonly string[],
  parsedState: {
    laneStarts: ReturnType<typeof parseLaneStartArguments>[];
    directorCommands: string[];
    trackedWorkCommands: string[];
    setParentCount: number;
  },
): Promise<void> {
  if (key === "lane start") {
    const parsed = parseLaneStartArguments(resolved.slice(1));
    parsedState.laneStarts.push(parsed);
    assert.deepEqual([parsed.oneShot, parsed.parentName, parsed.nodeId], [false, undefined, undefined]);
    for (const kind of ["claude", "codex", "gemini"]) {
      const kindArgs = resolved.slice(1).map(token => token === "claude" ? kind : token);
      const kindParsed = parseLaneStartArguments(kindArgs);
      assert.equal(kindParsed.kind, kind, `${command} (${kind})`);
      assert.equal(kindParsed.orchestrator, parsed.orchestrator, `${command} (${kind})`);
    }
    return;
  }
  if (key === "lane set-parent") {
    assert.deepEqual(parseLaneSetParentRequest(resolved.slice(2)), { agent: "worker", parent: "lead", machine: undefined }, command);
    parsedState.setParentCount += 1;
  } else if (key === "director read" || key === "director ack") {
    const operation = await parseOperation(resolved.slice(1));
    const validated = directorInboxRequestSchema.safeParse({
      type: "director.inbox.request",
      requestId: "33333333-3333-4333-8333-333333333333",
      paneId: "w1:p1",
      operation,
    });
    assert.equal(validated.success, true, command);
    parsedState.directorCommands.push(key);
  } else if (key === "tracked-work list" || key === "tracked-work show" || key === "tracked-work may-start") {
    const parsed = parseTrackedWorkItemsCommand(resolved.slice(1));
    assert.ok(parsed !== undefined, command);
    if (key === "tracked-work show") assert.equal(parsed.verb === "show" && parsed.itemId, "item-1", command);
    if (key === "tracked-work may-start") assert.equal(parsed.verb === "may-start" && parsed.key, "ABC-123", command);
    parsedState.trackedWorkCommands.push(key);
  } else if (key === "lane stop") {
    assert.ok(parseLaneStopRequest(resolved.slice(2)) !== undefined, command);
  } else if (key === "pull-request merge") {
    assert.deepEqual(parsePullRequestMerge(resolved.slice(2)), {
      repository: "owner/repo", number: 12, headSha: "a".repeat(40), method: "squash", json: false,
    }, command);
  } else if (key === "agent send") {
    assert.ok(parseAgentSendCommand(resolved.slice(2)).file.length > 0, command);
  } else if (key === "guide") {
    assert.equal(runGuideCommand(resolved.slice(1), () => undefined, () => undefined), 0, command);
  } else if (key === "review-panel") {
    const parsed = parseReviewPanelOptions(resolved.slice(1));
    assert.ok(parsed === "help" || parsed.requestId.length >= 8, command);
  } else if (key === "review-repair") {
    const parsed = parseRepairOptions(resolved.slice(1));
    assert.ok(parsed !== "help" && parsed.pr === 12, command);
  }
}

async function verifyGuideCommand(
  guideName: string,
  command: string,
  parsedState: {
    laneStarts: ReturnType<typeof parseLaneStartArguments>[];
    directorCommands: string[];
    trackedWorkCommands: string[];
    setParentCount: number;
  },
): Promise<void> {
  const tokens = tokenizeCommand(command);
  assert.equal(tokens[0], "cairn", command);
  const key = commandKey(tokens);
  const usage = USAGE_BY_COMMAND.get(key);
  assert.ok(usage !== undefined, `unexpected command in ${guideName}: ${command}`);
  assert.ok(usage.includes(`cairn ${key}`), `usage missing "cairn ${key}" for ${command}`);
  for (const flag of tokens.filter(token => token.startsWith("--") && token !== "--help")) {
    assert.ok(usage.includes(flag), `usage for "${key}" missing flag ${flag} from ${guideName}: ${command}`);
  }
  const resolved = tokens.slice(1).map(token => PLACEHOLDER_VALUES.get(token) ?? token);
  assert.ok(resolved.every(token => !token.includes("<")), `unfilled placeholder in ${guideName}: ${resolved.join(" ")}`);
  await parseGuideCommand(key, command, resolved, parsedState);
}

void test("cairn guide prints the guide with version, lists the names, and refuses another name", () => {
  const run = (args: readonly string[], build?: string) => {
    const printed: string[] = [], warned: string[] = [];
    const code = runGuideCommand(args, line => printed.push(line), line => warned.push(line), build);
    return { code, printed: printed.join("\n"), warned: warned.join("\n") };
  };
  const build = processReleaseBuild();
  for (const guide of GUIDES) {
    assert.deepEqual(run([guide.name]), { code: 0, printed: guideWithVersion(guide, build).trimEnd(), warned: "" }, guide.name);
    assert.ok(run([]).printed.includes(`\n- ${guide.name}: `), guide.name);
  }
  const commit = "c".repeat(40);
  assert.ok(run(["orchestrator"], commit).printed.endsWith(`\n\nCairn version ${commit}`));
  assert.ok(run(["orchestrator"], "unknown").printed.endsWith("\n\nCairn version unknown"));
  assert.ok(run(["orchestrator"], "unreadable").printed.endsWith("\n\nCairn version unknown"));
  const unknown = run(["nothing"]);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.printed, "");
  assert.match(unknown.warned, /^Unknown guide/u);
});

void test("cairn guide reaches each guide through the command dispatch with the same version as --version", async context => {
  const saved = { argv: process.argv, exitCode: process.exitCode };
  context.after(() => { process.argv = saved.argv; process.exitCode = saved.exitCode; });
  let printed = "";
  const write = process.stdout.write.bind(process.stdout);
  // The test runner reports on stdout in buffers; the command writes strings.
  context.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => typeof chunk === "string" ? (printed += chunk, true) : write(chunk));
  process.argv = [process.execPath, "cairn", "--version"];
  await runCliEntry();
  const cliVersion = printed.trim().replace(/^cairn /u, "");
  for (const guide of GUIDES) {
    process.argv = [process.execPath, "cairn", "guide", guide.name];
    printed = "";
    await runCliEntry();
    assert.deepEqual([process.exitCode, printed], [0, guideWithVersion(guide, cliVersion)], guide.name);
  }
});

void test("every command and flag in every guide matches the real usage text and parser", async () => {
  const parsedState = {
    laneStarts: [] as ReturnType<typeof parseLaneStartArguments>[],
    directorCommands: [] as string[],
    trackedWorkCommands: [] as string[],
    setParentCount: 0,
  };
  const allUsage = [...USAGE_BY_COMMAND.values()].join("\n");
  for (const guide of GUIDES) {
    const commands = extractCairnCommands(guide.text);
    assert.ok(commands.length > 0, `${guide.name} should name at least one cairn command`);
    for (const command of commands) await verifyGuideCommand(guide.name, command, parsedState);
    for (const flagMatch of guide.text.matchAll(/`(--[a-z][a-z0-9-]*)`/gu)) {
      const flag = flagMatch[1]!;
      if (flag !== "--squash") assert.ok(allUsage.includes(flag), `flag ${flag} in ${guide.name} not found in CLI usage`);
    }
  }
  assert.equal(parsedState.laneStarts.length, 3, "orchestrator and director guides define all three lane start forms");
  assert.deepEqual(
    parsedState.laneStarts.map(start => [start.ticket, start.orchestrator]),
    [["ABC-123", undefined], [undefined, undefined], [undefined, true]],
  );
  assert.deepEqual(parsedState.directorCommands, ["director read", "director ack"]);
  assert.deepEqual(new Set(parsedState.trackedWorkCommands), new Set(["tracked-work list", "tracked-work show", "tracked-work may-start"]));
  assert.equal(parsedState.setParentCount, 1);
});
