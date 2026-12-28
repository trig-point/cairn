import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";

import { createPaneReaders } from "../src/agent-readings.ts";
import type { CodexAppServerClient } from "../src/transcript/codex/app-server.ts";
import { CodexPermissionModeReader } from "../src/live-permission-mode.ts";
import { maskedTurn, turnFromClaudeRecord, turnFromCodexRecord } from "../src/last-turn.ts";
import { claudePermissionModeReaderFromConfig } from "../src/transcript/claude/mapping.ts";
import { transcriptMask } from "../src/transcript/mask.ts";

// Records that Claude Code 2.1.358 and Codex 0.179.0 wrote while their connection was cut.
type Recorded = Readonly<Record<"refused" | "cutMidAnswer" | "completed" | "interrupted", readonly unknown[]>>;
const recorded = async (harness: string) =>
  JSON.parse(await readFile(new URL(`./fixtures/last-turn/${harness}.json`, import.meta.url), "utf8")) as Recorded;
const claude = await recorded("claude");
const codex = await recorded("codex");

type Listed = Readonly<{
  write: (records: readonly unknown[]) => Promise<void>;
  lastTurn: (status?: "idle" | "working") => Promise<RawAgentSnapshot["last_turn"]>;
  list: (status: "idle" | "working") => RawAgentSnapshot["last_turn"];
  beginWorking: () => void;
  settled: () => Promise<void>;
  writeText: (text: string) => Promise<void>;
  diagnostics: string[];
  readTurn: () => Promise<RawAgentSnapshot["last_turn"]>;
}>;

/** An agent on the host's own list: no Codex app server, so its file is found by the session ID. */
async function listedAgent(harness: "claude" | "codex", run: (agent: Listed) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "last-turn-"));
  const sessionId = "01a2bbb1-67f4-73c0-8444-0753d040dc56";
  const startedAt = new Date(Number.parseInt("01a2bbb167f4", 16));
  const folder = harness === "claude" ? join(root, "projects", "-work")
    : join(root, "sessions", String(startedAt.getFullYear()), String(startedAt.getMonth() + 1).padStart(2, "0"), String(startedAt.getDate()).padStart(2, "0"));
  const path = join(folder, harness === "claude" ? `${sessionId}.jsonl` : `rollout-x-${sessionId}.jsonl`);
  const diagnostics: string[] = [];
  const onDiagnostic = (message: string) => { diagnostics.push(message); };
  const transcript = { claudeHome: root, codexHome: root, inlineClipBytes: 1024 };
  const { livePermissionMode } = createPaneReaders({
    transcript, stateRoot: root, nodeId: "node", spawnRoot: undefined, agentRoutes: undefined,
    claudeReader: claudePermissionModeReaderFromConfig(transcript, root, onDiagnostic),
    claudeProcesses: undefined, openMask: undefined, codexServer: undefined, readProcessInfo: () => Promise.resolve({}), onDiagnostic,
  });
  const event: RawFeedEvent = { event: "agent.list", agents: [{ terminal_id: "terminal", pane_id: "pane", workspace_id: "workspace",
    agent_status: "idle", agent: harness, agent_session: { agent: harness, source: `herdr:${harness}`, kind: "id", value: sessionId } }] };
  const listedAs = (status: "idle" | "working"): RawFeedEvent => event.event !== "agent.list" ? event
    : { ...event, agents: event.agents.map((agent) => ({ ...agent, agent_status: status })) };
  const list = (status: "idle" | "working") => {
    const listed = livePermissionMode.apply(listedAs(status));
    assert.equal(listed.event, "agent.list");
    return listed.event === "agent.list" ? listed.agents[0]?.last_turn : undefined;
  };
  await mkdir(folder, { recursive: true });
  await writeFile(path, "");
  try {
    await run({
      diagnostics,
      readTurn: () => livePermissionMode.readTurn(harness, sessionId),
      writeText: (text) => appendFile(path, text),
      write: (records) => appendFile(path, records.map((record) => `${JSON.stringify(record)}\n`).join("")),
      list,
      beginWorking: () => {
        livePermissionMode.apply({ event: "pane.agent_status_changed", data: { pane_id: "pane", workspace_id: "workspace", agent_status: "working" } });
      },
      settled: () => livePermissionMode.settled(),
      lastTurn: async (status = "idle") => {
        list(status);
        await livePermissionMode.settled();
        const turn = list(status);
        await livePermissionMode.settled();
        return turn;
      },
    });
  } finally { await rm(root, { recursive: true, force: true }); }
}

