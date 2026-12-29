import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { type OperatorRulingRequestMessage, type OperatorRulingResultMessage } from "@cairn/contract";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { cardDigest } from "@cairn/contract/operator-ruling";
import { RULING_EXIT, runRulingCommand, type RulingIo } from "../src/ruling-command.ts";
import { openPlaneConnection } from "@cairn/host-service/plane-client";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";
import { launchCairnBin, REFUSE_CLI_MAIN } from "./support/installation-home-guard.mts";
import { REMOTE_NODE, startFakePlane, type FakePlaneOptions } from "./support/setup-plane.mts";

type Result = OperatorRulingResultMessage["result"];
type Reply = (operation: OperatorRulingRequestMessage["operation"]) => Result | "close" | undefined;
type RunOptions = Partial<Pick<RulingIo, "open" | "loadEndpoint" | "clock" | "deadline">>;

const entry = {
  id: "no-merge-friday", kind: "standing", rule: "Do not merge on Fridays",
  raw: { words: "no merges on friday", at: "2026-12-13T16:00:00.000Z", session: null },
  setAt: "2026-12-13T16:00:00.000Z", setBy: "operator",
} as const;
const origin = { machine: REMOTE_NODE, receivedAt: "2026-12-13T16:00:01.000Z" };
const words = { words: "done with it", at: "2026-12-13T17:00:00.000Z", session: "session-1" };

/** A deadline the test aborts by hand, recording the bound it was asked for. */
function handDeadline() {
  const controller = new AbortController();
  const requested: number[] = [];
  return { requested, abort: () => { controller.abort(); }, deadline: (milliseconds: number) => { requested.push(milliseconds); return controller.signal; } };
}

/** Writes a member config whose uplink points at `url`, with its lane credential beside it. */
async function memberEnvironment(context: TestContext, url: string, secret: string): Promise<NodeJS.ProcessEnv> {
  const root = await mkdtemp(join(tmpdir(), "cairn-ruling-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const config = buildInstallConfig({ role: "member", nodeId: REMOTE_NODE, environment, uplinkUrl: url });
  for (const [path, value] of [[resolveConfigFilePath(environment), config], [config.connector!.uplink.credentialPath, { nodeId: REMOTE_NODE, secret }]] as const) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  }
  return environment;
}

/** A fake plane host; a reply of undefined leaves the ruling request unanswered, and "close" drops the socket. */
async function rulingHost(context: TestContext, reply: Reply, options: Pick<FakePlaneOptions, "silentHello" | "onRequest"> = {}) {
  const secret = randomBytes(32).toString("base64url");
  const requests: OperatorRulingRequestMessage[] = [];
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", ...options, rulingReplies: message => {
    requests.push(message);
    const result = reply(message.operation);
    if (result === "close") plane.closePeers();
    return result === undefined || result === "close" ? [] : [{ type: "operator.ruling.result", requestId: message.requestId, result }];
  } });
  context.after(plane.close);
  return { requests, plane, environment: await memberEnvironment(context, plane.endpoint.url, secret) };
}

async function run(args: readonly string[], environment: NodeJS.ProcessEnv, stdin: string | NodeJS.ReadableStream = "", options: RunOptions = {}) {
  const printed: string[] = [];
  const warned: string[] = [];
  const exitCode = await runRulingCommand(args, { stdin: typeof stdin === "string" ? Readable.from([stdin]) : stdin, environment, ...options,
    print: text => { printed.push(text); return Promise.resolve(); }, warn: line => { warned.push(line); } });
  assert.equal(printed.length, 1);
  return { exitCode, output: JSON.parse(printed[0]!) as Record<string, unknown>, warned };
}

