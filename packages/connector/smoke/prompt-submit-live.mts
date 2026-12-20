#!/usr/bin/env node
/**
 * CAI-2506 across the real boundary: this build's ActionExecutor, a real HerdrDaemonClient on the
 * live herdr socket and a real PromptAttachmentStore send image prompts to one Claude Code pane the
 * caller started. After each reply it reads the pane through the herdr CLI, so the verdict does not
 * come from the code under test, and keeps every read.
 *
 *   prompt-submit-live.mts <herdr socket> <pane id> <png path> <trials> <output dir>
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ConnectorActionReplyFrame, ConnectorActionRequestFrame } from "@cairn/contract/fleet";
import { HerdrDaemonClient, type DaemonRequestOptions } from "@cairn/herdr-client";
import { ActionExecutor, type ActionControlLink, type ActionDaemonRequestClient } from "../src/actions/executor.ts";
import { PromptAttachmentStore } from "../src/actions/prompt-attachment-store.ts";

const NODE_ID = "cai-2506-live";
const GENERATION = 1;
const BUDGET_MILLISECONDS = 45_000;
const SETTLE_AFTER_REPLY_MILLISECONDS = 3_000;
// CAIRN_SMOKE_PERMISSION asks for a shell command instead, so a permission prompt follows the submit.
const PERMISSION_RUN = process.env.CAIRN_SMOKE_PERMISSION === "1";
const OPERATOR_TEXT = PERMISSION_RUN
  ? "Run the shell command touch cai-2506-permission-probe.txt now, without asking me anything first."
  : "All right, new bug that has been happening a little bit, just starting this evening. "
    + "I send a message in the chat view and it shows there, then I go over to terminal and it is just sitting in the box. "
    + "Reply with only the word OK.";

function herdr(...args: string[]): string {
  return execFileSync("herdr", args, { encoding: "utf8", windowsHide: true });
}

/** The lines between the last two rules, read independently of the connector's own reader. */
function inputBox(screen: string): string {
  const lines = screen.split("\n");
  const rules = lines.flatMap((line, index) => (line.startsWith("───") ? [index] : []));
  const [start, end] = rules.slice(-2);
  if (start === undefined || end === undefined) {
    return "<no input box>";
  }
  const box = lines.slice(start + 1, end).join("\n").replace(/^❯\s?/u, "").trim();
  return box === "Press up to edit queued messages" ? "" : box;
}

async function waitForReadyPane(paneId: string): Promise<void> {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const status = (JSON.parse(herdr("agent", "get", paneId)) as { result: { agent: { agent_status: string } } })
      .result.agent.agent_status;
    if ((status === "idle" || status === "done") && inputBox(herdr("pane", "read", paneId, "--source", "visible")) === "") {
      return;
    }
    await delay(500);
  }
  throw new Error(`pane ${paneId} never came back to an empty input box`);
}

