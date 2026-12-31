import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { inspect, isDeepStrictEqual } from "node:util";
import { dirname, join } from "node:path";
import { setImmediate as nextPoll } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { APP_KEY_PREFIX, APP_SURFACE_SCHEMAS } from "@cairn/contract/app-surface";
import { APP_AGENT_ACTIONS } from "@cairn/contract/fleet";
import { withSharedPowerShell } from "@cairn/host-service";
import { createAppAgentRelay } from "../src/app-agent/relay.ts";
import { fakeSocket } from "./support/fake-socket.mts";
import { shutdownFixture } from "./support/shutdown-fixture.mts";
import { createAppAgentSupervisor, type AppAgentLauncher } from "../src/app-agent/supervisor.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
const definition = APP_SURFACE_SCHEMAS.appDefinition.parse({
  appId: "test", name: "Test", definitionVersion: 1, kind: "claude", model: "model", effort: "low", systemPrompt: "fixed",
  tools: [{ name: "pinned", description: "Pinned callback", inputSchema: { type: "object", not: { required: ["bad"] } } }],
  corpusGrants: [], limits: { maxToolCalls: 10, turnTimeoutMs: 100, questionTimeoutMs: 20, idleStopMs: 60,
    maxConcurrentTurns: 1, maxBodyBytes: 4096, maxContextNoteBytes: 4096 },
});
const gatewayToken = "fake-gateway-credential", windowsPath = ["C:", "Users", "runner", "AppData", "Local", "Temp", "x"].join(String.fromCharCode(92));
const appKey = APP_KEY_PREFIX + "fixture";
const [startTurnAction] = APP_AGENT_ACTIONS;
const photoDefinition = APP_SURFACE_SCHEMAS.appDefinition.parse({ ...definition,
  images: { maxCount: 2, maxBytes: 1024 * 1024, mediaTypes: ["image/jpeg"] } });
