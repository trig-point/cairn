#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { test } from "../support/fixtures.mts";
import { JOIN_ANSWER_CAPABILITY, JOIN_REQUESTS_CAPABILITY, OPERATOR_ASKS_PATH, type AgentStateMessage, type ClientMessage, type OperatorAskRequestMessage } from "@cairn/contract";
import { parseMachineCredential } from "@cairn/contract/fleet";
import { claudeSessionFile } from "../support/claude-session-file.mts";
import { PlaneClient } from "../support/client.mts";
import { overrideStandInScript, type JourneyHarness } from "../support/harness.mts";
import { WORK_CEILING_MS } from "../support/processes.mts";

const publicOrigin = `https://${randomUUID()}.invalid`;
const postTrigger = "Post the journey asks";
const askTitle = "Choose";
const askAgentReady = "Journey ask agent ready";
const askPostFailure = "Ask post failed:";
const readbackMarker = "Journey reply readback marker";
const answerText = "First reply line\nSecond reply line\n\nLast reply line";
const askSetupFile = "operator-asks-journey.json";
type AskSetup = { configHome: string; nodeId: string; publicOrigin: string; ids: string[] };

const firstMessage = "Journey hello A to B";
const replyMessage = "Journey reply B to A";
const startMessage = "Start two-way journey";
const replyTrigger = "Send the journey reply";
type Lane = AgentStateMessage & { nodeId: string; sessionId: string };
type Member = { home: string; environment: NodeJS.ProcessEnv; target: Lane };
type Scenario = { members: Member[] };
type MemberConfig = { daemon: { nodeId: string }; connector?: { uplink: { url: string; credentialPath: string } } };

function configPath(environment: NodeJS.ProcessEnv): string {
  assert.ok(environment.XDG_CONFIG_HOME !== undefined, "Member config must be isolated");
  return join(environment.XDG_CONFIG_HOME, "cairn", "config.json");
}

async function memberClient(environment: NodeJS.ProcessEnv, signal: AbortSignal): Promise<PlaneClient> {
  const config = JSON.parse(await readFile(configPath(environment), "utf8")) as MemberConfig;
  assert.ok(config.connector !== undefined, "Sending member must have a connector");
  const uplink = config.connector.uplink;
  const credential = parseMachineCredential(JSON.parse(await readFile(uplink.credentialPath, "utf8")));
  return new PlaneClient(uplink.url, signal, undefined, { laneSecret: credential.secret });
}

async function sendFromLane(member: Member, prompt: string, signal: AbortSignal): Promise<void> {
  const connection = await memberClient(member.environment, signal);
  const target = member.target;
  try {
    await connection.connect();
    connection.send({ type: "session.prompt", requestId: "member-message", nodeId: target.nodeId,
      sessionId: target.sessionId, occurrenceId: target.occurrenceId, epoch: 1, takeover: true, prompt });
    // A lane takeover send goes through the report route, which answers with the delivery receipt only.
    const reply = await connection.wait((message) => "requestId" in message && message.requestId === "member-message"
      && (message.type === "prompt.delivered" || message.type === "prompt.accepted" || message.type === "prompt.pending" || message.type === "error"), "Lane send did not settle");
    assert.equal(reply.type, "prompt.delivered", `Lane send failed: ${JSON.stringify(reply)}`);
  } finally { connection.close(); }
}

