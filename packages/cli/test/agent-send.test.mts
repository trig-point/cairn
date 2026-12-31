import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";

import { AGENT_MESSAGE_ID_CONFLICT, DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS, checkAgentMessageText,
  type AgentMessageResultMessage, type ClientMessage } from "@cairn/contract";

import { AGENT_SEND_USAGE, runAgentSendCommand } from "../src/agent-send.ts";
import { fakePlane, HERE } from "./fake-lane-plane.mts";

type Reply = Partial<AgentMessageResultMessage> | "lost" | "old-host" | "internal";
type Setup = Readonly<{ text?: string | Buffer; environment?: NodeJS.ProcessEnv; offline?: boolean; inPane?: boolean; platform?: NodeJS.Platform; fileName?: string; stdin?: AsyncIterable<string | Buffer>; progress?: (line: string) => void }>;

async function send(context: TestContext, args: readonly string[], reply: Reply = {}, setup: Setup = {}) {
  const folder = await mkdtemp(join(tmpdir(), "agent-send-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, setup.fileName ?? "text");
  await writeFile(file, setup.text ?? "hello");
  const printed: string[] = [];
  const warnings: string[] = [];
  let printedAtSend: string[] = [];
  const fake = fakePlane({}, message => {
    if (message.type !== "agent.message.request") return [];
    printedAtSend = [...printed];
    if (reply === "lost") return ["close"];
    if (reply === "internal") return [{ type: "error", requestId: message.requestId, code: "internal", message: "reply failed" }];
    if (reply === "old-host") return [{ type: "error", requestId: message.requestId, code: "unknown-message-type", message: "unknown" }];
    return [{ type: "agent.message.result", requestId: message.requestId, outcome: "delivered", unsearched: [], ...reply }];
  });
  const code = await runAgentSendCommand(args.map(arg => arg === "FILE" ? file : arg), {
    environment: setup.environment ?? { HERDR_PANE_ID: "w1:p1" }, stdin: setup.stdin ?? Readable.from([Buffer.from("from stdin")]),
    ...(setup.platform === undefined ? {} : { platform: setup.platform }),
    print: line => printed.push(line), warn: line => warnings.push(line), progress: { write: setup.progress ?? (() => undefined), isTerminal: false },
    checkPane: () => Promise.resolve(setup.inPane === false ? { refusal: "not-in-pane" } : undefined),
    connect: () => (setup.offline ? Promise.reject(new Error("no connection")) : Promise.resolve({ plane: fake.plane, nodeId: HERE })) });
  const sent = fake.sent.filter((message: ClientMessage) => message.type === "agent.message.request");
  return { code, printed, printedAtSend, warnings, sent, last: printed.at(-1) ?? "", file };
}

const BY_NAME = ["lane", "--file", "FILE", "--id", "id-1"];
const target = { name: "lane", machine: "m1" };

void test("agent send takes its exit code from the host's outcome and names the agent, machine and unsearched ones", async context => {
  const again = (file: string) => `cairn agent send '--file=${file.replaceAll("'", "'\\''")}' '--id=id-1' -- 'lane'`;
  for (const [reply, code, expected] of [
    [{ outcome: "delivered", target }, 0, () => "delivered to lane on m1"],
    [{ outcome: "refused", reason: "lane was not found; not searched: um870", unsearched: ["um870"] }, 1,
      () => "refused, nothing typed to lane: lane was not found; not searched: um870"],
    [{ outcome: "pending", target, unsearched: ["um870"] }, 3,
      (file: string) => `pending for lane on m1; not searched: um870. The host has it and delivers it; don't send it again. To see where it stands: ${again(file)}`],
    [{ outcome: "not-confirmed", reason: "it may or may not have been typed", target }, 4,
      (file: string) => `not confirmed for lane on m1: it may or may not have been typed. Repeat only the same text with this ID: ${again(file)}`],
  ] satisfies [Reply, number, (file: string) => string][]) {
    const result = await send(context, BY_NAME, reply, { platform: "linux" });
    assert.deepEqual([result.code, result.printed], [code, ["message ID id-1", expected(result.file)]]);
    assert.deepEqual(result.sent, [{ type: "agent.message.request", requestId: "id-1", question: false, agent: "lane", text: "hello",
      senderRef: { kind: "pane", value: "w1:p1" } }]);
  }
});

void test("agent send prints a new ID before it sends, and repeats with the whole command", async context => {
  const result = await send(context, ["--parent", "--question", "--file", "-"], { outcome: "pending" });
  const [{ requestId, ...request }] = result.sent as [Extract<ClientMessage, { type: "agent.message.request" }>];
  assert.deepEqual(result.printedAtSend, [`message ID ${requestId}`]);
  assert.deepEqual(request, { type: "agent.message.request", question: true, parent: true, text: "from stdin", senderRef: { kind: "pane", value: "w1:p1" } });
  assert.match(result.last, /^pending for your parent\. /u);
  assert.ok(result.last.endsWith(`With the same text on stdin: cairn agent send --parent '--file=-' --question '--id=${requestId}'`));
});

void test("agent send says refused only when nothing can have been typed", async context => {
  const first = ["lane", "--file", "FILE"];
  for (const [args, reply, setup, code, says] of [
    [first, "lost", {}, 4, /^not confirmed for lane: plane connection closed/u],
    [first, {}, { offline: true }, 1, /^refused, nothing typed to lane: no connection$/u],
    [first, "old-host", {}, 1, /: update Cairn on the host$/u],
    [first, {}, { inPane: false }, 1, /^refused, nothing typed to lane: /u],
    [first, {}, { environment: {} }, 1, /^refused, nothing typed to lane: /u],
    [BY_NAME, {}, { offline: true }, 4, /^not confirmed for lane: no connection\. Repeat only the same text with this ID: .*'--id=id-1' -- 'lane'$/u],
  ] as const) {
    const result = await send(context, args, reply, setup);
    assert.equal(result.code, code, result.last);
    assert.match(result.last, says);
  }
});

void test("agent send refuses a bad text in the host's words and a bad command with its usage", async context => {
  for (const text of [" ", "a\tb"]) {
    const checked = checkAgentMessageText(text);
    const result = await send(context, ["lane", "--file", "FILE"], {}, { text });
    assert.deepEqual([result.code, result.sent.length, result.last], [1, 0, `refused, nothing typed to lane: ${checked.ok ? "" : checked.reason}`]);
  }
  assert.equal((await send(context, ["lane", "--file", "FILE"], {}, { text: Buffer.from([0xff]) })).last,
    "refused, nothing typed to lane: the text is not valid UTF-8");
  for (const args of [[], ["lane"], ["--parent", "lane", "--file", "FILE"], ["--parent", "--machine", "m1", "--file", "FILE"]]) {
    const result = await send(context, args);
    assert.deepEqual([result.code, result.sent.length], [2, 0]);
  }
  assert.deepEqual((await send(context, ["--help"])).printed, [AGENT_SEND_USAGE]);
});

void test("agent send cannot rule out typing after an internal error reply", async context => {
  const result = await send(context, ["lane", "--file", "FILE"], "internal");
  assert.equal(result.sent.length, 1);
  assert.equal(result.code, 4);
  assert.match(result.last, /^not confirmed for lane: internal: reply failed/u);
});

void test("agent send requires a live fault kind and a valid reason before sending", async context => {
  for (const flags of [
    ["--urgent", "live-fault"], ["--reason", "Broken now"],
    ["--urgent", "other", "--reason", "Broken now"],
    ...["", " ", "two\nlines", "has\tcontrol", "x".repeat(201)].map(reason => ["--urgent", "live-fault", `--reason=${reason}`]),
  ]) {
    const result = await send(context, [...BY_NAME, ...flags]);
    assert.deepEqual([result.code, result.sent.length], [2, 0]);
    assert.match(result.warnings[0] ?? "", /^cairn: Use --urgent live-fault --reason with a valid one-line reason/u);
  }
  const help = await send(context, ["--help"]);
  assert.equal(help.printed[0]?.match(/\[--urgent live-fault --reason <one line>\]/gu)?.length, 2);
  assert.ok(help.printed[0]?.includes(`${DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS} characters`));
});

void test("agent send forwards urgency by name or to the parent and prints the prompt state", async context => {
  const reason = "The live service is refusing requests";
  for (const [args, recipient, urgentPrompt] of [
    [BY_NAME, { agent: "lane" }, "typed"],
    [["--parent", "--file", "FILE"], { parent: true }, "pending"],
    [BY_NAME, { agent: "lane" }, "unconfirmed"],
  ] as const) {
    const result = await send(context, [...args, "--urgent", "live-fault", "--reason", reason], { urgentPrompt });
    assert.equal(result.code, 0);
    assert.partialDeepStrictEqual(result.sent[0], { ...recipient, urgent: { kind: "live-fault", reason } });
    assert.equal(result.last, `Saved in the inbox for ${"parent" in recipient ? "your parent" : "lane"}. Urgent prompt ${urgentPrompt}.`);
  }
  const unknown = await send(context, [...BY_NAME, "--urgent", "live-fault", "--reason", reason],
    { reason: "Inbox receipt unavailable. Retry with the same ID" });
  assert.equal(unknown.code, 0);
  assert.equal(unknown.last, "Saved in the inbox for lane. Urgent prompt state unknown: Inbox receipt unavailable. Retry with the same ID.");
});

void test("the printed repeat command parses in POSIX shells and PowerShell", async context => {
  const agent = "-lane's name";
  const machine = "-test node";
  const id = "test's id";
  const reason = "-service's \"live\" $endpoint is down";
  for (const suffix of ["'", '"', "%", "&", "|", "<", ">", "^", "\u2018", "\u2019", "\u201a", "\u201b", "\\", ""]) {
    const urgent = { kind: "live-fault", reason: "Live service is down" + suffix };
    for (const [outcome, exit] of [["pending", 3], ["not-confirmed", 4]] as const) {
      const result = await send(context, [...BY_NAME, "--urgent", urgent.kind, "--reason", urgent.reason], { outcome }, { platform: "win32" });
      assert.equal(result.code, exit);
      assert.deepEqual(result.sent[0]?.urgent, urgent);
      if (suffix === "") {
        assert.ok(result.last.includes("cairn agent send ") && result.last.includes("'--reason=Live service is down'"));
      } else {
        assert.ok(result.last.endsWith("Repeat with the same file, reason and --id id-1."), suffix);
        assert.doesNotMatch(result.last, /cairn agent send/u);
      }
    }
  }
  for (const [platform, apostrophe] of [["linux", "'\\''"], ["win32", "''"]] as const) {
    const shellReason = platform === "win32" ? "-service $endpoint is down" : reason;
    for (const outcome of ["pending", "not-confirmed"] as const) {
      const result = await send(context, [`--id=${id}`, `--machine=${machine}`, "--file", "FILE",
        "--urgent", "live-fault", `--reason=${shellReason}`, "--", agent], { outcome }, { platform, fileName: "agent's message" });
      assert.ok(result.last.includes("cairn agent send "));
      const printed = result.last.slice(result.last.indexOf("cairn agent send ") + "cairn agent send ".length);
      const words = printed.match(platform === "win32" ? /'(?:''|[^'])*'|[^ '\s]+/gu : /'(?:[^']|'\\'')*'|[^ '\s]+/gu);
      assert.ok(words);
      const args = words.map(word => word.startsWith("'") ? word.slice(1, -1).replaceAll(apostrophe, "'") : word);
      assert.deepEqual(args, [`--file=${result.file}`, `--machine=${machine}`, `--id=${id}`,
        "--urgent=live-fault", `--reason=${shellReason}`, "--", agent], platform);
      const repeated = await send(context, args);
      assert.equal(repeated.code, 0);
      assert.deepEqual(repeated.sent, result.sent);
    }
  }
});