void test("each ruling operation goes to the host from stdin and prints the host's result", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const stored = { entry, origin, revision: 4, changed: true } as const;
  const { requests, environment } = await rulingHost(context, operation => {
    if (operation.action === "list") return operation.cursor === undefined
      ? { kind: "list", storeId: "store-1", revision: 4, entries: [{ entry, origin }], nextOffset: 1 }
      : { kind: "list", storeId: "store-1", revision: 4, entries: [{ entry: { ...entry, id: "second" }, origin }], nextOffset: null };
    if (operation.action === "import") return { kind: "import", storeId: "store-1", revision: 5, imported: 1, unchanged: 0 };
    return { kind: "entry", ...stored };
  });
  const cases = [
    { args: ["list", "--json", "--include-ended"], stdin: "", operations: [{ action: "list", includeEnded: true },
      { action: "list", includeEnded: true, cursor: { storeId: "store-1", revision: 4, offset: 1 } }],
    result: { kind: "list", storeId: "store-1", revision: 4, entries: [{ entry, origin }, { entry: { ...entry, id: "second" }, origin }] } },
    { args: ["add", "--json"], payload: { entry }, result: { kind: "entry", ...stored } },
    { args: ["clear", "--json"], payload: { id: entry.id, setAt: entry.setAt, clearedAt: "2026-12-13T18:00:00.000Z" }, result: { kind: "entry", ...stored } },
    { args: ["retire", "--json"], payload: { id: entry.id, retired: words }, result: { kind: "entry", ...stored } },
    { args: ["scope", "--json"], payload: { id: entry.id, scope: ["cairn"] }, result: { kind: "entry", ...stored } },
    { args: ["import", "--json"], payload: { entries: [entry] }, result: { kind: "import", storeId: "store-1", revision: 5, imported: 1, unchanged: 0 } },
  ];
  for (const { args, payload, operations, result } of cases) {
    requests.splice(0);
    const { exitCode, output } = await run(args, environment, payload === undefined ? "" : JSON.stringify(payload));
    assert.deepEqual({ exitCode, output }, { exitCode: 0, output: { ok: true, result } }, args[0]);
    assert.deepEqual(requests.map(request => request.operation), operations ?? [{ ...payload, action: args[0] }], args[0]);
  }
});

