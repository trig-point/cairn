import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { HerdrDaemonClient } from "../src/daemon/index.ts";
import {
  HerdrQuestionPaneReader,
  parseHerdrAgentListResponse,
} from "../src/feed/index.ts";

type DaemonRequest = Readonly<{
  nodeId: string;
  method: string;
  params: Readonly<Record<string, unknown>>;
  expectedResultType: string;
}>;

/**
 * Answers one scripted daemon reply. The real client is omitted because the reader's contract
 * is what it sends and accepts, both visible here.
 */
class FakeDaemonClient {
  public readonly requests: DaemonRequest[] = [];
  private readonly reply: unknown;

  public constructor(reply: unknown) {
    this.reply = reply;
  }

  public async request(
    nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    expectedResultType: string,
  ): Promise<Record<string, unknown>> {
    this.requests.push({ nodeId, method, params, expectedResultType });
    return await Promise.resolve(this.reply as Record<string, unknown>);
  }
}

function readerFor(reply: unknown): { reader: HerdrQuestionPaneReader; client: FakeDaemonClient } {
  const client = new FakeDaemonClient(reply);
  return {
    reader: new HerdrQuestionPaneReader(client as unknown as HerdrDaemonClient),
    client,
  };
}

void test("the pane reader asks the daemon for the visible viewport as text", async () => {
  const { reader, client } = readerFor({ type: "pane_read", read: { text: "screen rows" } });

  const paneText = await reader.readPane("node-a", "pane-a", 80);

  assert.equal(paneText, "screen rows");
  assert.equal(client.requests.length, 1);
  assert.deepEqual(client.requests[0], {
    nodeId: "node-a",
    method: "pane.read",
    // Test contract corrected because: the read asks for ansi so Codex's syntax highlighting
    // reaches the parser, which separates a rendered code line from a question (CAI-1881).
    params: { pane_id: "pane-a", source: "visible", lines: 80, format: "ansi" },
    expectedResultType: "pane_read",
  });
});

function agentListReply(stateChangeSeq: unknown, field: "state_change_seq" | "completion_seq" = "state_change_seq"): unknown {
  const agent = {
    terminal_id: "terminal-a",
    agent_status: "blocked",
    agent: "claude",
    pane_id: "pane-a",
    workspace_id: "workspace-a",
    name: "agent-a",
    ...(stateChangeSeq === undefined ? {} : { [field]: stateChangeSeq }),
  };
  return { result: { type: "agent_list", agents: [agent] } };
}

const ACCEPTED_SEQUENCES: readonly Readonly<{ name: string; value: unknown; parsed: number | undefined }>[] = [
  { name: "a positive count", value: 7, parsed: 7 },
  { name: "zero", value: 0, parsed: 0 },
  { name: "an absent field", value: undefined, parsed: undefined },
  { name: "an explicit null", value: null, parsed: undefined },
];

for (const field of ["state_change_seq", "completion_seq"] as const) {
  for (const acceptedSequence of ACCEPTED_SEQUENCES) {
    void test(`the agent list parser accepts ${acceptedSequence.name} as ${field}`, () => {
      const agents = parseHerdrAgentListResponse(agentListReply(acceptedSequence.value, field));

      assert.equal(agents.length, 1);
      assert.equal(agents[0]?.[field], acceptedSequence.parsed);
      assert.equal(agents[0] !== undefined && field in agents[0], acceptedSequence.parsed !== undefined);
    });
  }
}