void test("agent send stops reading stdin at the same byte limit as a file", async context => {
  function* chunks() {
    yield Buffer.alloc(80_000, "a");
    yield Buffer.from("a");
    throw new Error("read beyond the byte limit");
  }
  const input = chunks();
  const stdin = { [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve().then(() => input.next()) }) };
  const piped = await send(context, ["lane", "--file", "-"], {}, { stdin });
  const file = await send(context, ["lane", "--file", "FILE"], {}, { text: Buffer.alloc(80_001, "a") });
  assert.deepEqual([piped.code, piped.sent.length, piped.last], [1, 0, file.last]);
});

void test("agent send shows elapsed progress before it reads stdin", async context => {
  const progress: string[] = [];
  function* input() {
    assert.match(progress.join(""), /reading message from stdin \(0s\)/u);
    yield Buffer.from("hello");
  }
  const result = await send(context, ["lane", "--file", "-"], {}, {
    stdin: Readable.from(input()), progress: line => progress.push(line),
  });
  assert.equal(result.code, 0);
});

void test("agent send explains how to proceed after a same-sender ID conflict", async context => {
  const result = await send(context, BY_NAME, {
    outcome: "not-confirmed",
    reason: AGENT_MESSAGE_ID_CONFLICT,
    unsearched: ["um870"],
  }, { platform: "linux" });
  assert.equal(result.last, `not confirmed for lane: ${AGENT_MESSAGE_ID_CONFLICT}`);
  assert.equal(result.code, 4);
});
