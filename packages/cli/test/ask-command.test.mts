import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { type ErrorMessage, type OperatorAnswer, type OperatorAsk, type OperatorAskRequestMessage, type ServerMessage } from "@cairn/contract";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { runAskCommand } from "../src/ask-command.ts";
import { openPlaneConnection, PlaneConnectionError, type OpenPlaneConnection, type PaneCheck } from "@cairn/host-service/plane-client";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";
import { REMOTE_NODE, startFakePlane, type FakePlaneOptions } from "./support/setup-plane.mts";
/** Every successful post says whether the answer is typed in; a test of its own checks that line. */
const exceptDelivery = (lines: readonly unknown[]): unknown[] => lines.filter(line => !String(line).startsWith("cairn ask: the answer "));
const firstEnvironments = new WeakMap<TestContext, NodeJS.ProcessEnv>();
async function lanePlane(context: TestContext, options: Pick<FakePlaneOptions, "askReplies">) {
  const root = await mkdtemp(join(tmpdir(), "cairn-ask-"));
  const saved = firstEnvironments.get(context) ?? firstEnvironments.set(context, { ...process.env }).get(context);
  context.after(() => { process.env = { ...saved }; return rm(root, { recursive: true, force: true }); });
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const secret = randomBytes(32).toString("base64url");
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", ...options });
  context.after(plane.close);
  const config = buildInstallConfig({ role: "member", nodeId: REMOTE_NODE, environment, uplinkUrl: plane.endpoint.url });
  for (const [path, value] of [[resolveConfigFilePath(environment), config], [config.connector!.uplink.credentialPath, { nodeId: REMOTE_NODE, secret }]] as const) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  }
  process.env = { ...process.env, ...environment };
  delete process.env.HERDR_PANE_ID;
  delete process.env.CLAUDE_JOB_DIR;
  return { plane, root };
}
void test("ask post validates IDs", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { plane, root } = await lanePlane(context, {});
  const body = join(root, "body.md");
  await writeFile(body, "Which plan?");
  const errors: unknown[] = [];
  context.mock.method(console, "error", (line: unknown) => { errors.push(line); });
  const post = ["post", "--crew", "build", "--title", "Plan?", "--body-file", body];
  assert.equal(await runAskCommand([...post, "--pane", "pane-asking", "--id", "invalid"], undefined), 2);
  assert.deepEqual(errors.splice(0), ["Invalid --id: expected a UUID"]);
  assert.deepEqual(plane.received, []);
});
void test("ask and answer posts return links and get finds the posted records", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const id = "6f1d2c3b-4a59-4e6d-8c7b-0a1b2c3d4e5f";
  let ask: OperatorAsk | undefined, answer: OperatorAnswer | undefined;
  let oldHost = false;
  const progress: string[] = [];
  let now = 0;
  const { root } = await lanePlane(context, { askReplies: ({ requestId, operation }) => {
    const record = { machine: REMOTE_NODE, createdAt: new Date(0).toISOString() };
    if (operation.action === "post" && operation.pane === undefined && oldHost) return [{ type: "error", requestId, code: "validation-failed", message: "Posting pane required" }];
    if (operation.action === "post") {
      const { reviewRound, ...post } = operation;
      if (reviewRound !== undefined) {
        now = 2_000;
        context.mock.timers.tick(2_000);
        assert.ok(progress.includes("cairn: Contacting the host (2s)\n"));
      }
      ask = { ...post, ...record, updatedAt: record.createdAt, status: "open", answer: null,
        ...(reviewRound === undefined ? {} : { reviewRound: { ...reviewRound, checkpoint: 1234 } }) };
    }
    if (operation.action === "post-answer") answer = { ...operation, ...record, readAt: null };
    if ((operation.action === "post" || operation.action === "get") && ask?.id === operation.id)
      return [{ type: "operator.ask.result", requestId, result: { kind: "detail", link: `https://host/operator-asks/${ask.id}`, ask } }];
    if ((operation.action === "post-answer" || operation.action === "get-answer") && answer?.id === operation.id)
      return [{ type: "operator.ask.result", requestId, result: { kind: "answer", link: `https://host/operator-answers/${answer.id}`, answer } }];
    return [{ type: "error", requestId, code: "not-found", message: "Record not found" }];
  } });
  const body = join(root, "body.md");
  await writeFile(body, "Two packages left");
  const output = context.mock.method(console, "log", () => undefined);
  const post = ["post", "--crew", "build", "--title", "Test diet status", "--body-file", body];
  assert.equal(await runAskCommand([...post, "--question", "Where is the test diet?", "--id", id], undefined, "answer"), 0);
  assert.equal(await runAskCommand(["get", id], undefined, "answer"), 0);
  assert.equal(await runAskCommand([...post, "--pane", "pane-asking", "--id", id.toUpperCase()], undefined), 0);
  await context.test("ask get finds the posted ask using an uppercase ID", async () =>
    assert.equal(await runAskCommand(["get", id.toUpperCase()], undefined), 0));
  assert.deepEqual(output.mock.calls.map(call => call.arguments[0] as unknown), [`https://host/operator-answers/${id}`,
    JSON.stringify({ crew: "build", title: "Test diet status", question: "Where is the test diet?", body: "Two packages left", readAt: null }),
    `https://host/operator-asks/${id}`, JSON.stringify({ status: "open", answer: null })]);
  const budgets: number[] = [];
  const timeout = context.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    budgets.push(milliseconds);
    return new AbortController().signal;
  });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const clock = context.mock.method(performance, "now", () => now);
  assert.equal(await runAskCommand([...post, "--review-round", "Example/Repo#17:4",
    "--review-answer", "No new contract", "--review-answer", "Separate issues", "--review-answer", "Current head exercised"], { isTerminal: false, write: line => progress.push(line) }), 0);
  context.mock.timers.reset();
  clock.mock.restore();
  assert.equal(budgets.at(-1), 25_000);
  timeout.mock.restore();
  assert.deepEqual(ask?.reviewRound, { repository: "example/repo", pr: 17, round: 4, checkpoint: 1234 });
  assert.deepEqual(ask?.reviewAnswers, ["No new contract", "Separate issues", "Current head exercised"]);
  await context.test("ask post defaults to the caller's Herdr pane", async () => {
    process.env.HERDR_PANE_ID = "  pane-caller  ";
    delete process.env.CLAUDE_JOB_DIR;
    try {
      assert.equal(await runAskCommand(post, undefined, "ask", { checkPane: () => Promise.resolve(undefined) }), 0);
      assert.equal(Reflect.get(ask!, "pane"), "pane-caller");
    } finally { delete process.env.HERDR_PANE_ID; }
  });
  await context.test("pane-less asks print a link or request a plane host upgrade", async () => {
    const blankPanePosts = [];
    for (const inheritedPane of ["", " \t "]) {
      process.env.HERDR_PANE_ID = inheritedPane;
      blankPanePosts.push([await runAskCommand(post, undefined), Object.hasOwn(ask!, "pane")]);
    }
    assert.deepEqual(blankPanePosts, [[0, false], [0, false]]);
    delete process.env.HERDR_PANE_ID;
    const errors = context.mock.method(console, "error", () => undefined);
    output.mock.resetCalls();
    const accepted = [await runAskCommand(post, undefined), Object.hasOwn(ask!, "pane"), output.mock.calls.at(-1)?.arguments[0]];
    oldHost = true;
    errors.mock.resetCalls();
    output.mock.resetCalls();
    const refused = [await runAskCommand(post, undefined), errors.mock.calls.map(call => call.arguments[0] as unknown), output.mock.calls.length];
    output.mock.resetCalls();
    assert.equal(await runAskCommand(["--help"], undefined), 0);
    const help = String(output.mock.calls.at(-1)?.arguments[0]);
    assert.deepEqual({ accepted, refused, help: /\[--pane <name-or-id>\][^\n]*\n {2}Answers go to --pane, or to HERDR_PANE_ID once Cairn confirms it \(unconfirmed HERDR_PANE_ID fails\)\. Outside a Claude background session, with neither --pane nor a nonblank HERDR_PANE_ID, the ask only alerts you\./u.test(help) },
      { accepted: [0, false, `https://host/operator-asks/${ask!.id}`], refused: [1, ["cairn ask: Upgrade the plane host to post alert-only asks"], 0], help: true });
  });
  await context.test("ask get prints decisionOutcome when the host returns one", async () => {
    ask = { ...ask!, status: "answered", answer: "Change it", decisionOutcome: "Design decision d1 ended. Saved as d2." };
    output.mock.resetCalls();
    assert.equal(await runAskCommand(["get", ask.id], undefined), 0);
    assert.deepEqual(output.mock.calls.map(call => call.arguments[0] as unknown),
      [JSON.stringify({ status: "answered", answer: "Change it", decisionOutcome: "Design decision d1 ended. Saved as d2." })]);
  });
});
void test("CAI-5714: --ticket is trimmed and uppercased once, and refused when blank, malformed, outside ask post", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const posted: unknown[] = [];
  const replies = ({ requestId, operation }: OperatorAskRequestMessage): ServerMessage[] => {
    if (operation.action !== "post") return [{ type: "error", requestId, code: "not-found", message: "Record not found" }];
    posted.push(Object.hasOwn(operation, "ticket") ? operation.ticket : "untagged");
    const { id, crew, title, body, options, pane } = operation;
    const ask: OperatorAsk = { id, crew, title, body, options, machine: REMOTE_NODE, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), status: "open", answer: null,
      ...(pane === undefined ? {} : { deliveryPane: pane }) };
    return [{ type: "operator.ask.result", requestId, result: { kind: "detail", link: `https://host/operator-asks/${operation.id}`, ask } }];
  };
  const { plane, root } = await lanePlane(context, { askReplies: replies });
  const body = join(root, "body.md");
  await writeFile(body, "Which plan?");
  context.mock.method(console, "log", () => undefined);
  const errors = context.mock.method(console, "error", () => undefined);
  const post = ["post", "--crew", "build", "--title", "Plan?", "--body-file", body, "--pane", "pane-asking"];
  const run = async (args: readonly string[]) => {
    errors.mock.resetCalls();
    return [await runAskCommand(args, undefined), exceptDelivery(errors.mock.calls.map(call => String(call.arguments[0]))).join(" ")];
  };
  const cases: readonly [string, readonly string[], readonly [number, string]][] = [
    ["trimmed and uppercased", [...post, "--ticket", "  cai-5714 "], [0, ""]],
    ["left out when absent", post, [0, ""]],
    ["blank", [...post, "--ticket", " "], [1, "cairn ask: Invalid --ticket: expected a Linear key like CAI-123"]],
    ["malformed", [...post, "--ticket", "CAI 5714"], [1, "cairn ask: Invalid --ticket: expected a Linear key like CAI-123"]],
    ["on ask update", ["update", "6f1d2c3b-4a59-4e6d-8c7b-0a1b2c3d4e5f", "--body-file", body, "--ticket", "CAI-1"], [1, "cairn ask: --ticket requires ask post"]],
  ];
  for (const [name, args, expected] of cases) assert.deepEqual(await run(args), expected, name);
  assert.deepEqual(posted, ["CAI-5714", "untagged"]);
  assert.equal(plane.received.filter(message => message.type === "operator.ask.request").length, 2, "a refused flag sends nothing");
});
void test("an ask waits out a restarting plane, keeps its id, and never resends after the request left", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const id = "0a8f3c1e-5b2d-4e7f-9a6c-1d2e3f4a5b6c";
  const { plane, root } = await lanePlane(context, { askReplies: ({ requestId, operation }) => {
    if (operation.action !== "post") return [];
    const { reviewRound, ...post } = operation;
    void reviewRound;
    return [{ type: "operator.ask.result", requestId, result: { kind: "detail", link: `https://host/operator-asks/${post.id}`,
      ask: { ...post, deliveryPane: post.pane, machine: REMOTE_NODE, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), status: "open", answer: null } } }];
  } });
  const body = join(root, "body.md");
  await writeFile(body, "Which plan?");
  const logs: unknown[] = [];
  const errors: unknown[] = [];
  context.mock.method(console, "log", (line: unknown) => { logs.push(line); });
  context.mock.method(console, "error", (line: unknown) => { errors.push(line); });
  const post = ["post", "--crew", "build", "--title", "Plan?", "--body-file", body, "--pane", "pane-asking", "--id", id];
  const clock = new SteppedAdmissionClock();
  let opens = 0;
  const restarting: OpenPlaneConnection = (endpoint, signal) => ++opens <= 2
    ? Promise.reject(new PlaneConnectionError("plane connection failed (ECONNREFUSED)", { errno: "ECONNREFUSED" }))
    : openPlaneConnection(endpoint, signal);
  assert.equal(await runAskCommand(post, undefined, "ask", { clock, open: restarting }), 0, String(errors));
  const asks = () => plane.received.filter((message): message is OperatorAskRequestMessage => message.type === "operator.ask.request");
  assert.deepEqual([opens, clock.now(), logs, asks().map(message => message.operation.action === "post" && message.operation.id)],
    [3, 750, [`https://host/operator-asks/${id}`], [id]]);

  opens = 0;
  const sent: string[] = [];
  const droppedAfterSend: OpenPlaneConnection = async (endpoint, signal) => {
    opens += 1;
    const opened = await openPlaneConnection(endpoint, signal);
    return { ...opened, send: message => { sent.push(message.type); opened.send(message); },
      waitFor: () => Promise.reject(new PlaneConnectionError("plane connection closed (1012)", { close: 1012 })) };
  };
  assert.equal(await runAskCommand(post, undefined, "ask", { clock, open: droppedAfterSend }), 1);
  assert.deepEqual([opens, sent, exceptDelivery(errors)], [1, ["operator.ask.request"],
    ["cairn ask: plane connection closed (1012)", `Post unconfirmed. Retry with the same input and --id ${id}.`]]);
});
void test("answer post sends the Herdr pane and posts again once without it after any refusal", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  let refusal: Pick<ErrorMessage, "code" | "message"> | undefined;
  let refusesBoth = false;
  const { plane, root } = await lanePlane(context, { askReplies: ({ requestId, operation }) => {
    if (operation.action !== "post-answer") return [];
    if (refusal !== undefined && (refusesBoth || operation.pane !== undefined)) return [{ type: "error", requestId, ...refusal }];
    const { id, crew, title, question, body } = operation;
    return [{ type: "operator.ask.result", requestId, result: { kind: "answer", link: `https://host/operator-answers/${id}`,
      answer: { id, crew, title, question, body, machine: REMOTE_NODE, createdAt: new Date(0).toISOString(), readAt: null } } }];
  } });
  const body = join(root, "body.md");
  await writeFile(body, "Two packages left");
  const logs = context.mock.method(console, "log", () => undefined);
  const errors = context.mock.method(console, "error", () => undefined);
  const id = "6f1d2c3b-4a59-4e6d-8c7b-0a1b2c3d4e5f";
  const post = ["post", "--crew", "build", "--title", "Status", "--question", "Where?", "--body-file", body, "--id", id];
  const inherited = process.env.HERDR_PANE_ID;
  context.after(() => {
    if (inherited === undefined) delete process.env.HERDR_PANE_ID;
    else process.env.HERDR_PANE_ID = inherited;
  });
  async function run(pane: string | undefined, hostRefusal?: typeof refusal, open?: OpenPlaneConnection) {
    refusal = hostRefusal;
    if (pane === undefined) delete process.env.HERDR_PANE_ID;
    else process.env.HERDR_PANE_ID = pane;
    const before = plane.received.length;
    const code = await runAskCommand(post, undefined, "answer", open === undefined ? {} : { open });
    return [code, plane.received.slice(before).flatMap(message => message.type === "operator.ask.request" && message.operation.action === "post-answer"
      ? [message.operation.pane ?? "no pane"] : [])];
  }
  assert.deepEqual(await run(" pane-caller "), [0, ["pane-caller"]]);
  assert.deepEqual(await run("  "), [0, ["no pane"]]);
  assert.deepEqual(await run(undefined), [0, ["no pane"]]);
  const refusals: readonly NonNullable<typeof refusal>[] = [
    { code: "validation-failed", message: 'Unrecognized key: "pane"' },
    { code: "unauthorized", message: "Operator sign-in required" },
    { code: "unauthorized", message: "Terminal record unreadable" },
  ];
  for (const hostRefusal of refusals) {
    assert.deepEqual(await run("pane-caller", hostRefusal), [0, ["pane-caller", "no pane"]], hostRefusal.message);
    assert.equal(logs.mock.calls.at(-1)?.arguments[0], `https://host/operator-answers/${id}`);
  }
  assert.equal(errors.mock.callCount(), 0);
  refusesBoth = true;
  assert.deepEqual(await run("pane-caller", { code: "validation-failed", message: "Too many unread answers" }), [1, ["pane-caller", "no pane"]]);
  assert.equal(errors.mock.calls.at(-1)?.arguments[0], "cairn answer: Too many unread answers", "the second reply is the result");
  const sent: string[] = [];
  const dropped: OpenPlaneConnection = async (endpoint, signal) => {
    const opened = await openPlaneConnection(endpoint, signal);
    return { ...opened, send: message => { sent.push(message.type); },
      waitFor: () => Promise.reject(new PlaneConnectionError("plane connection closed (1012)", { close: 1012 })) };
  };
  assert.equal((await run("pane-caller", undefined, dropped))[0], 1);
  assert.deepEqual(sent, ["operator.ask.request"], "a lost connection is not a refusal");
});
function receiptHost(statuses: Map<string, OperatorAsk["status"]>) {
  const asks = new Map<string, OperatorAsk>();
  return ({ requestId, operation }: OperatorAskRequestMessage): ServerMessage[] => {
    if (operation.action === "post" && operation.crew === "refused") return [{ type: "error", requestId, code: "validation-failed", message: "Ask ID already used" }];
    if (operation.action === "post") {
      const { id, crew, title, body, options, pane } = operation;
      const createdAt = new Date(0).toISOString();
      asks.set(id, asks.get(id) ?? { id, crew, title, body, options, machine: REMOTE_NODE, createdAt, updatedAt: createdAt, status: "open", answer: null,
        ...(pane === undefined ? {} : { deliveryPane: pane }) });
    }
    if (operation.action === "update" && asks.has(operation.id)) asks.set(operation.id, { ...asks.get(operation.id)!, body: operation.body });
    const ask = "id" in operation ? asks.get(operation.id) : undefined;
    if (ask === undefined) return [{ type: "error", requestId, code: "not-found", message: "Record not found" }];
    return [{ type: "operator.ask.result", requestId, result: { kind: "detail", link: `https://host/operator-asks/${ask.id}`,
      ask: { ...ask, status: statuses.get(ask.id) ?? ask.status } } }];
  };
}