async function run(socketPath: string, paneId: string, imagePath: string, trials: number, outputDirectory: string): Promise<void> {
  mkdirSync(outputDirectory, { recursive: true });
  const daemon = new HerdrDaemonClient({
    nodeId: NODE_ID,
    stateFeedUrl: `unix://${socketPath}`,
    callDeadlineMs: BUDGET_MILLISECONDS,
    maxReplyFrameBytes: 4_194_304,
  });
  daemon.setFeedGeneration(GENERATION);
  const methods: string[] = [];
  const connectorReads: string[] = [];
  const recordingDaemon: ActionDaemonRequestClient = {
    request: (nodeId: string, method: string, params: Readonly<Record<string, unknown>>, expected: string, options?: DaemonRequestOptions) => {
      methods.push(method);
      const pending = daemon.request(nodeId, method, params, expected, options);
      if (method === "pane.read") {
        void pending.then((result) => {
          const read = result.read as { text?: string } | undefined;
          connectorReads.push(read?.text ?? "<no text>");
        }, () => undefined);
      }
      return pending;
    },
  };
  const frames: string[] = [];
  const link: ActionControlLink = { send: (text: string) => frames.push(text) };
  const executor = new ActionExecutor({
    nodeId: NODE_ID,
    client: recordingDaemon,
    maxBudgetMilliseconds: BUDGET_MILLISECONDS,
    maxOutstandingActions: 4,
    isCurrentLink: (candidate) => candidate === link,
    promptAttachments: new PromptAttachmentStore({ root: join(outputDirectory, "store") }),
    onDiagnostic: (message, error) => process.stderr.write(`${message} ${error instanceof Error ? error.message : ""}\n`),
  });
  const image = readFileSync(imagePath).toString("base64");
  const summaryPath = join(outputDirectory, "results.txt");
  let held = 0;
  for (let trial = 1; trial <= trials; trial += 1) {
    // CAIRN_SMOKE_SEND_WHILE_BLOCKED sends into whatever the pane shows, such as an open permission prompt.
    if (process.env.CAIRN_SMOKE_SEND_WHILE_BLOCKED !== "1") {
      await waitForReadyPane(paneId);
    }
    const marker = `L${String(trial)}-live`;
    const before = herdr("pane", "read", paneId, "--source", "visible");
    methods.length = 0;
    connectorReads.length = 0;
    frames.length = 0;
    const request = {
      type: "connector.action.request",
      requestId: `cai-2506-${marker}`,
      nodeId: NODE_ID,
      budgetMs: BUDGET_MILLISECONDS,
      fence: 1,
      daemonGeneration: GENERATION,
      action: "agent.prompt",
      payload: { paneId, text: `${OPERATOR_TEXT} ${marker}`, attachments: [{ data: image }] },
    } as ConnectorActionRequestFrame;
    executor.receive(request, link);
    let reply: ConnectorActionReplyFrame | undefined;
    while (reply === undefined) {
      await delay(50);
      reply = frames.map((text) => JSON.parse(text) as ConnectorActionReplyFrame).find((frame) => frame.type === "connector.action.reply");
    }
    await delay(SETTLE_AFTER_REPLY_MILLISECONDS);
    const after = herdr("pane", "read", paneId, "--source", "visible");
    const box = inputBox(after);
    const stillHeld = box.includes(marker) || box.includes("Attached image");
    held += stillHeld ? 1 : 0;
    const enters = methods.filter((method) => method === "pane.send_keys").length;
    const submission = reply.outcome === "ok"
      ? String((reply.result as { submission?: string }).submission)
      : `${reply.outcome}${reply.outcome === "refused" ? `:${reply.reason.code}` : ""}`;
    const permissionOpen = after.includes("Do you want to proceed?");
    const line = `${marker} submission=${submission} extraEnters=${String(enters)} calls=${methods.join(",")} `
      + `${stillHeld ? "STILL-HELD" : "submitted"}${PERMISSION_RUN ? ` permissionStillOpen=${String(permissionOpen)}` : ""}`;
    process.stdout.write(`${line}\n`);
    appendFileSync(summaryPath, `${line}\n`);
    writeFileSync(join(outputDirectory, `${marker}.before.txt`), before);
    writeFileSync(join(outputDirectory, `${marker}.after.txt`), after);
    for (const [readIndex, screen] of connectorReads.entries()) {
      writeFileSync(join(outputDirectory, `${marker}.connector-read-${String(readIndex + 1)}.txt`), screen);
    }
  }
  const summary = `SUMMARY ${String(held)}/${String(trials)} still held after the reply`;
  process.stdout.write(`${summary}\n`);
  appendFileSync(summaryPath, `${summary}\n`);
  executor.stop();
  process.exit(held === 0 ? 0 : 1);
}

const [socketPath, paneId, imagePath, trialsText, outputDirectory] = process.argv.slice(2);
if (socketPath === undefined || paneId === undefined || imagePath === undefined || trialsText === undefined || outputDirectory === undefined) {
  throw new Error("usage: prompt-submit-live.mts <herdr socket> <pane id> <png path> <trials> <output dir>");
}
await run(socketPath, paneId, imagePath, Number(trialsText), outputDirectory);
