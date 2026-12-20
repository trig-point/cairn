import assert from "node:assert/strict";
import { spawn as startProcess } from "node:child_process";
import { expect } from "@playwright/test";
import { test } from "../support/pr-fixtures.mts";
import { parseServerMessage, SIDECAR_WEBSOCKET_PATH } from "@cairn/contract";
import { PR_ORIGIN, encodeReply } from "../support/pr-network.mts";
import { forbidProcesses } from "../support/pr-process-guard.mts";

void test("PR spawn and chat render the prompted reply", async ({ spawn, agent }) => {
  await spawn.startLane("pr-machine", "pr-chat");
  await agent.showChat();
  await agent.sendPrompt("Reply with the PR marker");
  await agent.waitForChatText("PR prompted reply");
});

void test("PR terminal paints the selected lane output", async ({ spawn, agent }) => {
  await spawn.startLane("pr-machine", "pr-other-terminal");
  await spawn.startLane("pr-machine", "pr-terminal");
  await agent.showTerminal();
  await agent.waitForTerminalText("PR terminal output pane-2");
});

void test("PR kill removes the selected lane and preserves the other lane", async ({ spawn, agent, page }) => {
  await spawn.startLane("pr-machine", "pr-survivor");
  const survivor = agent.url();
  await spawn.startLane("pr-machine", "pr-kill");
  await agent.kill();
  await expect(page.locator('[data-agent-name="pr-kill"]')).toHaveCount(0);
  await agent.open(survivor, "pr-survivor");
  await agent.showChat();
  await agent.sendPrompt("Reply after kill");
  await agent.waitForChatText("PR prompted reply");
});

void test("PR corpus reads an MCP inbox arrival and promotes it into the library", async ({ network, corpus }) => {
  network.stageWrite();
  await corpus.openInbox();
  await corpus.read("PR document");
  await corpus.waitForBody("The mocked MCP write reached the corpus.");
  await corpus.promote();
  await corpus.waitForEmptyInbox();
  await corpus.openLibrary();
  await corpus.read("PR document");
  await corpus.waitForBody("The mocked MCP write reached the corpus.");
});

void test("PR mock replies reject a malformed contract frame", () => {
  const accepted = { type: "hello.ack" as const, requestId: "hello", protocolVersion: 1,
    protocolVersions: { min: 1, max: 1 }, ownerId: "pr-owner", capabilities: [] };
  assert.doesNotThrow(() => encodeReply(accepted));
  for (const [protects, invalid] of [
    ["protocol version", { ...accepted, protocolVersion: "invalid" }],
    ["owner identity", { ...accepted, ownerId: undefined }],
  ] as const) assert.throws(() => encodeReply(invalid as never), protects);
  assert.match(encodeReply({ type: "corpus.inbox.listing", requestId: "empty", entries: [] }), /"entries":\[\]/u);
});

void test("PR process guard records a refused product launcher even when caught", () => {
  const guard = forbidProcesses();
  try {
    assert.throws(() => startProcess("cairn-sidecar", [], { windowsHide: true }), /cannot start a process/u);
    assert.deepEqual(guard.attempts, ["PR browser tests cannot start a process: spawn cairn-sidecar"]);
  } finally { guard.restore(); }
});

void test("PR mock targets isolate replies and refuse unknown or killed lanes", async ({ spawn, page, agent }) => {
  await spawn.startLane("pr-machine", "pr-first");
  await spawn.startLane("pr-machine", "pr-second");
  const replies = await page.evaluate(async endpoint => {
    const socket = new WebSocket(endpoint);
    await new Promise<void>(resolve => socket.addEventListener("open", () => resolve(), { once: true }));
    let sequence = 0;
    const exchange = (frame: Record<string, unknown>): Promise<unknown> => new Promise(resolve => {
      const requestId = `target-${++sequence}`;
      const receive = (event: MessageEvent<string>): void => {
        const reply = JSON.parse(event.data) as { requestId?: string; type: string };
        if (reply.requestId !== requestId || reply.type === "pane.attached") return;
        socket.removeEventListener("message", receive);
        resolve(reply);
      };
      socket.addEventListener("message", receive);
      socket.send(JSON.stringify({ nodeId: "pr-machine", ...frame, requestId }));
    });
    const refuse = async ([protects, frame]: readonly [string, Record<string, unknown>]): Promise<{ protects: string; raw: unknown }> =>
      ({ protects, raw: await exchange(frame) });
    const prompt = { type: "session.prompt", sessionId: "session-2", epoch: 1, prompt: "Second lane only" };
    const transcript = { type: "transcript.read", sessionId: "session-1", vendor: "claude", direction: "before", limit: 50 };
    const attach = { type: "pane.attach", paneId: "pane-1", sessionId: "session-1" };
    try {
      return {
        prompted: await exchange(prompt),
        other: await exchange(transcript),
        own: await exchange({ ...transcript, sessionId: "session-2" }),
        terminal: await exchange(attach),
        refused: {
          prompt: await Promise.all(([
            ["unknown session", { ...prompt, sessionId: "missing" }],
            ["occurrence mismatch", { ...prompt, occurrenceId: "occurrence-1" }],
          ] as const).map(refuse)),
          transcript: await Promise.all(([
            ["unknown session", { ...transcript, sessionId: "missing" }],
          ] as const).map(refuse)),
          terminal: await Promise.all(([
            ["unknown pane", { ...attach, paneId: "missing" }],
            ["session mismatch", { ...attach, sessionId: "session-2" }],
            ["occurrence mismatch", { type: "pane.attach", paneId: "pane-1", occurrenceId: "occurrence-2" }],
            ["wrong machine", { ...attach, nodeId: "missing" }],
          ] as const).map(refuse)),
        },
        killed: await exchange({ type: "agent.kill", agentId: "lane-2", occurrenceId: "occurrence-2", sessionId: "session-2", paneId: "pane-2", epoch: 1 }),
        afterKill: {
          prompt: await exchange(prompt),
          transcript: await exchange({ ...transcript, sessionId: "session-2" }),
          terminal: await exchange({ ...attach, paneId: "pane-2", sessionId: "session-2" }),
        },
      };
    } finally { socket.close(); }
  }, `${PR_ORIGIN.replace("https:", "wss:")}${SIDECAR_WEBSOCKET_PATH}`);
  assert.equal(parseServerMessage(replies.prompted).type, ["prompt", "accepted"].join("."));
  const other = parseServerMessage(replies.other), own = parseServerMessage(replies.own);
  assert.ok(other.type === "transcript.page" && own.type === "transcript.page");
  assert.deepEqual(other.items, []);
  assert.equal(own.items[0]?.kind, "agent");
  assert.match(JSON.stringify(own.items), /PR prompted reply/u);
  const terminal = parseServerMessage(replies.terminal);
  assert.ok(terminal.type === "pane.snapshot");
  assert.match(Buffer.from(terminal.data, "base64").toString(), /PR terminal output/u);
  assert.equal(parseServerMessage(replies.killed).type, ["agent", "kill", "ack"].join("."));
  for (const operation of ["prompt", "transcript", "terminal"] as const) {
    for (const { protects, raw } of [...replies.refused[operation], { protects: "killed lane", raw: replies.afterKill[operation] }]) {
      const reply = parseServerMessage(raw);
      assert.ok(reply.type === "error", `${operation}: ${protects}: ${JSON.stringify(reply)}`);
      assert.equal(reply.code, "target-not-found");
    }
  }
  await spawn.startLane("pr-machine", "pr-replacement");
  assert.match(agent.url(), /session-3/u);
});
