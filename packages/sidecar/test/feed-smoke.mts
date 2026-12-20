#!/usr/bin/env node

import { spawn } from "node:child_process";
import { QuestionIdentityTracker } from "../src/answer/index.ts";
import { HerdrDaemonClient } from "../src/daemon/index.ts";
import {
  FeedConsumer,
  HerdrQuestionPaneReader,
  HerdrSocketFeedSource,
  parseHerdrAgentListResponse,
  type AgentFeedMessage,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
  type RawAgentSnapshot,
  type RawFeedEvent,
} from "../src/feed/index.ts";

const LIVE_NODE_ID = "smoke-node";
const QUESTION_AGENT_NAME = "smoke-1507";
const QUESTION_READ_LINES = 80;
const HOST_PANE = process.env.CAIRN_SMOKE_HOST_PANE ?? process.env.HERDR_PANE_ID;
const AGENT_START_TIMEOUT_MS = "120000";
const QUESTION_WAIT_MS = 180_000;

class SmokeFeedSource implements DaemonFeedSource {
  public readonly nodeId: string;
  private eventListener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;

  public constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
    this.eventListener = listener;
    this.lifecycle = lifecycle;
    return () => {
      this.eventListener = undefined;
      this.lifecycle = undefined;
    };
  }

  public open(): void {
    this.requireLifecycle().open();
  }

  public emit(event: RawFeedEvent): void {
    const listener = this.eventListener;
    if (listener === undefined) {
      throw new Error(`${this.nodeId} has no feed listener`);
    }
    listener(event);
  }

  public close(reason: string): void {
    this.requireLifecycle().closed(reason);
  }

  private requireLifecycle(): FeedSourceLifecycle {
    if (this.lifecycle === undefined) {
      throw new Error(`${this.nodeId} has no feed lifecycle`);
    }
    return this.lifecycle;
  }
}

function smokeAgent(overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot {
  return {
    terminal_id: "terminal-smoke-a",
    agent_status: "idle",
    agent: "claude",
    interactive_ready: true,
    name: "smoke-agent-a",
    agent_session: {
      source: "herdr:claude",
      agent: "claude",
      kind: "id",
      value: "session-smoke-a",
    },
    pane_id: "pane-smoke-a",
    workspace_id: "workspace-smoke-a",
    ...overrides,
  };
}

function statusEvent(
  paneId: string,
  agentStatus: RawAgentSnapshot["agent_status"],
): RawFeedEvent {
  return {
    event: "pane.agent_status_changed",
    data: {
      pane_id: paneId,
      workspace_id: "workspace-smoke-a",
      agent_status: agentStatus,
    },
  };
}

function timestamp(): string {
  return new Date().toISOString();
}

function runHerdrAgentList(): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const childProcess = spawn("herdr", ["agent", "list"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let standardOutput = "";
    let standardError = "";
    childProcess.stdout.setEncoding("utf8");
    childProcess.stderr.setEncoding("utf8");
    childProcess.stdout.on("data", (chunk: string) => {
      standardOutput += chunk;
    });
    childProcess.stderr.on("data", (chunk: string) => {
      standardError += chunk;
    });
    childProcess.once("error", (error: Error) => reject(error));
    childProcess.once("close", (exitCode, signal) => {
      if (exitCode === 0 && signal === null) {
        resolve(standardOutput);
        return;
      }
      const detail = standardError.trim() || `signal ${signal ?? "unknown"}`;
      reject(new Error(`herdr agent list failed with exit code ${String(exitCode)}: ${detail}`));
    });
  });
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runScriptedSmoke(): void {
  const sourceA = new SmokeFeedSource("machine-a");
  const sourceB = new SmokeFeedSource("machine-b");
  const consumer = new FeedConsumer([sourceA, sourceB], { heartbeatSilenceMs: 1_000 });
  sourceA.open();
  sourceB.open();
  const subscription = consumer.subscribe((feedMessage) => {
    console.log(`${timestamp()} ${JSON.stringify(feedMessage)}`);
  });
  try {
    sourceA.emit({ event: "agent.list", agents: [smokeAgent()] });
    sourceA.emit(statusEvent("pane-smoke-a", "working"));
    sourceA.emit(statusEvent("pane-smoke-a", "blocked"));
    sourceB.close("scripted mid-run drop");
    console.log(`${timestamp()} final roster ${JSON.stringify(consumer.getRoster())}`);
  } finally {
    subscription();
    consumer.close();
  }
}

async function runLiveSnapshotSmoke(): Promise<void> {
  let standardOutput: string;
  try {
    standardOutput = await runHerdrAgentList();
  } catch (error: unknown) {
    console.log(`live snapshot: unavailable ${describeError(error)}`);
    return;
  }
  const parsedInput: unknown = JSON.parse(standardOutput);
  const agents = parseHerdrAgentListResponse(parsedInput);
  const source = new SmokeFeedSource("live-daemon");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 1_000 });
  source.open();
  source.emit({ event: "agent.list", agents });
  console.log(`${timestamp()} live snapshot: mapped roster count=${consumer.getRoster().length}`);
  consumer.close();
}