async function runStandIn(): Promise<void> {
  const signal = AbortSignal.timeout(WORK_CEILING_MS);
  const herdr = process.env.JOURNEY_HERDR;
  const pane = process.env.HERDR_PANE_ID;
  const claudeHome = process.env.CLAUDE_CONFIG_DIR;
  const sessionId = process.argv[process.argv.indexOf("--session-id") + 1];
  assert.ok(herdr !== undefined && pane !== undefined && claudeHome !== undefined && sessionId !== undefined);
  const directory = join(claudeHome, "projects", process.cwd().replaceAll("/", "-"));
  await mkdir(directory, { recursive: true });
  const transcript = join(directory, `${sessionId}.jsonl`);
  const writeStatus = claudeSessionFile(claudeHome, sessionId);
  const report = (state: "working" | "idle"): void => {
    writeStatus(state === "idle" ? "idle" : "busy");
    const result = spawnSync(herdr, ["pane", "report-agent", pane, "--source", "herdr:claude", "--agent", "claude",
      "--state", state, "--seq", String(Date.now()), "--agent-session-id", sessionId, "--agent-session-path", transcript],
    { env: process.env, windowsHide: true });
    assert.equal(result.status, 0, `Stand-in report failed: ${result.stderr.toString()}`);
  };
  const root = dirname(dirname(herdr));
  const askSetup = join(root, askSetupFile);
  const askJourney = existsSync(askSetup);
  const respond = async (text: string): Promise<void> => {
    await appendFile(transcript, `${JSON.stringify({ type: "assistant", uuid: randomUUID(), parentUuid: null,
      isSidechain: false, sessionId, timestamp: new Date().toISOString(),
      message: { id: randomUUID(), role: "assistant", content: [{ type: "text", text }] } })}\n`);
    console.log(`${text}\n${"\u2500".repeat(20)}\n\u276f${askJourney ? "\u00a0" : " "}\n${"\u2500".repeat(20)}\n\u23f5\u23f5 bypass permissions on`);
    report("idle");
  };
  report("working");
  if (askJourney) {
    process.stdin.setRawMode(true);
    process.stdout.write("\x1b[?2004h");
    await respond(askAgentReady);
    await readSubmittedPrompts(async (prompt) => {
      report("working");
      if (prompt.includes(postTrigger)) {
        try {
          await postJourneyAsks(root, JSON.parse(await readFile(askSetup, "utf8")) as AskSetup);
        } catch (error) {
          console.log(`${askPostFailure} ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        // Draw the whole pasted turn, including blank lines, as Claude does above its composer.
        console.log(`❯ ${prompt.replaceAll("\n", "\n  ")}`);
      }
      await respond(askAgentReady);
    });
    return;
  }
  await respond("Journey messenger ready");
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim().length === 0) continue;
    console.log(`RECEIVED ${line}`);
    report("working");
    console.log(`${"\u2500".repeat(20)}\n\u276f \n${"\u2500".repeat(20)}\n\u23f5\u23f5 bypass permissions on`);
    if (line.includes(startMessage) || line.includes(replyTrigger)) {
      const scenario = JSON.parse(await readFile(join(dirname(dirname(herdr)), "two-member.json"), "utf8")) as Scenario;
      const member = scenario.members.find((candidate) => candidate.home === process.env.HOME);
      assert.ok(member !== undefined, "Sending lane must belong to an isolated member");
      await sendFromLane(member, line.includes(startMessage) ? firstMessage : replyMessage, signal);
    }
    await respond("Journey message handled");
  }
}

async function requestSpawn(harness: JourneyHarness, client: PlaneClient, nodeId: string, requestId: string, name: string) {
  const workingDirectory = harness.workingDirectories.get(nodeId);
  assert.ok(workingDirectory !== undefined);
  const from = client.messages.length;
  client.send({ type: "agent.spawn", requestId, nodeId, name, kind: "claude", workingDirectory, parentAgentId: null });
  return client.wait((message) => "requestId" in message && message.requestId === requestId
    && message.type !== "agent.spawn.delivered" && client.messages.indexOf(message) >= from, `Lane on ${nodeId} did not start`);
}

async function spawnLane(harness: JourneyHarness, client: PlaneClient, nodeId: string, requestId: string, name: string): Promise<Lane> {
  const spawned = await requestSpawn(harness, client, nodeId, requestId, name);
  assert.equal(spawned.type, "agent.spawned", JSON.stringify(spawned));
  if (spawned.type !== "agent.spawned") throw new Error(`Lane on ${nodeId} did not start`);
  assert.equal(spawned.nodeId, nodeId);
  const state = await harness.client!.wait((message) => message.type === "agent.state" && message.nodeId === nodeId
    && message.paneId === spawned.paneId && message.state === "waiting" && message.sessionId !== null,
  `Lane on ${nodeId} did not become ready`);
  if (state.type !== "agent.state" || state.sessionId === null) throw new Error(`Lane on ${nodeId} has no session`);
  return { ...state, nodeId, sessionId: state.sessionId };
}

async function paneReceives(harness: JourneyHarness, lane: Lane, text: string, description: string): Promise<void> {
  const client = harness.client!;
  let attempt = 0;
  let lastText = "";
  try {
    while (true) {
      const requestId = `receipt-${lane.nodeId}-${++attempt}`;
      client.send({ type: "pane.recent.read", requestId, nodeId: lane.nodeId, paneId: lane.paneId });
      const reply = await client.wait((message) => "requestId" in message && message.requestId === requestId, description);
      assert.equal(reply.type, "pane.recent", JSON.stringify(reply));
      if (reply.type !== "pane.recent") throw new Error(description);
      assert.equal(reply.nodeId, lane.nodeId);
      assert.equal(reply.paneId, lane.paneId);
      lastText = reply.text;
      if (reply.text.includes(`RECEIVED ${text}`)) {
        console.log(`RECEIPT ${lane.nodeId} pane=${lane.paneId} text=${text}`);
        return;
      }
    }
  } catch (error) {
    // The pane text separates a line the stand-in never read from one it printed differently.
    throw new Error(`${description}; last pane text:\n${lastText.split("\n").slice(-30).join("\n")}`, { cause: error });
  }
}

async function rejectJoinAnswer(client: PlaneClient): Promise<void> {
  client.send({ type: "fleet.join.answer", requestId: "join-check", joinRequestId: "a".repeat(32), decision: "deny" });
  const refusal = await client.wait(message => "requestId" in message && message.requestId === "join-check", "Join answer did not settle");
  assert.ok(refusal.type === "error" && refusal.code === "unauthorized", JSON.stringify(refusal));
  assert.equal(refusal.message, "Operator sign-in required");
}

async function sendOverBrowserView(harness: JourneyHarness, orchestrator: PlaneClient, lane: Lane): Promise<void> {
  const holder = harness.client!;
  const target = { nodeId: lane.nodeId, sessionId: lane.sessionId };
  holder.send({ type: "lease.claim", requestId: "held-claim", ...target });
  const grant = await holder.wait(message => "requestId" in message && message.requestId === "held-claim", "Browser claim did not settle");
  assert.ok(grant.type === "lease.granted", JSON.stringify(grant));
  orchestrator.send({ type: "session.prompt", requestId: "held-prompt", ...target, occurrenceId: lane.occurrenceId,
    epoch: 1, takeover: true, prompt: "Held session control" });
  const delivery = await orchestrator.wait(message => (message.type === "prompt.delivered" || message.type === "error")
    && message.requestId === "held-prompt", "Held prompt did not settle");
  assert.equal(delivery.type, "prompt.delivered", JSON.stringify(delivery));
  await paneReceives(harness, lane, "Held session control", "Missing service prompt in the browser-held pane");
}

async function sendLegacyBrief(harness: JourneyHarness, legacy: PlaneClient, observer: PlaneClient, laneA: Lane, laneB: Lane): Promise<void> {
  const requestId = "lane-start-lease";
  const target = { nodeId: laneA.nodeId, sessionId: laneA.sessionId };
  legacy.send({ type: "lease.claim", requestId, ...target });
  const grant = await legacy.wait(message => (message.type === "lease.granted" || message.type === "lease.rejected" || message.type === "error")
    && message.requestId === requestId, "Legacy lease missing");
  assert.equal(grant.type, "lease.granted", JSON.stringify(grant));
  if (grant.type !== "lease.granted") throw new Error("Legacy lease missing");
  const notice = await observer.wait(message => message.type === grant.type && "sessionId" in message
    && message.nodeId === target.nodeId && message.sessionId === target.sessionId, "Legacy lease notification missing");
  assert.equal("requestId" in notice && notice.requestId, "lease-notification");
  const briefId = "lane-start-brief";
  legacy.send({ type: "session.prompt", requestId: briefId, ...target, epoch: grant.epoch, prompt: startMessage });
  const brief = await legacy.wait(message => (message.type === "prompt.accepted" || message.type === "prompt.pending" || message.type === "error")
    && message.requestId === briefId, "Legacy brief did not settle");
  assert.equal(brief.type, "prompt.accepted", JSON.stringify(brief));
  await paneReceives(harness, laneB, `${firstMessage} [from ${laneA.nodeId}]`, "Missing A-to-B message in member B's pane");
  const releaseId = "lane-start-release";
  legacy.send({ type: "lease.release", requestId: releaseId, ...target, epoch: grant.epoch });
  const released = await legacy.wait(message => (message.type === "lease.released" || message.type === "lease.rejected" || message.type === "error")
    && message.requestId === releaseId, "Legacy lease release missing");
  assert.equal(released.type, "lease.released", JSON.stringify(released));
  console.log("LEASE legacy brief used its own grant and released the epoch");
}

async function readSubmittedPrompts(receive: (prompt: string) => Promise<void>): Promise<void> {
  const pasteStart = "\x1b[200~";
  const submitted = "\x1b[201~\r";
  process.stdin.setEncoding("utf8");
  let pending = "";
  for await (const chunk of process.stdin) {
    pending += String(chunk);
    // Herdr sends bracketed paste and Enter separately, and either read can split a frame.
    for (let end = pending.indexOf(submitted); end !== -1; end = pending.indexOf(submitted)) {
      assert.ok(pending.startsWith(pasteStart), "Expected a bracketed paste in the journey pane");
      const prompt = pending.slice(pasteStart.length, end);
      pending = pending.slice(end + submitted.length);
      await receive(prompt);
    }
  }
}

async function postJourneyAsks(root: string, setup: AskSetup): Promise<void> {
  const body = join(root, "ask-body.txt");
  const command = join(root, "ask-command.txt");
  await writeFile(body, "Which option should this journey take?");
  await writeFile(command, "echo Journey command ran");
  for (const id of setup.ids) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../../cli/dist/bin.js", import.meta.url)),
      "ask", "post", "--id", id, "--crew", "journey", "--title", askTitle, "--body-file", body,
      "--command-file", command, "--machine", setup.nodeId, "--folder", process.cwd()], {
      env: { ...process.env, XDG_CONFIG_HOME: setup.configHome }, encoding: "utf8", windowsHide: true,
    });
    if (result.status !== 0) {
      throw new Error(result.stderr.trim() || result.error?.message || `cairn ask post exited ${result.status}`);
    }
    assert.equal(result.stdout.trim(), `${setup.publicOrigin}${OPERATOR_ASKS_PATH}/${id}`);
    console.log(`Posted ask ${id}`);
  }
}

async function exchange(client: PlaneClient, message: ClientMessage) {
  client.send(message);
  return await client.wait(reply => "requestId" in reply && reply.requestId === message.requestId,
    `Missing reply to ${message.type}`);
}

async function askRequest(client: PlaneClient, operation: OperatorAskRequestMessage["operation"]) {
  return exchange(client, { type: "operator.ask.request", requestId: randomUUID(), operation });
}

async function askDetail(client: PlaneClient, operation: OperatorAskRequestMessage["operation"]) {
  const reply = await askRequest(client, operation);
  assert.ok(reply.type === "operator.ask.result" && reply.result.kind === "detail", JSON.stringify(reply));
  return reply.result.ask;
}

async function settledAsk(client: PlaneClient, id: string) {
  for (;;) {
    const ask = await askDetail(client, { action: "get", id });
    if (ask.delivery !== "sending") return ask;
  }
}

async function paneText(client: PlaneClient, { nodeId, paneId }: Lane): Promise<string> {
  const reply = await exchange(client, { type: "pane.recent.read", requestId: randomUUID(), nodeId, paneId });
  assert.ok(reply.type === "pane.recent" && reply.nodeId === nodeId && reply.paneId === paneId, JSON.stringify(reply));
  return reply.text.replace(/^ {2}/gmu, "");
}

async function waitForPaneText(client: PlaneClient, lane: Lane, marker: string, reportPostFailure = false): Promise<string> {
  let lastText = "";
  try {
    for (;;) {
      lastText = await paneText(client, lane);
      if (reportPostFailure) {
        const failure = lastText.indexOf(askPostFailure);
        if (failure !== -1) throw new Error(lastText.slice(failure).split(`\n${askAgentReady}`, 1)[0]);
      }
      if (lastText.includes(marker)) return lastText;
    }
  } catch (error) {
    throw new Error(`Pane ${lane.nodeId}/${lane.paneId} did not show ${marker}:\n${lastText}`, { cause: error });
  }
}

async function readAfterMarker(client: PlaneClient, lane: Lane): Promise<string> {
  client.send({ type: "session.prompt", requestId: randomUUID(), nodeId: lane.nodeId, sessionId: lane.sessionId,
    occurrenceId: lane.occurrenceId, epoch: 1, takeover: true, prompt: readbackMarker });
  return waitForPaneText(client, lane, readbackMarker);
}

const askHeading = (id: string): string => `Operator answer to "${askTitle}" (ask ${id}):`;

function askTurns(text: string, id: string): string[] {
  const heading = askHeading(id);
  return text.split(`\n${heading}\n`).slice(1).map(afterHeading =>
    `${heading}\n${afterHeading.split(`\n${askAgentReady}`, 1)[0]}`);
}

async function refuseAskActions(client: PlaneClient, id: string, updatedAt: string, runRefusal: string) {
  const answer = await askRequest(client, { action: "answer", id, updatedAt, answer: answerText });
  assert.partialDeepStrictEqual(answer, { type: "error", code: "unauthorized", message: "Ask access denied" });
  const run = await exchange(client, { type: "operator.ask.run", requestId: randomUUID(), askId: id, runId: randomUUID(), updatedAt });
  assert.partialDeepStrictEqual(run, { type: "error", code: "unauthorized", message: runRefusal });
}

async function terminals(client: PlaneClient) {
  const reply = await exchange(client, { type: "terminal.list.subscribe", requestId: randomUUID() });
  assert.ok(reply.type === "terminal.list", JSON.stringify(reply));
  return reply.terminals;
}

if (process.argv.includes("--version")) {
  console.log("2.1.0 (Claude Code)");
} else if (process.env.HERDR_PANE_ID !== undefined && process.env.JOURNEY_HERDR !== undefined) {
  await runStandIn();
} else {
  test.use({ access: true, idleMembers: true, passphrase: "journey-fleet-passphrase" });
  void test("journey 6: lanes on members A and B receive each other's messages @regression", async ({ harness }) => {
    const plane = harness.plane!;
    await overrideStandInScript(harness.root, new URL(import.meta.url));
    const memberA = plane.members[0]!;
    const memberB = plane.members[1]!;
    const sender = harness.environments.find(environment => environment.HOME !== undefined && basename(environment.HOME).startsWith(`${memberA}-connector-`));
    assert.ok(sender !== undefined);
    assert.ok(harness.serviceAssertion !== undefined && harness.passphrase !== undefined);
    const capabilities = [JOIN_REQUESTS_CAPABILITY, JOIN_ANSWER_CAPABILITY];
    const browser = new PlaneClient(plane.address, harness.signal, undefined, { token: harness.passphrase, capabilities, browser: true });
    try {
      await browser.connect();
      await rejectJoinAnswer(browser);
      console.log("JOIN browser without operator sign-in refused");
    } finally { browser.close(); }
    const legacy = new PlaneClient(plane.address, harness.signal, harness.serviceAssertion, { token: harness.passphrase, capabilities });
    const machine = await memberClient(sender, harness.signal);
    try {
      await legacy.connect();
      await machine.connect();
      await rejectJoinAnswer(legacy);
      const laneA = await spawnLane(harness, legacy, memberA, "lane-start-spawn", `messenger-${memberA}`);
      console.log(`SPAWN legacy Access service and passphrase -> ${laneA.nodeId} pane=${laneA.paneId}`);
      const laneB = await spawnLane(harness, machine, memberB, "lane-start-spawn", `messenger-${memberB}`);
      console.log(`SPAWN ${memberA} machine credential -> ${laneB.nodeId} pane=${laneB.paneId}`);
      await sendOverBrowserView(harness, legacy, laneB);
      const reconnect = new PlaneClient(plane.address, harness.signal, harness.serviceAssertion, { token: harness.passphrase });
      const machineReconnect = await memberClient(sender, harness.signal);
      try {
        await Promise.all([reconnect.connect(), machineReconnect.connect()]);
        const duplicates = await Promise.all([
          requestSpawn(harness, reconnect, memberA, "lane-start-spawn", `messenger-${memberA}`),
          requestSpawn(harness, machineReconnect, memberB, "lane-start-spawn", `messenger-${memberB}`),
        ]);
        for (const duplicate of duplicates) {
          assert.equal(duplicate.type === "error" && duplicate.code, "agent-name-taken", JSON.stringify(duplicate));
        }
        console.log("SPAWN fresh /ws and /lane connections both received agent-name-taken");
      } finally { machineReconnect.close(); reconnect.close(); }
      const members: Member[] = [];
      for (const environment of harness.environments) {
        if (!existsSync(configPath(environment))) continue;
        const config = JSON.parse(await readFile(configPath(environment), "utf8")) as MemberConfig;
        if (config.connector === undefined) continue;
        const home = harness.daemonHomes.get(config.daemon.nodeId);
        assert.ok(home !== undefined);
        members.push({ home, environment, target: config.daemon.nodeId === memberA ? laneB : laneA });
      }
      assert.equal(members.length, 2, "Exactly two isolated connector environments must send");
      await writeFile(join(harness.root, "two-member.json"), JSON.stringify({ members }), { mode: 0o600 });
      await sendLegacyBrief(harness, legacy, machine, laneA, laneB);
      const client = harness.client!;
      client.send({ type: "session.prompt", requestId: "reply-exchange", nodeId: memberB,
        sessionId: laneB.sessionId, occurrenceId: laneB.occurrenceId, epoch: 1, takeover: true, prompt: replyTrigger });
      await paneReceives(harness, laneA, `${replyMessage} [from ${memberB}]`, "Missing B-to-A reply in member A's pane");
    } finally { machine.close(); legacy.close(); }
  });

  test.describe("operator ask delivery", () => {
    test.use({ access: true, passphrase: undefined, publicOrigin });
    void test("a signed-in operator reply reaches the posting pane once @regression", async ({ harness }) => {
      const { client: operator, plane, serviceAssertion } = harness;
      assert.ok(operator !== undefined && plane !== undefined && serviceAssertion !== undefined);
      assert.equal(harness.passphrase, undefined, "The service must use its assertion alone");
      const [nodeId, controlNode] = plane.members;
      assert.ok(nodeId !== undefined && controlNode !== undefined);
      const connector = harness.environments.find(env => basename(env.HOME ?? "").startsWith(`${nodeId}-connector-`));
      assert.ok(connector?.XDG_CONFIG_HOME !== undefined);
      const id = randomUUID();
      const goneId = randomUUID();
      await writeFile(join(harness.root, askSetupFile), JSON.stringify({
        configHome: connector.XDG_CONFIG_HOME, nodeId, publicOrigin, ids: [id, goneId],
      } satisfies AskSetup));
      await overrideStandInScript(harness.root, new URL(import.meta.url));
      const lane = await spawnLane(harness, operator, nodeId, "ask-lane", "asking-lane");
      const control = await spawnLane(harness, operator, controlNode, "ask-control", "control-lane");
      operator.send({ type: "session.prompt", requestId: "post-journey-asks", nodeId, sessionId: lane.sessionId,
        occurrenceId: lane.occurrenceId, epoch: 1, takeover: true, prompt: postTrigger });
      for (const askId of [id, goneId]) {
        await waitForPaneText(operator, lane, `Posted ask ${askId}`, true);
      }
      const open = await askDetail(operator, { action: "get", id });
      assert.equal(open.deliveryPane, lane.paneId);
      assert.equal(open.status, "open");
      assert.equal(open.command?.nodeId, nodeId);
      assert.deepEqual(await terminals(operator), []);
      const laneClient = await memberClient(connector, harness.signal);
      const service = new PlaneClient(plane.address, harness.signal, serviceAssertion, { origin: publicOrigin });
      try {
        await Promise.all([laneClient.connect(), service.connect()]);
        await refuseAskActions(laneClient, id, open.updatedAt, "A lane connection cannot send operator.ask.run");
        await refuseAskActions(service, id, open.updatedAt, "Operator sign-in required");
      } finally {
        laneClient.close();
        service.close();
      }
      const stillOpen = await askDetail(operator, { action: "get", id });
      assert.equal(stillOpen.status, "open");
      assert.equal(stillOpen.answer, null);
      assert.equal(stillOpen.run, undefined);
      assert.deepEqual(await terminals(operator), []);
      assert.ok(operator.messages.every(message => message.type !== "terminal.list" || message.terminals.length === 0),
        "A refused run opened a terminal");
      console.log("ASK lane and service refused for answer and run, ask open, terminal list empty");
      await askDetail(operator, { action: "answer", id, updatedAt: open.updatedAt, answer: answerText });
      const delivered = await settledAsk(operator, id);
      const [receivedText, controlText] = await Promise.all([readAfterMarker(operator, lane), readAfterMarker(operator, control)]);
      const turns = askTurns(receivedText, id);
      const expected = `${askHeading(id)}\n\n${answerText}`;
      assert.deepEqual(askTurns(controlText, id), [], `Control pane:\n${controlText}`);
      assert.ok(answerText.split("\n").filter(Boolean).every(line => !controlText.includes(line)), `Control pane:\n${controlText}`);
      console.log(`ASK receipt posting-pane=${lane.nodeId}/${lane.paneId} turns=${turns.length} control-pane=${control.nodeId}/${control.paneId} delivery=${delivered.delivery ?? "missing"}`);
      assert.deepEqual({ turns, delivery: delivered.delivery }, { turns: [expected], delivery: "delivered" },
        `Posting pane:\n${receivedText}`);
      assert.equal(delivered.status, "answered");
      assert.equal(delivered.answer, answerText);

      const gone = await askDetail(operator, { action: "get", id: goneId });
      assert.equal(gone.deliveryPane, lane.paneId);
      operator.send({ type: "agent.kill", requestId: "kill-asking-lane", nodeId, agentId: lane.agentId, paneId: lane.paneId,
        sessionId: lane.sessionId, occurrenceId: lane.occurrenceId, epoch: 1, takeover: true });
      await operator.wait(message => message.type === "agent.gone" && message.nodeId === nodeId
        && message.occurrenceId === lane.occurrenceId, "The asking lane did not leave");
      await askDetail(operator, { action: "answer", id: goneId, updatedAt: gone.updatedAt, answer: answerText });
      const undelivered = await settledAsk(operator, goneId);
      assert.equal(undelivered.delivery, "not-delivered");
      assert.equal(undelivered.deliveryReason, "Posting agent is gone");
    });
  });
}