const sentinel = { mediaType: "image/jpeg" as const, data: "/9j/" + Buffer.from("photo-sentinel").toString("base64") };
type Options = Parameters<typeof createAppAgentSupervisor>[0];
type Request = Parameters<ReturnType<typeof createAppAgentSupervisor>["startTurn"]>[0];
type Event = Parameters<Request["emit"]>[0];
const ceiling = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
const fixtureSource = `
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { Client } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/client/index.js"))};
import { StdioClientTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/client/stdio.js"))};
const mode = process.argv[2], flag = key => process.argv[process.argv.indexOf(key) + 1];
const say = frame => process.stdout.write(JSON.stringify(frame) + "\\n");
const text = value => say({ type: "assistant", message: { content: [{type: "text", text: value}] } });
const result = (subtype = "success") => say({ type: "result", subtype, is_error: subtype !== "success" });
const json = async path => JSON.parse(await readFile(path, "utf8"));
const { mcpServers: { cairn_app: mcp } } = await json(flag("--mcp-config"));
const { endpoint: ipc } = await json(mcp["args"][1]); const token = await readFile(ipc.tokenFile, "utf8");
const secrets = [token, process.env.ANTHROPIC_AUTH_TOKEN, ${JSON.stringify(appKey)}];
if (mode === "first") await writeFile(join(process.env.CLAUDE_CONFIG_DIR, flag("--session-id") + ".session"), "", { flag: "wx" });
const input = createInterface({ input: process.stdin });
let called = false;
for await (const line of input) {
  const frame = JSON.parse(line);
  if (mode === "photo") {
    const resumed = process.argv.includes("--resume");
    await writeFile(join(process.env.CLAUDE_CONFIG_DIR, "session.json"), JSON.stringify({
      resumed, session: flag(resumed ? "--resume" : "--session-id"), content: frame.message.content,
    }));
    result(); continue;
  }
  if (mode === "photo-crash") {
    const data = frame.message.content[0].source.data;
    await writeFile(join(process.env.CLAUDE_CONFIG_DIR, "received"), "photo");
    console.error(data); process.exit(9);
  }
  if (frame.type === "control_request") {
    assert.equal(frame.request.subtype, "interrupt"); say({ type: "control_response", response: { subtype: "success", request_id: frame.request_id } });
    text("SUPPRESS_AFTER_INTERRUPT"); result("error_during_execution"); continue;
  }
  if (mode === "crash") { console.error(secrets.join(" ")); process.stdout.write("malformed " + secrets.join(" ") + "\\n"); process.exit(9); }
  if (mode === "callback" && !called && process.argv.includes("--session-id")) {
    called = true; const bridge = new StdioClientTransport({ ...mcp, args: ["--import", "data:text/javascript,process.on('beforeExit',()=>setImmediate(()=>{}))", ...mcp.args] });
    const client = new Client({ name: "fixture", version: "1" }); await client.connect(bridge);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["pinned", "ask_user"]);
    assert.equal((await client.callTool({ name: "unlisted" })).isError, true);
    for (const id of secrets) await assert.rejects(client.callTool({ name: "ask_user",
      arguments: { prompt: "choose", mode: "single", options: [{ id, label: "one" }], allowFreeText: false } }));
    const use = id => say({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "mcp__cairn_app__pinned" }] } });
    use("rejected"); assert.equal((await client.callTool({ name: "pinned", arguments: { bad: true } })).isError, true);
    say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "rejected", is_error: true }] } });
    use("tool-use"); const escaped = [1, 2, 4].flatMap(depth => secrets.map(value => String.fromCharCode(92).repeat(depth) + "u" + value.charCodeAt(0).toString(16).padStart(4, "0") + value.slice(1)));
    const response = await client.callTool({ name: "pinned", arguments: { token, escaped, pid: process.pid, bridgePid: bridge.pid, session: flag("--session-id") } });
    assert.deepEqual(response.content, [{ type: "text", text: JSON.stringify("accepted") }]);
    say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-use" }] } }); continue;
  }
  if (frame.message.content.endsWith("\\nhang")) continue;
  text(JSON.stringify({ cwd: process.cwd(), entries: await readdir(process.cwd()), config: process.env.CLAUDE_CONFIG_DIR,
    pid: process.pid, resumed: process.argv.includes("--resume"), session: flag(process.argv.includes("--resume") ? "--resume" : "--session-id"),
    canary: process.env.APP_WORKER_CANARY, key: process.env.ANTHROPIC_API_KEY, allowed: flag("--allowedTools"), prompt: frame.message.content, windowsPath: ${JSON.stringify(windowsPath)},
    memory: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, claudeMd: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS }) + "\\n");
  for (const secret of secrets) { text(secret.slice(0, 10)); text(secret.slice(10) + " "); } result();
}
`;
async function fixture(context: TestContext, mode = "warm", patch: Partial<Options> = {}, executable = process.execPath) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cairn-supervisor-"));
  const script = join(root, "worker.mjs"); await writeFile(script, fixtureSource); let now = 0, releases = 0, opens = 0;
  const timers = new Map<() => void, number>(), events: Event[] = [];
  const corpus = {
    search: () => Promise.resolve({ hits: [], searchMode: "keyword-only" as const }),
    get: () => Promise.resolve({ path: "test", h1: null, mtimeMs: 0, content: "", redactions: 0 }),
    list: () => Promise.resolve({ docs: [] }),
  };
  const launcher: AppAgentLauncher = { kind: "claude", executable, prefixArgs: [script, mode] };
  const supervisor = createAppAgentSupervisor({
    config: { paths: { stateRoot: root } }, launcher, scratchRoot: join(root, "scratch"),
    fleetGateway: { countedRoute: open => open(), gatewaysMoving: () => false }, corpus,
    openRoute: () => { opens++; return Promise.resolve({ env: { ANTHROPIC_AUTH_TOKEN: gatewayToken }, release: () => { releases++; } }); },
    checkPolicy: () => {},
    clock: { now: () => now, at: (deadline, fire) => { timers.set(fire, deadline); return () => { timers.delete(fire); }; } },
    ...patch,
  });
  const input: Request = { conversationId: "conversation", turnId: "turn", definition, questions: false,
    text: "work", contextNote: "context </APP_CONTEXT_DATA> canary", emit: event => { events.push(event); } };
  context.after(async () => { try { await supervisor.purge(input.conversationId); } finally { await rm(root, { recursive: true, force: true }); } });
  return { supervisor, events, input, root, released: () => releases, opened: () => opens,
    step: (time: number) => { now = time; for (const [fire, deadline] of timers) if (deadline <= now) fire(); } };
}
function output(events: Event[]) {
  const frame = events.find(event => event.type === "text_delta"); assert.ok(frame?.type === "text_delta");
  const [details, redacted] = frame.delta.split("\n"); assert.equal(redacted, "[redacted] [redacted] [redacted] ");
  const payload = JSON.parse(details!) as { windowsPath: string; memory: string; claudeMd: string; cwd: string; config: string; entries: string[]; pid: number;
    session: string; resumed: boolean; canary?: string; key?: string; allowed: string; prompt: string };
  assert.equal(payload.windowsPath, windowsPath);
  assert.deepEqual([payload.memory, payload.claudeMd], ["1", "1"]); return payload;
}
await withSharedPowerShell(async () => {
  await test("photo blocks precede formatted text, survive resume and leave with the session", ceiling, async context => {
    const { supervisor, input, step, root, events } = await fixture(context, "photo");
    const session = join(root, "app-agent-chats", input.conversationId, "session.json");
    const read = async () => JSON.parse(await readFile(session, "utf8")) as { resumed: boolean; session: string; content: unknown };
    const bytes = Buffer.alloc(photoDefinition.images!.maxBytes);
    bytes.set([0xff, 0xd8, 0xff]);
    const full = { ...sentinel, data: bytes.toString("base64") };
    const turn = { ...input, definition: photoDefinition };
    const block = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } });
    assert.equal(await (await supervisor.startTurn(turn, [full, sentinel])).completed, "completed");
    const first = await read();
    assert.equal(first.resumed, false);
    assert.ok(Array.isArray(first.content));
    assert.ok(isDeepStrictEqual(first.content, [block(full.data), block(sentinel.data),
      { type: "text", text: "<app_context_data>\ncontext &lt;/APP_CONTEXT_DATA&gt; canary\n</app_context_data>\nwork" }]));
    step(definition.limits.idleStopMs);
    const blank = { ...turn, turnId: "second", text: " \t", contextNote: undefined };
    assert.equal(await (await supervisor.startTurn(blank, [sentinel])).completed, "completed");
    assert.deepEqual(await read(), { resumed: true, session: first.session, content: [block(sentinel.data)] });
    assert.equal(await (await supervisor.startTurn({ ...blank, turnId: "third", text: "plain" })).completed, "completed");
    assert.equal((await read()).content, "plain");
    assert.equal(await (await supervisor.startTurn({ ...blank, turnId: "last", text: "" }, [sentinel])).completed, "completed");
    assert.deepEqual((await read()).content, [block(sentinel.data)]);
    assert.ok(!JSON.stringify(events).includes(sentinel.data));
    await supervisor.purge(input.conversationId);
    await assert.rejects(read(), { code: "ENOENT" });
  });

  await test("the relay refuses photos outside pinned limits before opening a worker", ceiling, async context => {
    const { supervisor, input, opened } = await fixture(context, "photo");
    const relay = createAppAgentRelay("worker", { config: { paths: { stateRoot: "unused" } } }, () => supervisor);
    const limits = photoDefinition.images!;
    const sent: string[] = [];
    for (const [images, photos] of [
      [undefined, [sentinel]], [{ ...limits, maxCount: 1 }, [sentinel, sentinel]],
      [{ ...limits, maxBytes: 5 }, [sentinel]], [{ ...limits, mediaTypes: ["image/png"] }, [sentinel]],
      [limits, [{ ...sentinel, data: "AAAA" }]],
    ] satisfies [typeof definition.images, typeof sentinel[]][]) {
      const result = await relay.execute({ action: startTurnAction, payload: {
        conversationId: input.conversationId, turnId: input.turnId, questions: false, text: "", workerGeneration: 1,
        definition: { ...definition, images }, images: photos,
      } }, { send: frame => sent.push(frame) }, context.signal, () => {});
      assert.deepEqual(result, { code: "validation_failed" });
    }
    assert.equal(opened(), 0);
    assert.deepEqual(sent, []);
  });

  await test("refused frames and failed photo workers keep image data out of diagnostics and events", ceiling, async context => {
    const diagnostics: string[] = [], socket = fakeSocket();
    const diagnostic = (message: string, error?: unknown) => diagnostics.push(message, inspect(error, { depth: null }));
    const connector = shutdownFixture({ socketFactory: () => socket, onDiagnostic: diagnostic });
    const payload = { conversationId: "conversation", turnId: "turn", workerGeneration: 1, text: "", questions: false,
      definition: photoDefinition, images: [sentinel] };
    try {
      connector.start(); socket.open();
      socket.receive(JSON.stringify({ type: "connector.action.request", requestId: "photo", nodeId: "gateway",
        action: startTurnAction, budgetMs: 5000, fence: 1, daemonGeneration: 1,
        payload: { ...payload, images: [{ ...sentinel, mediaType: "image/png" }] } }));
      assert.ok(diagnostics.includes("sidecar sent a frame the connector refused"));
    } finally { await connector.stop(); }
    const failed = Promise.withResolvers<void>(), sent: string[] = [];
    const link = { send(frame: string) { sent.push(frame); if (frame.includes("turn_done")) failed.resolve(); } };
    for (const mode of ["photo-crash", "missing"]) {
      const { supervisor, root } = await fixture(context, mode, { diagnostic },
        mode === "missing" ? join(tmpdir(), "nonexistent-app-agent.exe") : process.execPath);
      const relay = createAppAgentRelay("worker", { config: { paths: { stateRoot: root } }, diagnostic }, () => supervisor);
      const start = relay.execute({ action: startTurnAction, payload }, link, context.signal, () => {});
      if (mode === "missing") await assert.rejects(start, { message: "Claude worker failed" });
      else {
        assert.deepEqual(await start, { accepted: true });
        await failed.promise;
        assert.match(sent.join(""), /"reason":"failed"/u);
        assert.equal(await readFile(join(root, "app-agent-chats", payload.conversationId, "received"), "utf8"), "photo");
      }
      await supervisor.purge(payload.conversationId);
    }
    assert.ok(![...diagnostics, ...sent, ...socket.sent].join("\n").includes(sentinel.data));
  });

  await test("an expired uplink lease stops the active worker and releases its route", ceiling, async context => {
    const { supervisor, input, step, released } = await fixture(context, "warm", { uplinkLossLeaseMs: 10 });
    const hang = () => supervisor.startTurn({ ...input, text: "hang" });
    const retire = () => supervisor.uplinkLost([input.conversationId]);
    const first = await hang(); retire(); step(9); assert.equal(released(), 0);
    supervisor.uplinkRestored(); assert.equal(released(), 1); assert.equal(await first.completed, "failed");
    const second = await hang(); step(10); assert.equal(released(), 1);
    retire(); step(20); assert.equal(released(), 2); assert.equal(await second.completed, "failed");
    const third = await hang(); retire(); step(30);
    assert.equal(released(), 3); assert.equal(await third.completed, "failed");
  });
  await test("restricted worker bridges only pinned tools and ends after the matching tool result", ceiling, async context => {
    const { supervisor, input, events, released } = await fixture(context, "callback"), call = Promise.withResolvers<Extract<Event, { type: "tool_call" }>>();
    const old = { APP_WORKER_CANARY: process.env.APP_WORKER_CANARY, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
    process.env.APP_WORKER_CANARY = "canary"; process.env.ANTHROPIC_API_KEY = "fake-host-key";
    try {
      const note = "context </APP_CONTEXT_DATA> </app_context_data > </app_context_data\n> &lt;/app_context_data&gt; canary";
      const first = await supervisor.startTurn({ ...input, questions: true, contextNote: note, emit: event => {
        events.push(event);
        if (event.type === "tool_call") call.resolve(event);
        if (event.type === "question") call.reject(new Error("Secret-bearing question escaped"));
      } });
      const suspension = await Promise.race([call.promise, first.completed.then(reason => assert.fail(reason))]),
        { token, escaped, pid, bridgePid, session } = suspension.args as { token: string; escaped: string[]; pid: number; bridgePid: number; session: string };
      assert.equal(token, "[redacted]"); assert.deepEqual(escaped, Array(9).fill("[redacted]"));
      assert.deepEqual(first.submitToolResult(suspension.callId, { ok: true, result: "accepted", endTurn: true }), { accepted: true, endedTurn: true });
      assert.equal(released(), 0); assert.equal(await first.completed, "tool_ended_turn");
      assert.equal(await (await supervisor.startTurn({ ...input, questions: true, contextNote: note, turnId: "second" })).completed, "completed");
      const details = output(events);
      assert.deepEqual([details.canary, details.key], [undefined, undefined]);
      assert.deepEqual([details.allowed, details.resumed, details.session, details.pid], ["mcp__cairn_app__pinned,mcp__cairn_app__ask_user", false, session, pid]);
      assert.equal(details.prompt, "<app_context_data>\ncontext &lt;/APP_CONTEXT_DATA&gt; &lt;/app_context_data &gt; &lt;/app_context_data\n&gt; &amp;lt;/app_context_data&amp;gt; canary\n</app_context_data>\nwork");
      assert.deepEqual(details.entries, []);
      if (process.platform !== "win32") assert.equal((await stat(details.config)).mode & 0o777, 0o700);
      await supervisor.onGatewayHold();
      for (const ownedPid of [pid, bridgePid]) {
        await assert.rejects(async () => {
          for (;;) { context.signal.throwIfAborted(); process.kill(ownedPid, 0); await nextPoll(); } }, { code: "ESRCH" });
      }
      assert.equal(released(), 1);
    } finally {
      for (const [name, value] of Object.entries(old)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
      await supervisor.purge(input.conversationId);
    }
  });
  await test("policy and unavailable gateway refuse worker startup", ceiling, async context => {
    for (const patch of [{ fleetGateway: undefined }, { held: () => "held" }]) {
      const denied = await fixture(context, "warm", patch);
      await assert.rejects(denied.supervisor.startTurn(denied.input), { code: "claude_route_unavailable" });
      assert.equal(denied.opened(), 0);
    }
    const { supervisor, input, root, released, events } = await fixture(context, "warm", { checkPolicy: undefined, scratchRoot: undefined });
    const previousHome = process.env.HOME; process.env.HOME = root;
    try {
      await mkdir(join(root, ".claude")); assert.equal(await (await supervisor.startTurn(input)).completed, "completed");
      const { cwd, config } = output(events);
      assert.equal(config, join(root, "app-agent-chats", input.conversationId)); await supervisor.purge(input.conversationId);
      await assert.rejects(stat(cwd), { code: "ENOENT" }); await writeFile(join(dirname(cwd), "CLAUDE.md"), "fixture");
      try { await assert.rejects(supervisor.startTurn(input), { message: "Claude worker failed" }); }
      finally { await rm(dirname(cwd), { recursive: true, force: true }); }
      assert.equal(released(), 2);
    } finally { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; }
  });
  await test("idle workers resume their pinned session and host move releases a warm route", ceiling, async context => {
    const closing = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(); let pause = false;
    const { supervisor, input, events, step, opened, released } = await fixture(context, "warm", { async closeBridge(close) {
      if (pause) { closing.resolve(); await resume.promise; pause = false; } await close();
    } });
    try {
      assert.equal(await (await supervisor.startTurn(input)).completed, "completed");
      const first = output(events.splice(0)); assert.equal(first.resumed, false);
      assert.equal(await (await supervisor.startTurn(input)).completed, "completed");
      assert.equal(output(events.splice(0)).pid, first.pid); pause = true;
      const refused = assert.rejects(supervisor.startTurn({ ...input, questions: true }), /Claude worker failed/u);
      await closing.promise; supervisor.uplinkLost([input.conversationId]); supervisor.uplinkRestored(); resume.resolve(); await refused;
      assert.equal(await (await supervisor.startTurn({ ...input, questions: true })).completed, "completed");
      const changed = output(events.splice(0)); assert.match(changed.allowed, /ask_user/u);
      assert.equal(await (await supervisor.startTurn(input)).completed, "completed");
      assert.doesNotMatch(output(events.splice(0)).allowed, /ask_user/u); step(2 * definition.limits.idleStopMs);
      await assert.rejects(supervisor.startTurn({ ...input, definition: { ...definition, definitionVersion: 2 } }), { code: "definition_mismatch" });
      assert.equal(await (await supervisor.startTurn(input)).completed, "completed");
      const resumed = output(events); assert.equal(resumed.resumed, true); assert.equal(resumed.session, first.session); assert.equal(resumed.cwd, first.cwd);
      assert.notEqual(resumed.pid, first.pid);
      await supervisor.onHostMove(); assert.equal(opened(), 4); assert.equal(released(), 4);
    } finally { await supervisor.purge(input.conversationId); }
  });
  await test("spawn refusal and worker crash release routes without leaking stderr or errors", ceiling, async context => {
    const retry = await fixture(context, "first"), stopped = await retry.supervisor.startTurn({ ...retry.input, text: "hang" });
    for (;;) {
      context.signal.throwIfAborted();
      if ((await readdir(join(retry.root, "app-agent-chats", retry.input.conversationId))).some(name => name.endsWith(".session"))) break;
      await nextPoll();
    }
    await retry.supervisor.stop(retry.input.conversationId); assert.equal(await stopped.completed, "stopped");
    assert.equal(await (await retry.supervisor.startTurn(retry.input)).completed, "completed"); await retry.supervisor.purge(retry.input.conversationId);
    const missing = await fixture(context, "warm", {}, join(tmpdir(), "nonexistent-app-agent.exe")); await assert.rejects(missing.supervisor.startTurn(missing.input), { message: "Claude worker failed" });
    assert.equal(missing.released(), 1); await missing.supervisor.purge(missing.input.conversationId);
    const crash = await fixture(context, "crash");
    assert.equal(await (await crash.supervisor.startTurn(crash.input)).completed, "failed");
    await crash.supervisor.purge(crash.input.conversationId); assert.equal(crash.released(), 1);
    assert.deepEqual(crash.events, [{ type: "turn_done", turnId: crash.input.turnId, reason: "failed" }]);
  });
  await test("purge removes Claude state and scratch with bounded locked-file retries", ceiling, async context => {
    const faults = ["EBUSY", "EPERM", "ENOTEMPTY"], pauses: number[] = [];
    const cleaning = Promise.withResolvers<void>(), unlock = Promise.withResolvers<void>(), both = Promise.withResolvers<void>(),
      other = Promise.withResolvers<void>(), rejected = Promise.withResolvers<void>();
    let blocked = true, purging = false, closes = 0; context.after(() => { unlock.resolve(); other.resolve(); });
    const { supervisor, input, events, step, released, opened } = await fixture(context, "warm", {
      retryWait: ms => { pauses.push(ms); return Promise.resolve(); },
      async closeBridge(close) { closes++; await close(); throw new Error("Bridge close receipt failed"); },
      async remove(path) {
        if (blocked && !path.endsWith("conversation")) {
          cleaning.resolve(); await unlock.promise; blocked = false; throw new Error("Transient runtime cleanup"); }
        if (purging && path.endsWith("conversation")) {
          if (path.includes("app-agent-chats")) { await both.promise; rejected.resolve(); throw new Error("Profile removal failed"); }
          both.resolve(); await other.promise; }
        const code = path.endsWith("conversation") ? faults.shift() : undefined;
        if (code !== undefined) throw Object.assign(new Error("Fixture locked file"), { code });
        await rm(path, { recursive: true, force: true });
      },
    });
    assert.equal(await (await supervisor.startTurn(input)).completed, "completed"); const details = output(events);
    await writeFile(join(details.config, "session"), "fixture");
    const active = await supervisor.startTurn({ ...input, text: "hang", contextNote: "", emit() { throw new Error("Subscriber disappeared"); } });
    step(definition.limits.turnTimeoutMs); assert.equal(await active.completed, "failed"); assert.equal(released(), 1);
    await cleaning.promise; const next = assert.rejects(supervisor.startTurn(input), { message: "Claude worker failed" });
    const stopped = supervisor.stop(input.conversationId); unlock.resolve(); await Promise.all([next, stopped]); assert.equal(opened(), 1); assert.equal(closes, 1);
    await assert.rejects(supervisor.purge("../invalid"), /Invalid conversation ID/u); purging = true; const results: string[] = [];
    const failed = assert.rejects(supervisor.purge(input.conversationId).finally(() => { results.push("finished"); }), /App agent purge failed/u);
    try {
      await rejected.promise; await nextPoll(); assert.deepEqual(results, []);
      await assert.rejects(supervisor.startTurn({ ...input, definition: { ...definition, definitionVersion: 2 } }), { code: "turn_in_progress" });
    } finally { purging = false; other.resolve(); await failed; } await supervisor.purge(input.conversationId);
    await assert.rejects(readFile(join(details.config, "session")), { code: "ENOENT" }); await assert.rejects(stat(details.cwd), { code: "ENOENT" });
    assert.deepEqual(faults, []); assert.equal(pauses.length, 3);
  });
});