for (const [harness, turns, code] of [["claude", claude, "server_error"], ["codex", codex, "other"]] as const) {
  void test(`a recorded ${harness} API error is listed as curable, and a clean turn takes it away`, async () => {
    await listedAgent(harness, async ({ write, lastTurn }) => {
      assert.equal(await lastTurn(), undefined);
      for (const failed of [turns.refused, turns.cutMidAnswer]) {
        await write(failed);
        const turn = await lastTurn();
        assert.equal(turn?.error?.code, code);
        assert.equal(turn.error.curable, true);
        await write(turns.completed);
        const clean = await lastTurn();
        assert.ok(clean);
        assert.equal(clean.error, undefined);
      }
    });
  });

  void test(`a ${harness} turn that began after an error leaves the last turn unknown`, async () => {
    await listedAgent(harness, async ({ write, lastTurn }) => {
      await write(turns.refused);
      assert.ok(await lastTurn());
      await write(turns.completed.slice(0, 1));
      assert.equal(await lastTurn(), undefined);
    });
  });

  void test(`an interrupted ${harness} turn is an end without an error`, async () => {
    await listedAgent(harness, async ({ write, lastTurn }) => {
      await write([...turns.refused, ...turns.interrupted]);
      const turn = await lastTurn();
      assert.ok(turn);
      assert.equal(turn.error, undefined);
    });
  });
}

const failedClaude = (error: string, text: string) => ({ type: "assistant", uuid: "record-1", timestamp: "2026-12-28T08:00:00.000Z",
  isApiErrorMessage: true, error, message: { model: "<synthetic>", content: [{ type: "text", text }] } });
const failedCodex = (info: unknown, message = "failed") => ({ type: "event_msg", timestamp: "2026-12-28T08:00:00.000Z",
  payload: { type: "task_complete", turn_id: "turn-1", error: { message, codex_error_info: info } } });

void test("a message in markup starts a turn after an error, and a local command's record does not", () => {
  const after = (content: string) => turnFromClaudeRecord({ type: "user", uuid: "record-2", timestamp: "2026-12-28T08:01:00.000Z", message: { content } });
  for (const content of ["<task-notification>\n<task-id>a</task-id>", "<pasted_content id=\"ab\">\ncontinue\n</pasted_content>",
    "<command-message>deploy</command-message>\n<command-name>/deploy</command-name>"]) {
    assert.equal(after(content), null, content);
  }
  for (const content of ["<command-name>/model</command-name>", "<local-command-stdout>ok</local-command-stdout>", "<bash-input>ls</bash-input>", "<bash-stdout></bash-stdout>"]) {
    assert.equal(after(content), undefined, content);
  }
});

void test("an unknown error code is kept as not curable and logged once by its name", async () => {
  await listedAgent("claude", async ({ write, lastTurn, diagnostics }) => {
    await write([failedClaude("brand_new_error", "API Error")]);
    assert.deepEqual((await lastTurn())?.error, { curable: false, code: "brand_new_error", message: "API Error" });
    await lastTurn();
    assert.equal(diagnostics.filter((line) => line.includes("brand_new_error")).length, 1);
  });
});

void test("only the fixed list of codes is curable", () => {
  const curable = (record: unknown) => turnFromCodexRecord(record)?.error?.curable;
  assert.equal(curable(failedCodex({ http_connection_failed: {} })), true);
  assert.equal(curable(failedCodex({ http_connection_failed: { http_status_code: 502 } })), true);
  assert.equal(curable(failedCodex({ http_connection_failed: { http_status_code: 401 } })), false);
  assert.equal(curable(failedCodex({ response_stream_disconnected: { http_status_code: null } })), true);
  const dropped = "stream disconnected before completion: ";
  assert.equal(curable(failedCodex("other", `${dropped}stream closed before response.completed`)), true);
  assert.equal(curable(failedCodex("other", `${dropped}Rate limit reached for the model. Please try again in 11s.`)), false);
  assert.equal(curable(failedCodex("other", "something else")), false);
  assert.equal(curable(failedCodex("usage_limit_exceeded", "stream disconnected")), false);
  assert.equal(turnFromClaudeRecord(failedClaude("rate_limit", "limit"))?.error?.curable, false);
});

void test("an error's text is masked before it is cut short", () => {
  const secret = "s3cret-value-of-this-machine";
  const turn = maskedTurn(turnFromClaudeRecord(failedClaude("server_error", `${"x".repeat(190)} ${secret}`)) ?? undefined, transcriptMask([secret]));
  assert.equal(turn?.error?.message.includes("s3cret"), false);
  assert.equal(turn?.error?.message.length, 200);
});

void test("an end with no usable ID or time is not known, never a clean turn", () => {
  const failed = failedClaude("server_error", "x");
  for (const broken of [{ ...failed, uuid: undefined }, { ...failed, timestamp: "soon" }]) {
    assert.equal(turnFromClaudeRecord(broken), undefined);
  }
});