type CommandResult = Readonly<{
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  standardOutput: string;
  standardError: string;
}>;

function runHerdr(argumentsList: readonly string[]): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve, reject) => {
    const childProcess = spawn("herdr", argumentsList, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let standardOutput = "";
    let standardError = "";
    childProcess.stdout.setEncoding("utf8");
    childProcess.stderr.setEncoding("utf8");
    childProcess.stdout.on("data", (chunk: string) => {
      standardOutput += chunk;
    });
    childProcess.stderr.on("data", (chunk: string) => {
      standardError += chunk;
    });
    childProcess.once("error", reject);
    childProcess.once("close", (exitCode, signal) => {
      resolve({ exitCode, signal, standardOutput, standardError });
    });
  });
}

function requirePaneId(commandResult: CommandResult): string {
  const parsed: unknown = JSON.parse(commandResult.standardOutput);
  const paneId = findPaneId(parsed);
  if (paneId === undefined) {
    throw new Error(`pane split returned no pane id: ${commandResult.standardOutput}`);
  }
  return paneId;
}

function findPaneId(input: unknown): string | undefined {
  if (Array.isArray(input)) {
    for (const item of input) {
      const found = findPaneId(item);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }
  if (typeof input !== "object" || input === null) {
    return undefined;
  }
  const record = input as Record<string, unknown>;
  const paneId = record.pane_id;
  if (typeof paneId === "string" && paneId.length > 0) {
    return paneId;
  }
  for (const value of Object.values(record)) {
    const found = findPaneId(value);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function requireHostPane(): string {
  if (HOST_PANE === undefined || HOST_PANE.length === 0) {
    throw new Error("CAIRN_SMOKE_HOST_PANE or HERDR_PANE_ID is required to host the smoke pane");
  }
  return HOST_PANE;
}

/** A freshly split pane reports its shell as busy for a moment, so the start is retried until it takes. */
async function startAgentWhenShellIsReady(paneId: string): Promise<CommandResult> {
  let lastResult: CommandResult | undefined;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    lastResult = await runHerdr([
      "agent",
      "start",
      QUESTION_AGENT_NAME,
      "--kind",
      "claude",
      "--pane",
      paneId,
      "--timeout",
      AGENT_START_TIMEOUT_MS,
      "--",
      "--permission-mode",
      "default",
    ]);
    if (lastResult.exitCode === 0 || !lastResult.standardOutput.includes("agent_pane_busy")) {
      return lastResult;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (lastResult === undefined) {
    throw new Error("agent start was never attempted");
  }
  return lastResult;
}

function questionFrameFor(message: AgentFeedMessage, paneId: string): boolean {
  return message.message.type === "agent.state"
    && message.message.paneId === paneId
    && message.message.state === "question"
    && message.message.questionId !== null;
}

async function waitForFrame(
  frames: readonly AgentFeedMessage[],
  predicate: (message: AgentFeedMessage) => boolean,
  label: string,
  fromIndex = 0,
): Promise<AgentFeedMessage> {
  const deadline = Date.now() + QUESTION_WAIT_MS;
  for (;;) {
    // The live array is searched by offset rather than sliced: a snapshot taken here would never
    // contain the frame this call is waiting for.
    const match = frames.slice(fromIndex).find(predicate);
    if (match !== undefined) {
      return match;
    }
    if (Date.now() > deadline) {
      throw new Error(`${label} never arrived within ${String(QUESTION_WAIT_MS)}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * Parks a real Claude agent on a permission prompt and reports the question frame the feed
 * publishes for it, the measured cost of one pane read, and the frame that follows the dismissal.
 */
async function runLiveQuestionSmoke(): Promise<void> {
  const herdrSocketPath = process.env.HERDR_SOCKET_PATH;
  if (herdrSocketPath === undefined || herdrSocketPath.length === 0) {
    throw new Error("HERDR_SOCKET_PATH is required for the live question smoke");
  }
  const daemonClient = new HerdrDaemonClient({
    nodeId: LIVE_NODE_ID,
    stateFeedUrl: `unix://${herdrSocketPath}`,
    callDeadlineMs: 10_000,
    maxReplyFrameBytes: 1_048_576,
  });
  const source = new HerdrSocketFeedSource({
    nodeId: LIVE_NODE_ID,
    stateFeedUrl: `unix://${herdrSocketPath}`,
    heartbeatIntervalMs: 5_000,
    agentListTimeoutMs: 10_000,
    maxReconnectAttempts: 3,
    onConnectionGenerationChange: (generation) => daemonClient.setFeedGeneration(generation),
  });
  const paneReader = new HerdrQuestionPaneReader(daemonClient);
  const consumer = new FeedConsumer([source], {
    heartbeatSilenceMs: 30_000,
    question: {
      observer: new QuestionIdentityTracker(),
      reader: paneReader,
      paneReadLines: QUESTION_READ_LINES,
    },
  });
  const frames: AgentFeedMessage[] = [];
  const subscription = consumer.subscribe((message) => {
    frames.push(message);
    console.log(`${timestamp()} ${JSON.stringify(message)}`);
  });
  let paneId: string | undefined;
  try {
    const splitResult = await runHerdr([
      "pane",
      "split",
      requireHostPane(),
      "--direction",
      "down",
      "--no-focus",
    ]);
    paneId = requirePaneId(splitResult);
    console.log(`${timestamp()} live question smoke pane=${paneId}`);
    const startResult = await startAgentWhenShellIsReady(paneId);
    if (startResult.exitCode !== 0) {
      throw new Error(`agent start failed: ${startResult.standardError || startResult.standardOutput}`);
    }
    const promptResult = await runHerdr([
      "agent",
      "prompt",
      QUESTION_AGENT_NAME,
      "Using your Bash tool, run exactly: touch probe-file.txt && echo done",
    ]);
    if (promptResult.exitCode !== 0) {
      throw new Error(`agent prompt failed: ${promptResult.standardError || promptResult.standardOutput}`);
    }

    const startedAtNs = process.hrtime.bigint();
    const paneText = await paneReader.readPane(LIVE_NODE_ID, paneId, QUESTION_READ_LINES);
    const readDurationMs = Number(process.hrtime.bigint() - startedAtNs) / 1_000_000;
    console.log(
      `${timestamp()} pane.read duration_ms=${readDurationMs.toFixed(3)} bytes=${String(paneText.length)}`,
    );

    const observedPaneId = paneId;
    const questionFrame = await waitForFrame(
      frames,
      (message) => questionFrameFor(message, observedPaneId),
      "question frame",
    );
    console.log(`${timestamp()} QUESTION FRAME ${JSON.stringify(questionFrame)}`);
    const frameCountBeforeDismiss = frames.length;

    const dismissResult = await runHerdr(["agent", "send-keys", QUESTION_AGENT_NAME, "Escape"]);
    console.log(
      `${timestamp()} dismiss exitCode=${String(dismissResult.exitCode)} ${dismissResult.standardOutput.trim()}`,
    );
    // The oracle is the FIRST frame after the dismissal: the question is gone, so that frame
    // must already have dropped the id.
    const followingFrame = await waitForFrame(
      frames,
      (message) => message.message.type === "agent.state"
        && message.message.paneId === observedPaneId,
      "frame after the dismissal",
      frameCountBeforeDismiss,
    );
    console.log(`${timestamp()} FRAME AFTER DISMISS ${JSON.stringify(followingFrame)}`);
    if (followingFrame.message.type !== "agent.state") {
      throw new Error("the frame after the dismissal was not an agent.state");
    }
    if (followingFrame.message.state === "question" || followingFrame.message.questionId !== null) {
      throw new Error(
        `the dismissed question left ${followingFrame.message.state} with questionId ${String(followingFrame.message.questionId)}`,
      );
    }
  } finally {
    subscription();
    consumer.close();
    if (paneId !== undefined) {
      const closeResult = await runHerdr(["pane", "close", paneId]);
      console.log(`${timestamp()} pane close exitCode=${String(closeResult.exitCode)}`);
    }
  }
}

runScriptedSmoke();
await runLiveSnapshotSmoke();
if (process.env.CAIRN_SMOKE_QUESTION === "1") {
  await runLiveQuestionSmoke();
}