void test("ruling refusals print a stable code and exit with its status", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  let listPages = "changed" as "changed" | "refused";
  const { environment, requests } = await rulingHost(context, operation => {
    if (operation.action === "list") {
      if (operation.cursor === undefined) return { kind: "list", storeId: "store-1", revision: 4, entries: [{ entry, origin }], nextOffset: 1 };
      return listPages === "changed" ? { kind: "list", storeId: "store-1", revision: 5, entries: [{ entry: { ...entry, id: "second" }, origin }], nextOffset: null }
        : { kind: "error", code: "conflict", detail: "Rulings changed. Restart the list." };
    }
    if (operation.action === "clear") return "close";
    return operation.action === "scope" ? { kind: "error", code: "not-host" } : { kind: "error", code: "conflict", detail: "An active ruling already uses this id" };
  });
  const unconfigured = { HOME: environment.HOME, XDG_CONFIG_HOME: join(environment.HOME!, "missing"), XDG_STATE_HOME: environment.XDG_STATE_HOME };
  const closed = await startFakePlane({ statuses: [], path: "/lane" });
  await closed.close();
  const unreachable = await memberEnvironment(context, closed.endpoint.url, randomBytes(32).toString("base64url"));
  const stalledWriter = new PassThrough();
  type Row = { name: string; args: string[]; stdin?: string | PassThrough; env: NodeJS.ProcessEnv; exitCode: number; code: string; reason?: string;
    attempts: number | "default open"; pages?: typeof listPages; loadEndpoint?: RulingIo["loadEndpoint"]; sendThrows?: boolean };
  const clearPayload = JSON.stringify({ id: entry.id, setAt: entry.setAt, clearedAt: "2026-12-13T18:00:00.000Z" });
  const rows: Row[] = [
    { name: "a payload passed without --json", args: ["add"], stdin: JSON.stringify({ entry }), env: environment, exitCode: 2, code: "invalid", attempts: 0 },
    { name: "a payload that is not JSON", args: ["add", "--json"], stdin: "{entry", env: environment, exitCode: 2, code: "invalid", attempts: 0 },
    { name: "an operation the contract rejects", args: ["retire", "--json"], stdin: JSON.stringify({ id: entry.id }), env: environment, exitCode: 2, code: "invalid", attempts: 0 },
    { name: "a stdin writer that never finishes", args: ["add", "--json", "--timeout-ms", "100"], stdin: stalledWriter, env: environment, exitCode: 2, code: "invalid", attempts: 0 },
    { name: "a machine with no Cairn config", args: ["list", "--json"], env: unconfigured, exitCode: 3, code: "not-configured", reason: "connection-config", attempts: 0 },
    { name: "a config load that never finishes", args: ["list", "--json", "--timeout-ms", "100"], env: environment, exitCode: 4, code: "host-unreachable", reason: "timeout", attempts: 0,
      loadEndpoint: () => new Promise(() => undefined) },
    { name: "an uplink that reaches a sidecar that is not the host", args: ["scope", "--json"], stdin: JSON.stringify({ id: entry.id, scope: ["cairn"] }), env: environment, exitCode: 3, code: "not-configured", reason: "not-host", attempts: 1 },
    { name: "a host that closes the socket after receiving a change", args: ["clear", "--json"], stdin: clearPayload, env: environment, exitCode: 4, code: "host-unreachable", reason: "unconfirmed", attempts: 1 },
    { name: "a socket that fails while the change is sent", args: ["clear", "--json"], stdin: clearPayload, env: environment, exitCode: 4, code: "host-unreachable", reason: "closed", attempts: 1, sendThrows: true },
    { name: "the host refusing the change", args: ["add", "--json"], stdin: JSON.stringify({ entry }), env: environment, exitCode: 5, code: "refused", reason: "conflict", attempts: 1 },
    { name: "the host changing the list between pages", args: ["list", "--json"], env: environment, exitCode: 5, code: "refused", reason: "conflict", attempts: 1, pages: "changed" },
    { name: "the host refusing a later list page", args: ["list", "--json"], env: environment, exitCode: 5, code: "refused", reason: "conflict", attempts: 1, pages: "refused" },
    { name: "a host that is not listening", args: ["list", "--json"], env: unreachable, exitCode: 4, code: "host-unreachable", reason: "connect-failed", attempts: "default open" },
  ];
  for (const row of rows) {
    requests.splice(0);
    listPages = row.pages ?? listPages;
    let attempts = 0;
    const options: RunOptions = { ...(row.loadEndpoint === undefined ? {} : { loadEndpoint: row.loadEndpoint }),
      ...(row.attempts === "default open" ? {} : { open: async (endpoint, signal) => {
        attempts += 1;
        const connection = await openPlaneConnection(endpoint, signal);
        return row.sendThrows === true ? { ...connection, send: () => { throw new Error("socket is not open"); } } : connection;
      } }) };
    const { exitCode, output, warned } = await run(row.args, row.env, row.stdin, options);
    assert.deepEqual({ exitCode, ok: output.ok, code: output.code, reason: output.reason, result: output.result },
      { exitCode: row.exitCode, ok: false, code: row.code, reason: row.reason, result: undefined }, row.name);
    assert.equal(warned.length, 1, row.name);
    if (row.attempts !== "default open") assert.equal(attempts, row.attempts, row.name);
    if (row.exitCode === 2) assert.deepEqual(requests, [], row.name);
  }
  assert.equal(stalledWriter.isPaused(), true, "a timed-out stdin read leaves stdin paused so it holds no process open");
});

void test("a host that never acks the hello returns host-unreachable once --timeout-ms passes", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const bound = handDeadline();
  const { environment } = await rulingHost(context, () => undefined, { silentHello: true, onRequest: message => { if (message.type === "hello") bound.abort(); } });
  const { exitCode, output } = await run(["list", "--json", "--timeout-ms", "200"], environment, "", { deadline: bound.deadline });
  assert.deepEqual({ exitCode, output, requested: bound.requested },
    { exitCode: 4, output: { ok: false, code: "host-unreachable", reason: "timeout", message: "Timed out waiting for the host" }, requested: [200] });
});