void test("an agent shown working has no last turn until one is read while it rests", async () => {
  await listedAgent("claude", async ({ write, lastTurn, list }) => {
    await write(claude.refused);
    assert.ok(await lastTurn());
    assert.equal(list("working"), undefined);
    assert.equal(await lastTurn("working"), undefined);
    assert.equal(list("idle"), undefined);
    assert.ok(await lastTurn());
  });
});

void test("only Claude Code's own record of an interrupt ends a turn", () => {
  const turn = (text: string, fields: Record<string, unknown>) => turnFromClaudeRecord({ type: "user", uuid: "record-3",
    timestamp: "2026-12-28T08:02:00.000Z", message: { content: [{ type: "text", text }] }, ...fields });
  assert.equal(turn("[Request interrupted by user]", {}), null);
  assert.ok(turn("[Request interrupted by user]", { interruptedMessageId: "msg-1" }));
  assert.ok(turn("[Request interrupted by user for tool use]", { rowSource: "harness" }));
  assert.equal(turn("[Request interrupted by user for tool use]", {}), null);
});

void test("a prompt queued while the agent worked starts a turn", () => {
  assert.equal(turnFromClaudeRecord({ type: "attachment", attachment: { type: "queued_command", prompt: "continue" } }), null);
  assert.equal(turnFromClaudeRecord({ type: "attachment", attachment: { type: "file" } }), undefined);
});

for (const [harness, turns] of [["claude", claude], ["codex", codex]] as const) {
  void test(`a ${harness} line that cannot be read leaves the last turn unknown`, async () => {
    await listedAgent(harness, async ({ writeText, write, lastTurn }) => {
      await write(turns.refused);
      assert.ok(await lastTurn());
      await writeText("{not json\n");
      assert.equal(await lastTurn(), undefined);
    });
  });
}

void test("a turn that fits between two lists takes the old end away", async () => {
  await listedAgent("claude", async ({ write, lastTurn, list, beginWorking, settled }) => {
    await write(claude.refused);
    assert.ok(await lastTurn());
    beginWorking();
    assert.equal(list("idle"), undefined);
    await settled();
    assert.ok(list("idle"));
  });
});

void test("a read still open when a turn begins hands out nothing", async () => {
  await listedAgent("claude", async ({ write, list, beginWorking, settled }) => {
    await write(claude.refused);
    list("idle");
    beginWorking();
    await settled();
    assert.equal(list("idle"), undefined);
  });
});

void test("a failed turn says when the model or a tool last worked, in Claude's records and Codex's", async () => {
  const at = (minute: number) => `2026-12-28T07:0${minute}:00.000Z`;
  const records = {
    claude: [
      { type: "user", uuid: "u-1", timestamp: at(0), message: { content: "go" } },
      { type: "assistant", uuid: "a-1", timestamp: at(1), message: { id: "m-1", stop_reason: "tool_use", content: [] } },
      { type: "user", uuid: "u-2", timestamp: at(2), message: { content: [{ type: "tool_result" }] } },
      failedClaude("server_error", "500"),
    ],
    codex: [
      { type: "response_item", timestamp: at(1), payload: { type: "function_call" } },
      { type: "response_item", timestamp: at(2), payload: { type: "function_call_output" } },
      { type: "response_item", timestamp: at(3), payload: { type: "message", role: "user" } },
      failedCodex("other"),
    ],
  };
  for (const harness of ["claude", "codex"] as const) {
    await listedAgent(harness, async ({ write, lastTurn }) => {
      await write(records[harness]);
      assert.equal((await lastTurn())?.workedAt, at(2), harness);
    });
  }
  await listedAgent("claude", async ({ write, lastTurn }) => {
    await write([records.claude[1], { type: "assistant", uuid: "a-2", timestamp: at(3), message: { id: "m-2", stop_reason: "end_turn", content: [] } }]);
    assert.deepEqual(await lastTurn(), { id: "m-2", at: at(3) });
  });
});

void test("a retry's read sees a turn that began since the newest list", async () => {
  for (const [harness, turns] of [["claude", claude], ["codex", codex]] as const) {
    await listedAgent(harness, async ({ write, readTurn }) => {
      await write(turns.refused);
      assert.ok((await readTurn())?.error, harness);
      await write(turns.completed.slice(0, 1));
      assert.equal(await readTurn(), undefined, harness);
    });
  }
});

void test("overlapping reads of one Codex session follow its file one at a time", async () => {
  let asked = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const server = { call: async () => { asked += 1; await gate; return undefined; } };
  const reader = new CodexPermissionModeReader(server as unknown as CodexAppServerClient, tmpdir());
  const sessionId = "01a2bbb1-67f4-73c0-8444-0753d040dc56";
  const reads = [reader.readLive(sessionId), reader.readLive(sessionId)];
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(asked, 1);
  release();
  await Promise.all(reads);
  assert.equal(asked, 2);
});