async function receiptFiles(directory: string): Promise<string[]> {
  const names = await readdir(directory, { recursive: true }).catch(() => []);
  return names.map(name => name.replaceAll("\\", "/")).sort();
}

void test("CAI-6083: a host-confirmed open post or update writes one receipt for its delivery pane, and alert-only, refused and closed asks write none", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const [openId, closedId] = ["6f1d2c3b-4a59-4e6d-8c7b-0a1b2c3d4e5f", "0a8f3c1e-5b2d-4e7f-9a6c-1d2e3f4a5b6c"];
  const statuses = new Map<string, OperatorAsk["status"]>();
  const { root } = await lanePlane(context, { askReplies: receiptHost(statuses) });
  const receipts = join(root, "receipts");
  process.env.CAIRN_ASK_RECEIPT_DIR = receipts;
  const body = join(root, "body.md");
  await writeFile(body, "Which plan?");
  context.mock.method(console, "log", () => undefined);
  const errors = context.mock.method(console, "error", () => undefined);
  const post = (crew: string, ...extra: string[]) => ["post", "--crew", crew, "--title", "Plan?", "--body-file", body, ...extra];
  const run = async (args: readonly string[]) => {
    errors.mock.resetCalls();
    const code = await runAskCommand(args, undefined);
    return { code, errors: exceptDelivery(errors.mock.calls.map(call => String(call.arguments[0]))), files: await receiptFiles(receipts) };
  };
  const folder = "pane-774a303a7031";
  const posted = await run(post("build", "--pane", "wJ0:p1", "--id", openId));
  assert.deepEqual([posted.code, posted.errors, posted.files.length], [0, [], 2], posted.files.join(" "));
  const [file] = posted.files.filter(name => name.endsWith(".json"));
  assert.match(file!, new RegExp(`^${folder}/\\d{15}-[0-9a-f-]{36}\\.json$`, "u"));
  const receipt = JSON.parse(await readFile(join(receipts, file!), "utf8")) as Record<string, unknown>;
  assert.deepEqual({ ...receipt, receiptId: typeof receipt.receiptId, writtenAt: new Date(Number(receipt.writtenAtMs)).toISOString() === receipt.writtenAt, writtenAtMs: typeof receipt.writtenAtMs },
    { version: 1, receiptId: "string", action: "post", askId: openId, deliveryPane: "wJ0:p1", writtenAt: true, writtenAtMs: "number" });
  const replay = await run(post("build", "--pane", "wJ0:p1", "--id", openId));
  const updated = await run(["update", openId, "--body-file", body]);
  const actions = await Promise.all(updated.files.filter(name => name.endsWith(".json")).map(async name =>
    (JSON.parse(await readFile(join(receipts, name), "utf8")) as { action: string }).action));
  assert.deepEqual([replay.code, updated.code, actions.sort()], [0, 0, ["post", "post", "update"]]);
  const before = updated.files;
  delete process.env.HERDR_PANE_ID;
  const alertOnly = await run(post("build"));
  const refused = await run(post("refused", "--pane", "wJ0:p1"));
  statuses.set(closedId, "answered");
  const closed = await run(post("build", "--pane", "w1VS:p1", "--id", closedId));
  assert.deepEqual([alertOnly, refused.code, refused.files, closed.code, closed.files], [
    { code: 0, errors: ["cairn ask: no local receipt written: alert-only ask (no delivery pane)"], files: before }, 1, before, 0, before]);
});

