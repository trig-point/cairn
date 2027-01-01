import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { join } from "node:path";
import test, { after, mock } from "node:test";
import type { AgentTicketSetMessage, ClientMessage, ErrorMessage, ServerMessage } from "@cairn/contract";
import { CAIRN_COMMANDS } from "@cairn/contract/command-help";
import { LANE_SET_TICKET_USAGE, runLaneSetTicketCommand } from "../src/lane-set-ticket.ts";
import { agent, fakePlane, feed, HERE, ROSTER, THERE, under, type Script } from "./fake-lane-plane.mts";

// The approval check runs the tooling under the account's home, so the tests give it a home of their own.
const home = await mkdtemp(join(os.tmpdir(), "lane-set-ticket-"));
const account = os.userInfo();
const userInfo = mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
syncBuiltinESMExports();
after(async () => { userInfo.mock.restore(); syncBuiltinESMExports(); await rm(home, { recursive: true, force: true }); });
const tooling = join(home, "Developer", "agent-config", "codex", "cairn-tooling");
const asked = join(home, "asked.json");

async function installChecker(): Promise<void> {
  await mkdir(tooling, { recursive: true });
  await writeFile(join(tooling, "lane-ticket-check.mts"), "");
  await writeFile(join(tooling, "run.mts"), `import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(asked)}, JSON.stringify(process.argv.slice(2)));
    const ticket = process.argv.at(-1);
    if (ticket === "CAI-9") { process.stderr.write("CAI-9 is not approved for a lane\\n"); process.exitCode = 1; }
    else process.stdout.write(ticket + " approved\\n");`);
}

type Answer = (message: AgentTicketSetMessage) => ServerMessage | "close";
const outcome = (value: "updated" | "not-lane" | "unbound" | "unsupported"): Answer => ({ requestId, nodeId, agentId, occurrenceId }) =>
  ({ type: "agent.ticket.set.result", requestId, nodeId, agentId, occurrenceId, outcome: value });
const failure = (code: ErrorMessage["code"]): Answer => ({ requestId }) => ({ type: "error", requestId, code, message: "The lane has changed" });

async function run(args: readonly string[], environment: NodeJS.ProcessEnv = {}, script: Script = {}, answer: Answer = outcome("updated")) {
  const fake = fakePlane(script, message => message.type === "agent.ticket.set" ? [answer(message)] : []);
  const printed: string[] = [];
  const warned: string[] = [];
  const progress: string[] = [];
  let connects = 0;
  await rm(asked, { force: true });
  const code = await runLaneSetTicketCommand(args, { print: line => printed.push(line), warn: line => warned.push(line), environment,
    progress: { write: text => { progress.push(text); }, isTerminal: false },
    connect: () => { connects += 1; return Promise.resolve({ plane: fake.plane, nodeId: HERE }); } });
  const check = await readFile(asked, "utf8").then(text => JSON.parse(text) as string[], () => "not asked");
  const sent = fake.sent.filter((message: ClientMessage) => message.type === "agent.ticket.set");
  return { code, printed, warned, progress, connects, check, sent };
}
const inPane = (name: string) => ({ HERDR_PANE_ID: `${name}-pane` });

void test("the command reference excludes lanes that the ticket command refuses", async () => {
  const result = await run(["build-1", "ABC-123"], { CAIRN_AGENT_KIND: "lane" });
  assert.equal(result.code, 1);
  assert.match(result.warned.join("\n"), /lanes do not change tickets/u);
  assert.deepEqual(CAIRN_COMMANDS.get("lane set-ticket")?.[2], ["operator", "director", "orchestrator"]);
});

void test("a ticket change is refused before connecting for bad usage, a lane as caller, a missing checker and an unapproved ticket", async () => {
  for (const args of [[], ["build-1"], ["build-1", "cai-2"], ["bad name", "CAI-2"], ["build-1", "CAI-2", "CAI-3"], ["build-1", "CAI-2", "--machine", ""]]) {
    const usage = await run(args);
    assert.deepEqual([usage.code, usage.connects, usage.check], [2, 0, "not asked"], JSON.stringify(args));
  }
  const help = await run(["--help"], { CAIRN_AGENT_KIND: "lane" });
  assert.deepEqual([help.code, help.connects, help.printed, help.warned], [0, 0, [LANE_SET_TICKET_USAGE], []]);
  const unchecked = await run(["build-1", "CAI-2"]);
  assert.deepEqual([unchecked.code, unchecked.check, unchecked.warned], [0, "not asked", []]);
  await mkdir(tooling, { recursive: true });
  const missing = await run(["build-1", "CAI-2"]);
  assert.deepEqual([missing.code, missing.connects, missing.warned], [1, 0, ["cairn: lane check: Update agent-config to install lane-ticket-check.mts"]]);
  await installChecker();
  const lane = await run(["build-1", "CAI-2"], { CAIRN_AGENT_KIND: "lane" });
  assert.deepEqual([lane.code, lane.connects, lane.check, lane.warned], [1, 0, "not asked", ["cairn: set-ticket refused: lanes do not change tickets"]]);
  const unapproved = await run(["build-1", "CAI-9"]);
  assert.deepEqual([unapproved.code, unapproved.connects, unapproved.warned], [1, 0, ["cairn: lane check: CAI-9 is not approved for a lane"]]);
});