void test("a host that acks the hello but never replies ends the wait, and an unanswered change is unconfirmed", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  let bound = handDeadline();
  const { environment, requests } = await rulingHost(context, () => { bound.abort(); return undefined; });
  const outcomes = [];
  for (const args of [["list", "--json"], ["add", "--json"]]) {
    bound = handDeadline();
    const { exitCode, output } = await run(args, environment, args[0] === "add" ? JSON.stringify({ entry }) : "", { deadline: bound.deadline });
    outcomes.push({ exitCode, code: output.code, reason: output.reason });
  }
  assert.deepEqual(outcomes, [{ exitCode: 4, code: "host-unreachable", reason: "timeout" }, { exitCode: 4, code: "host-unreachable", reason: "unconfirmed" }]);
  assert.deepEqual(requests.map(request => request.operation.action), ["list", "add"]);
});

void test("a wait past two seconds prints one progress line on stderr and stdout stays one JSON line", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  let now = 0;
  const scheduled: { callback: () => void; at: number }[] = [];
  const clock = { now: () => now, schedule: (callback: () => void, milliseconds: number) => {
    const timer = { callback, at: milliseconds };
    scheduled.push(timer);
    return () => { scheduled.splice(scheduled.indexOf(timer), 1); };
  } };
  const bound = handDeadline();
  const { environment } = await rulingHost(context, () => {
    now = 2_000;
    for (const timer of scheduled.filter(pending => pending.at <= now)) timer.callback();
    bound.abort();
    return undefined;
  });
  const { exitCode, warned } = await run(["list", "--json"], environment, "", { clock, deadline: bound.deadline });
  assert.equal(exitCode, 4);
  assert.deepEqual(warned, ["cairn ruling: Waiting for the host (2s)", "cairn ruling: Timed out waiting for the host"]);
});

void test("a config load that rejects after the deadline already passed still prints the timeout and leaves no unhandled rejection", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const bound = handDeadline();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    let rejectLoad: (error: Error) => void = () => undefined;
    const loadEndpoint = (): Promise<never> => {
      bound.abort();
      return new Promise<never>((_resolve, reject) => { rejectLoad = reject; });
    };
    const { exitCode, output } = await run(["list", "--json"], {}, "", { deadline: bound.deadline, loadEndpoint });
    rejectLoad(new Error("config load failed late"));
    await new Promise(resolve => { setImmediate(resolve); });
    assert.deepEqual({ exitCode, output, unhandled },
      { exitCode: 4, output: { ok: false, code: "host-unreachable", reason: "timeout", message: "Timed out waiting for the host" }, unhandled: [] });
  } finally { process.off("unhandledRejection", onUnhandled); }
});

void test("RULING_EXIT maps each refusal code to its exit status and nothing else", () => {
  assert.deepEqual({ ...RULING_EXIT }, { invalid: 2, "not-configured": 3, "host-unreachable": 4, refused: 5 });
});

void test("the cairn entry exits with the refusal JSON when the stdin writer never closes", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-ruling-entry-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const entryPoint = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
  const { child, exited } = launchCairnBin(process.execPath, [...REFUSE_CLI_MAIN, entryPoint, "ruling", "add", "--json", "--timeout-ms", "200"], environment);
  context.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  const stdinErrors: Error[] = [];
  child.stdin.on("error", (error: Error) => { stdinErrors.push(error); });
  child.stdin.write("{");
  const bound = AbortSignal.timeout(BACKUP_TEST_HANG_CEILING_MILLISECONDS);
  const ended = await Promise.race([exited, new Promise<never>((_resolve, reject) => {
    bound.addEventListener("abort", () => { reject(new Error("timed out waiting for the cairn ruling process to exit")); }, { once: true });
  })]);
  assert.deepEqual({ ended, output: JSON.parse(stdout) as unknown },
    { ended: { code: 2, signal: null }, output: { ok: false, code: "invalid", message: "Timed out reading stdin" } });
});