void test("CAI-6083: a receipt write that fails after the host confirmed the post still exits 0 and names the --id to retry with", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const id = "6f1d2c3b-4a59-4e6d-8c7b-0a1b2c3d4e5f";
  const { root } = await lanePlane(context, { askReplies: receiptHost(new Map()) });
  const blocker = join(root, "blocker");
  await writeFile(blocker, "not a folder");
  process.env.CAIRN_ASK_RECEIPT_DIR = join(blocker, "receipts");
  const body = join(root, "body.md");
  await writeFile(body, "Which plan?");
  const output = context.mock.method(console, "log", () => undefined);
  const errors = context.mock.method(console, "error", () => undefined);
  const code = await runAskCommand(["post", "--crew", "build", "--title", "Plan?", "--body-file", body, "--pane", "wJ0:p1", "--id", id], undefined);
  const lines = exceptDelivery(errors.mock.calls.map(call => String(call.arguments[0]))).map(String);
  assert.deepEqual([code, output.mock.calls.map(call => call.arguments[0] as unknown), lines.length, lines[0]?.startsWith("cairn ask: receipt folder not writable: "),
    lines[1]?.startsWith(`ASK_RECEIPT_WRITE_FAILED --id ${id}: `)], [0, [`https://host/operator-asks/${id}`], 2, true, true], lines.join("\n"));
});

