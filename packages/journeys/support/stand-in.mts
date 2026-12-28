#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { mkdir, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { claudeSessionFile, type ClaudeStatus } from "./claude-session-file.mts";
import { requestGatewayModel } from "./gateway.mts";
import { gatewayPrompt, gatewayReply } from "./gateway-request.mts";
import { WORK_CEILING_MS } from "./processes.mts";
import { MANAGED_CODEX_VERSION } from "@cairn/contract/fleet";

const codex = process.env.JOURNEY_GATEWAY_CODEX === "1";
const kind = codex ? "codex" : "claude";
if (process.argv.includes("--version")) {
  // A Codex lane start refuses any version but the release pin, so the stand-in reports the pin itself.
  console.log(codex ? `codex-cli ${MANAGED_CODEX_VERSION}` : "2.1.0 (Claude Code)");
  process.exit(0);
}
if (codex && process.argv.includes("login") && process.argv.includes("status")) {
  console.log("Logged in using an API key");
  process.exit(0);
}
if (codex && process.argv.slice(2).join(" ") === "mcp list --json") {
  console.log("[]");
  process.exit(0);
}
const codexHome = process.env.CODEX_HOME;
if (codex && process.argv.includes("app-server")) {
  if (!codexHome) throw new Error("Codex stand-in requires an isolated home");
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line) as { id?: number; method: string; params?: { threadId: string } };
    if (id === undefined) continue;
    switch (method) {
      case "initialize": console.log(JSON.stringify({ id, result: { userAgent: "codex-cli/0.159.0", codexHome } })); break;
      case "thread/start": console.log(JSON.stringify({ id, result: { thread: { id: randomUUID() } } })); break;
      case "thread/read": console.log(JSON.stringify({ id, result: { thread: { id: params?.threadId } } })); break;
      case "thread/items/list": console.log(JSON.stringify({ id, result: { items: [], nextCursor: null } })); break;
      case "thread/inject_items":
      case "thread/archive": console.log(JSON.stringify({ id, result: {} })); break;
      default: console.log(JSON.stringify({ id, error: { code: -32601, message: "Unknown stand-in method" } }));
    }
  }
  process.exit(0);
}
if (process.argv.includes("--journey-child")) {
  process.on("SIGHUP", () => undefined);
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.send?.({ ready: process.pid });
  process.disconnect?.();
  await new Promise(() => undefined);
}
const pane = process.env.HERDR_PANE_ID;
const herdr = process.env.JOURNEY_HERDR;
const agentHome = codex ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
if (pane === undefined || herdr === undefined || agentHome === undefined) throw new Error("Stand-in environment missing");
const sessionFlag = process.argv.indexOf("--session-id");
const resume = process.argv.indexOf("resume");
const sessionId = sessionFlag < 0 ? (codex ? (resume === -1 ? randomUUID() : process.argv[resume + 1]) : undefined) : process.argv[sessionFlag + 1];
if (sessionId === undefined) throw new Error("Stand-in launch session missing");
const directory = join(agentHome, "projects", process.cwd().replaceAll(/[\\/:]/gu, "-"));
await mkdir(directory, { recursive: true });
const path = join(directory, `${sessionId}.jsonl`);
console.log(`STAND-IN session=${sessionId} transcript=${path}`);
type HerdrState = "idle" | "working" | "blocked";
const CLAUDE_STATUS: Readonly<Record<HerdrState, ClaudeStatus>> = { idle: "idle", working: "busy", blocked: "waiting" };
const writeStatus = codex ? undefined : claudeSessionFile(agentHome, sessionId);
function report(state: HerdrState, claudeStatus: ClaudeStatus = CLAUDE_STATUS[state]): void {
  writeStatus?.(claudeStatus);
  const result = spawnSync(herdr!, ["pane", "report-agent", pane!, "--source", `herdr:${kind}`, "--agent", kind, "--state", state, "--seq", String(Date.now()), "--agent-session-id", sessionId!, "--agent-session-path", path], { env: process.env, windowsHide: true });
  if (result.status !== 0) throw new Error(`Stand-in report failed: ${result.stderr.toString()}`);
}
// The connector counts a prompt as submitted only once Claude shows it as a turn.
function drawTurn(text: string, sender: string | undefined): void {
  console.log(sender === undefined ? `❯ ${text}` : `❯ ${sender}\n  ${text}`);
}
async function reply(text = "Journey stand-in reply"): Promise<void> {
  await appendFile(path, `${JSON.stringify({ type: "assistant", uuid: randomUUID(), parentUuid: null, isSidechain: false, sessionId, timestamp: new Date().toISOString(), message: { id: randomUUID(), role: "assistant", content: [{ type: "text", text }] } })}\n`);
  const prompt = codex
    ? "\n\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m\n\n  Journey · fixture\n  ? for shortcuts"
    : "────────────────────\n❯ \n────────────────────\n⏵⏵ bypass permissions on";
  console.log(`${text}\n${prompt}`);
  report("idle");
}
// A cooked terminal holds a bare Escape until Enter, so the open picker reads raw keys. It takes
// stdin from readline first and is listening before it draws, so the Escape never reaches a prompt.
async function pick(): Promise<void> {
  if (!process.stdin.isTTY) throw new Error("Stand-in picker needs a terminal");
  const lineReaders = process.stdin.rawListeners("data") as ((chunk: Buffer) => void)[];
  process.stdin.removeAllListeners("data");
  process.stdin.setRawMode(true);
  const escaped = new Promise<void>((resolve) => {
    const onData = (chunk: Buffer): void => {
      if (!chunk.includes(0x1b)) return;
      process.stdin.off("data", onData);
      resolve();
    };
    process.stdin.on("data", onData);
  });
  console.log(["─".repeat(40), " Select Model", "", " ❯ 1. Default", "   2. Opus", "", " Enter to confirm · Esc to exit"].join("\n"));
  report("idle", "waiting");
  await escaped;
  process.stdin.setRawMode(false);
  for (const reader of lineReaders) process.stdin.on("data", reader);
  console.log("\u001b[2J\u001b[H");
  await reply("Journey picker closed");
}
const QUESTION_CHOICES = ["Left", "Right"];
function ask(): void {
  const rule = "─".repeat(40);
  const options = QUESTION_CHOICES.map((choice, index) => `${index === 0 ? "❯" : " "} ${index + 1}. ${choice}`);
  console.log([rule, " ☐ Branch", "", "Which branch should the journey take?", "", ...options, rule, "", "Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\n"));
  report("blocked");
}
let asking = false;
let earlyPrompts = 0;
// The sidecar prefixes operator prompts with a sender line; Claude shows it as the first line of the same turn.
let senderLine: string | undefined;
if (process.env.JOURNEY_STAND_IN_WAITS_FOR_PROMPT !== "1") {
  report("working");
  await reply();
}
for await (const line of createInterface({ input: process.stdin })) {
  if (asking) {
    asking = false;
    report("working");
    // Claude clears its menu once answered; the cursor moves arrive as Down escapes before Enter.
    const moves = line.split("\u001b").slice(1).map((part) => (/^[[O]B/u.test(part) ? 1 : /^[[O]A/u.test(part) ? -1 : 0));
    const choice = QUESTION_CHOICES[moves.reduce<number>((selected, move) => selected + move, 0)];
    console.log("\u001b[2J\u001b[H");
    await reply(`Journey answer received: ${choice ?? "none"}`);
  } else if (line.trim().length > 0) {
    const previousSender = senderLine;
    senderLine = /^\[cairn-sender:[^\]]*\]$/u.test(line.trim()) ? line.trim() : undefined;
    if (senderLine !== undefined) continue;
    report("working");
    if (line.includes("Ask journey question")) {
      asking = true;
      ask();
    } else if (line.trim() === "/model") {
      await pick();
    } else if (line.includes("Journey early prompt")) {
      earlyPrompts += 1;
      await reply(`Journey early prompt received count=${earlyPrompts}`);
    } else if (line.includes("Report journey folder")) {
      await reply(`Journey folder: ${process.cwd()}`);
    } else if (line.includes("Start journey child")) {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--journey-child"], { env: process.env, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
      const [message] = await once(child, "message") as [{ ready: number }];
      await reply(`Journey child ready pid=${message.ready}`);
    } else if (line.startsWith(`${gatewayPrompt} `)) {
      const marker = line.trim().slice(gatewayPrompt.length + 1);
      if (!/^[a-f0-9]{12}$/u.test(marker)) throw new Error("Stand-in gateway marker is invalid");
      if (!codex) drawTurn(line.trim(), previousSender);
      await requestGatewayModel(process.argv.slice(2), marker, AbortSignal.timeout(WORK_CEILING_MS));
      await reply(gatewayReply);
    } else if (/\p{Cc}/u.test(line)) {
      await reply("Journey prompt carried a control byte");
    } else if (process.env.JOURNEY_ECHO_PROMPTS === "1") {
      drawTurn(line.trim(), previousSender);
      await reply(`RECEIVED ${line.trim()}`);
    } else {
      await reply("Journey prompted reply");
    }
  }
}