void test("ruling list without --json asks for the messages and prints each of the operator's texts first", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const receipts: Extract<Result, { kind: "list" }>["entries"][number]["receipts"] =
    { raw: { result: "found", how: "said", text: "please, no merges on friday" }, earlier: [] };
  const { requests, environment } = await rulingHost(context, () => ({ kind: "list", storeId: "store-1", revision: 4, nextOffset: null,
    entries: [{ entry, origin, receipts }, { entry: { ...entry, id: "second", retired: words }, origin, textsLeftOut: true }] }));
  const printed: string[] = [];
  const exitCode = await runRulingCommand(["list"], { stdin: Readable.from([]), environment,
    print: text => { printed.push(text); return Promise.resolve(); }, warn: () => undefined });
  assert.equal(exitCode, 0);
  assert.deepEqual(requests.map(request => request.operation), [{ action: "list", includeEnded: false, withTexts: true }]);
  assert.equal(printed.join(""), [
    "no-merge-friday (standing)",
    '  Words: "no merges on friday"',
    '  Rule: "Do not merge on Fridays"',
    "  Check: found (said)",
    '  Whole message: "please, no merges on friday"',
    "",
    "second (standing, ended)",
    "  Messages left out: too long for one reply (cairn receipt check shows one)",
    '  Words: "no merges on friday"',
    '  Rule: "Do not merge on Fridays"',
    "  Check: not checked",
    '  Ended with: "done with it"',
    "  Check: not checked",
  ].join("\n") + "\n");
});

void test("plain ruling list withholds key-shaped text in each ruling field", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const key = ["ghp", "a".repeat(36)].join("_");
  const card = { ...entry, rule: key, raw: { ...entry.raw, words: key } };
  const scoped = { ...card, scope: ["crew"] };
  const keyed = {
    ...scoped, confirmed: { ...words, words: key, card: cardDigest(scoped) },
    earlierScopes: [{ confirmed: { ...words, words: key, card: cardDigest(card) } }],
    retired: { ...words, words: key },
  };
  const { environment } = await rulingHost(context, () => ({
    kind: "list", storeId: "store-1", revision: 4, nextOffset: null, entries: [{ entry: keyed, origin }],
  }));
  const printed: string[] = [];
  const exitCode = await runRulingCommand(["list", "--include-ended"], { stdin: Readable.from([]), environment,
    print: text => { printed.push(text); return Promise.resolve(); }, warn: () => undefined });
  assert.equal(exitCode, 0);
  const output = printed.join("");
  assert.equal(output.includes(key), false);
  for (const label of ["Words", "Rule", "Yes to the card", "Earlier yes", "Ended with"]) {
    assert.equal(output.includes(`  ${label}: withheld, it holds a key\n`), true, label);
  }
});

void test("plain ruling list says when clearing words were not stored", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { environment } = await rulingHost(context, () => ({
    kind: "list", storeId: "store-1", revision: 4, nextOffset: null,
    entries: [{ entry: { ...entry, clearedAt: words.at }, origin,
      receipts: { raw: { result: "not-checked" }, ended: { result: "not-checked" }, earlier: [] } }],
  }));
  const printed: string[] = [];
  const exitCode = await runRulingCommand(["list", "--include-ended"], { stdin: Readable.from([]), environment,
    print: text => { printed.push(text); return Promise.resolve(); }, warn: () => undefined });
  assert.equal(exitCode, 0);
  assert.match(printed.join(""), /^ {2}Ended with: not stored$/mu);
});

void test("plain ruling list distinguishes clearing words left out from words not stored", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const cleared = { entry: { ...entry, clearedAt: words.at }, origin,
    receipts: { raw: { result: "not-checked" }, ended: { result: "not-checked" }, earlier: [] } } satisfies Extract<Result, { kind: "list" }>["entries"][number];
  const { environment } = await rulingHost(context, () => ({
    kind: "list", storeId: "store-1", revision: 4, nextOffset: null,
    entries: [{ ...cleared, textsLeftOut: true }, { ...cleared, entry: { ...cleared.entry, id: "second" } }],
  }));
  const printed: string[] = [];
  const exitCode = await runRulingCommand(["list", "--include-ended"], { stdin: Readable.from([]), environment,
    print: text => { printed.push(text); return Promise.resolve(); }, warn: () => undefined });
  assert.equal(exitCode, 0);
  assert.deepEqual(printed.join("").match(/^ {2}Ended with: .*$/gmu), ["  Ended with: left out", "  Ended with: not stored"]);
});