void test("CAI-6083: ask receipt reads only the local disk and exits 0 found, 10 none, 11 cannot read and 2 on bad usage", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { plane, root } = await lanePlane(context, { askReplies: receiptHost(new Map()) });
  const receipts = join(root, "receipts");
  process.env.CAIRN_ASK_RECEIPT_DIR = receipts;
  const body = join(root, "body.md");
  await writeFile(body, "Which plan?");
  const output = context.mock.method(console, "log", () => undefined);
  const errors = context.mock.method(console, "error", () => undefined);
  const id = "6f1d2c3b-4a59-4e6d-8c7b-0a1b2c3d4e5f";
  const beforePost = Date.now();
  assert.equal(await runAskCommand(["post", "--crew", "build", "--title", "Plan?", "--body-file", body, "--pane", "w1VS:p1", "--id", id], undefined), 0);
  const posted = plane.received.length;
  const read = async (...args: string[]) => {
    output.mock.resetCalls();
    errors.mock.resetCalls();
    const code = await runAskCommand(["receipt", ...args], undefined);
    const printed = output.mock.calls.map(call => String(call.arguments[0]));
    const json = args.includes("--json") ? JSON.parse(printed.at(-1)!) as { status: string; receipts: { askId: string; deliveryPane: string }[]; error?: string } : undefined;
    return [code, json?.status, json?.receipts.map(receipt => `${receipt.deliveryPane} ${receipt.askId}`), errors.mock.calls.length] as const;
  };
  const found = await read("--pane", "w1VS:p1", "--since", new Date(beforePost).toISOString(), "--json");
  const foundByEpoch = await read("--pane", "w1VS:p1", "--since", String(beforePost), "--json");
  const olderOnly = await read("--pane", "w1VS:p1", "--since", String(Date.now() + 60_000), "--json");
  const otherCase = await read("--pane", "w1vs:p1", "--since", "0", "--json");
  const absent = await read("--pane", "wJ0:p1", "--since", "0", "--json");
  const human = await read("--pane", "w1VS:p1", "--since", "0");
  const usage = await Promise.all([[], ["--pane", "w1VS:p1"], ["--since", "0"], ["--pane", "w1VS:p1", "--since", "yesterday"], ["--pane", "w1VS:p1", "--since", "0", "--host"]]
    .map(async args => (await read(...args))[0]));
  const [folder] = await readdir(receipts);
  const [file] = await readdir(join(receipts, folder!));
  await writeFile(join(receipts, folder!, file!), "{not json");
  const corrupt = await read("--pane", "w1VS:p1", "--since", "0", "--json");
  assert.deepEqual({ found, foundByEpoch, olderOnly, otherCase, absent, human, usage, corrupt, folder, sentDuringReads: plane.received.length - posted }, {
    found: [0, "found", [`w1VS:p1 ${id}`], 0], foundByEpoch: [0, "found", [`w1VS:p1 ${id}`], 0], olderOnly: [10, "none", [], 0],
    otherCase: [10, "none", [], 0], absent: [10, "none", [], 0], human: [0, undefined, undefined, 0], usage: [2, 2, 2, 2, 2],
    corrupt: [11, "cannot-read", [], 0], folder: "pane-773156533a7031", sentDuringReads: 0 });
});
void test("CAI-6822: ask post says when the host did not check the command's folder", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { root } = await lanePlane(context, { askReplies: ({ requestId, operation }) => {
    if (operation.action !== "post") return [];
    const { reviewRound, ...post } = operation;
    void reviewRound;
    const ask: OperatorAsk = { ...post, machine: REMOTE_NODE, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
      status: "open", answer: null, deliveryPane: "pane-asking" };
    return [{ type: "operator.ask.result", requestId, result: { kind: "detail", link: `https://host/operator-asks/${ask.id}`, ask, folderUnchecked: true } }];
  } });
  const file = join(root, "command.txt");
  await writeFile(file, "git push");
  const output = context.mock.method(console, "log", () => undefined);
  const errors = context.mock.method(console, "error", () => undefined);
  assert.equal(await runAskCommand(["post", "--crew", "build", "--title", "Push?", "--body-file", file, "--pane", "pane-asking",
    "--command-file", file, "--machine", "member-a", "--folder", "/work/repo"], undefined), 0);
  assert.deepEqual([exceptDelivery(errors.mock.calls.map(call => call.arguments[0] as unknown)), output.mock.calls.length],
    [["cairn ask: folder not checked on member-a"], 1]);
});
void test("CAI-6597: ask post sends the command file's one line, refuses a host that dropped it, and ask get shows its run", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  let host: "current" | "refuses the field" | "drops the command" | "changes the command" = "current";
  let changed: "nodeId" | "folder" | "text" = "nodeId";
  let ask: OperatorAsk | undefined;
  const { plane, root } = await lanePlane(context, { askReplies: ({ requestId, operation }) => {
    if (operation.action === "post") {
      if (host === "refuses the field") return [{ type: "error", requestId, code: "validation-failed", message: 'Unrecognized key: "command"', fieldPath: "operation" }];
      const { command, reviewRound, ...post } = operation;
      void reviewRound;
      const stored = host === "changes the command" ? { ...command!, [changed]: "/elsewhere" } : command;
      ask = { ...post, ...(host === "drops the command" ? {} : { command: stored }), machine: REMOTE_NODE, createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(), status: "open", answer: null, deliveryPane: "pane-asking" };
    }
    if (ask === undefined) return [{ type: "error", requestId, code: "not-found", message: "Ask not found" }];
    const run = operation.action === "get" ? { id: operation.id, state: "exited", exitCode: 7 } as const : undefined;
    return [{ type: "operator.ask.result", requestId, result: { kind: "detail", link: `https://host/operator-asks/${ask.id}`, ask: { ...ask, ...(run && { run }) } } }];
  } });
  const body = join(root, "body.md");
  const file = join(root, "command.txt");
  await writeFile(body, "Push it?");
  const output = context.mock.method(console, "log", () => undefined);
  const errors = context.mock.method(console, "error", () => undefined);
  const post = ["post", "--crew", "build", "--title", "Push?", "--body-file", body, "--pane", "pane-asking"];
  const where = ["--machine", "member-a", "--folder", "/work/repo"];
  const attempt = async (text: string, extra: string[] = where) => {
    await writeFile(file, text);
    errors.mock.resetCalls();
    output.mock.resetCalls();
    const code = await runAskCommand([...post, "--command-file", file, ...extra], undefined);
    return [code, exceptDelivery(errors.mock.calls.map(call => call.arguments[0] as unknown)), output.mock.calls.length];
  };

  assert.deepEqual(await attempt("git push origin main\n"), [0, [], 1]);
  assert.deepEqual(ask!.command, { nodeId: "member-a", folder: "/work/repo", text: "git push origin main" });
  assert.deepEqual(await attempt("git push origin main\r\n"), [0, [], 1]);
  assert.equal(ask?.command?.text, "git push origin main");
  const sent = plane.received.length;
  const refused: [text: string, extra: string[], line: string][] = [
    ["one\ntwo\n", where, "The command file must hold one line"],
    ["one\n\n", where, "The command file must hold one line"],
    ["one\r", where, "Save the command file with LF line endings"],
    ["one\r\r\n", where, "Save the command file with LF line endings"],
    ["one\r\ntwo\r\n", where, "Save the command file with LF line endings"],
    ["\n", where, "The command file is empty"],
    ["git\tpush", where, "Remove tabs and invisible characters from the command"],
    ["git push", ["--machine", "member-a"], "--command-file, --machine and --folder go together"],
    ["git push", [...where, "--review-round", "a/b#1:2", "--review-answer", "1", "--review-answer", "2", "--review-answer", "3"], "A review ask cannot hold a command"],
  ];
  for (const [text, extra, line] of refused) {
    const [code, lines] = await attempt(text, extra);
    assert.deepEqual([code === 0, lines, plane.received.length], [false, [line.startsWith("Remove") ? line : `cairn ask: ${line}`], sent], JSON.stringify(text));
  }
  for (const old of ["refuses the field", "drops the command"] as const) {
    host = old;
    assert.deepEqual(await attempt("git push"), [1, ["cairn ask: Upgrade the plane host"], 0], old);
  }
  host = "changes the command";
  for (const field of ["nodeId", "folder", "text"] as const) {
    changed = field;
    const reply = await attempt("git push");
    assert.deepEqual(reply, [1, [`cairn ask: The host stored a different command in ask ${ask?.id}`], 0], field);
  }
  errors.mock.resetCalls();
  assert.equal(await runAskCommand([...post, "--command-file", root, ...where], undefined), 1);
  assert.deepEqual(errors.mock.calls.map(call => call.arguments[0] as unknown), ["cairn ask: Command file must be a regular file"]);
  host = "current";
  await attempt("git push");
  output.mock.resetCalls();
  assert.equal(await runAskCommand(["get", ask?.id], undefined), 0);
  assert.equal(output.mock.calls[0]?.arguments[0], JSON.stringify({ status: "open", answer: null, command: { machine: "member-a", folder: "/work/repo", command: "git push" },
    run: { state: "exited", exitCode: 7 } }));
  output.mock.resetCalls();
  assert.equal(await runAskCommand(["--help"], undefined), 0);
  const help = String(output.mock.calls[0]?.arguments[0]);
  for (const stated of [/--command-file <path> --machine <node> --folder <path>/u, /primary checkout/u, /can change after the post/u, /On Windows, exit loses the exit code/u, /end with the terminal/u, /MSYS_NO_PATHCONV=1/u]) {
    assert.match(help, stated);
  }
});
void test("ask post sends an inherited pane only when it is confirmed, and says whether the answer is typed in", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const asks = new Map<string, OperatorAsk["status"]>();
  const { plane, root } = await lanePlane(context, { askReplies: receiptHost(asks) });
  const body = join(root, "body.md");
  await writeFile(body, "Which plan?");
  context.mock.method(console, "log", () => undefined);
  const errors = context.mock.method(console, "error", () => undefined);
  process.env.CAIRN_ASK_RECEIPT_DIR = join(root, "receipts");
  process.env.HERDR_PANE_ID = "w1:p1";
  delete process.env.CLAUDE_JOB_DIR;
  async function post(checkPane: PaneCheck | undefined, ...flags: string[]) {
    errors.mock.resetCalls();
    const before = plane.received.length;
    const code = await runAskCommand(["post", "--crew", "build", "--title", "Plan?", "--body-file", body, ...flags], undefined, "ask", checkPane === undefined ? {} : { checkPane });
    const sent = plane.received.slice(before).filter(message => message.type === "operator.ask.request");
    const last = sent.at(-1)?.operation;
    return { code, sent: sent.length, pane: last?.action === "post" ? last.pane : undefined, said: errors.mock.calls.map(call => String(call.arguments[0])).join("\n") };
  }
  const confirmed = await post(() => Promise.resolve(undefined));
  assert.deepEqual([confirmed.code, confirmed.sent, confirmed.pane], [0, 1, "w1:p1"]);
  assert.match(confirmed.said, /the answer may be typed into pane w1:p1\. Check with: cairn ask get /u);
  const refused = await post(() => Promise.resolve({ refusal: "not-in-pane" }));
  assert.deepEqual([refused.code, refused.sent], [1, 0]);
  assert.match(refused.said, /cairn ask: Herdr does not show this session in the pane it names/u);
  // The real check: this machine's scratch config has no Herdr to ask.
  const unchecked = await post(undefined);
  assert.deepEqual([unchecked.code, unchecked.sent], [1, 0]);
  assert.match(unchecked.said, /cairn ask: Cairn could not check this session's pane with Herdr.* \(/u);
  const named = await post(() => Promise.resolve({ refusal: "not-in-pane" }), "--pane", "w9:p9");
  assert.deepEqual([named.code, named.sent, named.pane], [0, 1, "w9:p9"]);
  process.env.CLAUDE_JOB_DIR = join(root, "job");
  const background = await post(() => Promise.resolve(undefined));
  assert.deepEqual([background.code, background.sent], [1, 0]);
  assert.match(background.said, /cairn ask: This session has a Claude background session's environment/u);
  delete process.env.CLAUDE_JOB_DIR;
  delete process.env.HERDR_PANE_ID;
  const alertOnly = await post(undefined);
  assert.deepEqual([alertOnly.code, alertOnly.sent, alertOnly.pane], [0, 1, undefined]);
  assert.match(alertOnly.said, /the answer will not be typed in\. Read it with: cairn ask get /u);
});
void test("ask post --file sends the file's text as written, repeats as the same ask, and names a wrong field", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { plane, root } = await lanePlane(context, { askReplies: receiptHost(new Map()) });
  const output = context.mock.method(console, "log", () => undefined);
  const errors = context.mock.method(console, "error", () => undefined);
  delete process.env.HERDR_PANE_ID;
  const file = join(root, "ask.json");
  const ask = { id: "6F1D2C3B-4A59-4E6D-8C7B-0A1B2C3D4E5F", crew: "build", title: 'Run `git push --force` now? "$HOME" 100%',
    options: ["No, $(wait)", "Yes"], body: "Two\nlines" };
  const post = async (value: unknown, ...flags: string[]) => {
    await writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
    errors.mock.resetCalls();
    const before = plane.received.length;
    const code = await runAskCommand(["post", "--file", file, ...flags], undefined);
    return { code, said: errors.mock.calls.map(call => String(call.arguments[0])).join("\n"), sent: plane.received.slice(before).flatMap(message =>
      message.type === "operator.ask.request" && message.operation.action === "post" ? [message.operation] : []) };
  };
  const first = await post(ask);
  const again = await post(ask);
  const { id, crew, title, options, body } = first.sent[0]!;
  assert.deepEqual({ code: first.code, id, crew, title, options, body }, { code: 0, ...ask, id: ask.id.toLowerCase() });
  assert.deepEqual([again.code, again.sent[0]?.id], [0, id]);
  assert.equal(output.mock.calls.at(-1)?.arguments[0], `https://host/operator-asks/${id}`);
  const refused: [value: unknown, flags: string[], line: RegExp][] = [
    [{ ...ask, title: "t".repeat(121) }, [], /title must be one line of 1 to 120 characters/u],
    [{ ...ask, crew: "a\nb" }, [], /crew must be one line of 1 to 120 characters/u],
    [{ ...ask, options: ["o".repeat(121)] }, [], /Choices: at most 12, each one line of 1 to 120 characters/u],
    [{ ...ask, id: "one" }, [], /Invalid id: expected a UUID/u],
    [{ ...ask, id: undefined }, [], /Invalid id: expected a UUID/u],
    [{ ...ask, extra: 1 }, [], /unknown field: extra/u],
    ["{", [], /Ask file is not JSON/u],
    ["[]", [], /must hold a JSON object/u],
    [ask, ["--title", "Other"], /--file goes with ask post, without/u],
    [ask, ["--id", ask.id], /--file goes with ask post, without/u],
  ];
  for (const [value, flags, line] of refused) {
    const reply = await post(value, ...flags);
    assert.deepEqual([reply.code === 0, reply.sent.length], [false, 0], String(line));
    assert.match(reply.said, line);
  }
});
void test("ask post --file says to run the same command again after a dropped connection", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { root } = await lanePlane(context, { askReplies: receiptHost(new Map()) });
  const errors = context.mock.method(console, "error", () => undefined);
  delete process.env.HERDR_PANE_ID;
  const file = join(root, "ask.json");
  await writeFile(file, JSON.stringify({ id: "6f1d2c3b-4a59-4e6d-8c7b-0a1b2c3d4e5f", crew: "build", title: "Plan?", body: "Which plan?" }));
  const dropped: OpenPlaneConnection = async (endpoint, signal) => ({ ...await openPlaneConnection(endpoint, signal),
    waitFor: () => Promise.reject(new PlaneConnectionError("plane connection closed (1012)", { close: 1012 })) });
  assert.equal(await runAskCommand(["post", "--file", file], undefined, "ask", { open: dropped }), 1);
  assert.deepEqual(errors.mock.calls.map(call => String(call.arguments[0])),
    ["cairn ask: plane connection closed (1012)", "Post unconfirmed. Run the same command again."]);
});