void test("an approved ticket is set on a lane of this machine or another by its parent, the director or the operator", async () => {
  await installChecker();
  for (const [lane, nodeId, environment] of [["build-1", HERE, {}], ["build-1", HERE, inPane("crew-orch")], ["review-1", THERE, inPane("crew-orch")],
    ["build-1", HERE, { ...inPane("crew-orch"), CAIRN_AGENT_KIND: "lane" }],
    ["review-1", THERE, inPane("cairn-director")]] as const) {
    const roster = ROSTER.map(entry => entry.name === "cairn-director" ? { ...entry, nodeId: HERE } : entry);
    const changed = await run([lane, "CAI-2"], environment, { roster });
    assert.deepEqual([changed.code, changed.warned, changed.printed], [0, [], [`${lane} on ${nodeId} now on CAI-2`]]);
    assert.deepEqual(changed.check, ["lane-ticket-check.mts", "--ticket", "CAI-2"]);
    assert.deepEqual(changed.sent.map(message => ({ ...message, requestId: "" })), [{ type: "agent.ticket.set", requestId: "", nodeId, agentId: `${lane}-agent`,
      occurrenceId: `${lane}-occurrence`, ticket: "CAI-2" }]);
    assert.match(changed.progress.join(""), /checking CAI-2 \(0s\)[\s\S]*setting CAI-2 \(0s\)/u);
  }
});

void test("another crew's orchestrator, a lane that is a parent, and a name that may be elsewhere change nothing", async () => {
  await installChecker();
  const roster = [...ROSTER, agent("sub-lane", HERE, "lane", under("fresh-lane", HERE)), agent("build-1", THERE, "lane", under("crew-orch", HERE)),
    agent("fix-director", HERE, "lane", under("other-orch", HERE))];
  const pending = { ...feed(THERE, "feed-available"), rosterComplete: false };
  for (const [lane, environment, script, code, line] of [
    ["review-1", inPane("other-orch"), {}, 1, "set-ticket refused: other-orch is not review-1's parent (crew-orch), the director, or the operator"],
    ["review-1", inPane("fix-director"), { roster }, 1, "set-ticket refused: fix-director is not review-1's parent (crew-orch), the director, or the operator"],
    ["sub-lane", inPane("fresh-lane"), { roster }, 1, "set-ticket refused: lanes do not change tickets"],
    ["sub-lane", { ...inPane("fresh-lane"), CAIRN_AGENT_KIND: "orchestrator" }, { roster }, 1, "set-ticket refused: lanes do not change tickets"],
    ["build-1", { HERDR_PANE_ID: "w9:p9", CAIRN_AGENT_KIND: "lane" }, {}, 1, "set-ticket refused: lanes do not change tickets"],
    ["other-orch", {}, {}, 1, "set-ticket refused: other-orch is an orchestrator, not a lane"],
    ["other-orch", inPane("cairn-director"), {}, 1, "set-ticket refused: other-orch is an orchestrator, not a lane"],
    ["build-1", {}, { roster }, 1, "build-1 is on several machines; add --machine"],
    ["build-1", {}, { feeds: [feed(HERE, "feed-available"), pending] }, 5, "machine-b's agent list has not arrived; retry"],
    ["build-1", {}, { feeds: [feed(HERE, "feed-available"), feed(THERE, "feed-unavailable")] }, 5, "machine-b is offline; add --machine to change a lane elsewhere"],
  ] as const) {
    const refused = await run([lane, "CAI-2"], environment, script);
    assert.deepEqual([refused.code, refused.warned, refused.sent], [code, [`cairn: ${line}`], []], line);
  }
});

void test("each answer of the plane has its own words and exit code, and a lost answer says the ticket may be saved", async () => {
  await installChecker();
  const lost: Answer = () => "close";
  const maybe = "cairn: build-1 on machine-a: CAI-2 may be saved; check the lane in Tracked work";
  for (const [answer, code, warned] of [
    [outcome("not-lane"), 1, ["cairn: set-ticket refused: build-1 is not a lane"]],
    [outcome("unbound"), 1, ["cairn: set-ticket refused: build-1 has no Cairn agent ID"]],
    [outcome("unsupported"), 1, ["cairn: set-ticket refused: machine-a cannot change a lane's ticket"]],
    [failure("target-not-found"), 1, ["cairn: set-ticket refused (target-not-found): The lane has changed"]],
    [failure("machine-not-connected"), 5, ["cairn: machine-a is offline (machine-not-connected)"]],
    [failure("delivery-unconfirmed"), 4, [maybe]],
    [lost, 4, ["cairn: plane connection closed", maybe]],
  ] as const) {
    const result = await run(["build-1", "CAI-2"], {}, {}, answer);
    assert.deepEqual([result.code, result.warned, result.printed], [code, warned, []]);
  }
});
