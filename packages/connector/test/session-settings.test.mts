import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { recordAgentIdentity, readAgentIdentities, registerAgentIdentity } from "../src/agent-identities.ts";
import { createAgentIdentities } from "../src/agent-identity-runtime.ts";
import { createCommandProofReader } from "../src/claude-command-proof.ts";
import { createSessionSettingsReader, readSessionSettingsWithin, SUCCESS, type SessionSettingsReader } from "../src/session-settings.ts";

const SESSION = "2186538d-088b-422f-986e-e12c20b01aaf";
const NEXT_SESSION = "3297649e-199c-4330-a97f-f23d31c12bb0";
const THREAD = "00000000-0000-7000-8000-000000000001";
const AT = "2026-12-20T12:00:00.000Z";

type Entry = Record<string, unknown>;

// Record shapes captured from Claude 2.1.355. The auto, failed and unsupported-level outputs are built.
const assistant = (model: string, extra: Entry = {}): Entry =>
  ({ type: "assistant", isSidechain: false, version: "2.1.355", message: { role: "assistant", model, content: [] }, ...extra });
const user = (content: string): Entry =>
  ({ type: "user", isSidechain: false, rowSource: "local", version: "2.1.355", message: { role: "user", content } });
const command = (name: string, args: string): Entry =>
  user(`<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>`);
const output = (text: string): Entry => user(`<local-command-stdout>${text}</local-command-stdout>`);
const effortSet = (level: string): Entry => output(`Set effort level to ${level} (saved as your default for new sessions): Balanced approach`);
const modelSet = (label: string): Entry => output(`Set model to \`${label}\` and saved as your default for new sessions`);

/** Each record's uuid is its position, and its parent is the record before it, as Claude links an output to its command. */
function lines(entries: readonly Entry[]): string {
  return entries.map((entry, index) => `${JSON.stringify({ timestamp: AT, uuid: `u${index}`, parentUuid: `u${index - 1}`, ...entry })}\n`).join("");
}

async function home(context: test.TestContext) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "cairn-session-settings-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "projects", "work");
  await mkdir(project, { recursive: true });
  const reader = createSessionSettingsReader({ claudeHome: directory, codexHome: directory, codexServer: undefined });
  const claude = async (entries: readonly Entry[], sinceMs?: number) => {
    await writeFile(join(project, `${SESSION}.jsonl`), lines(entries));
    return await reader({ kind: "claude", sessionId: SESSION, sinceMs });
  };
  return { directory, project, reader, claude };
}

void test("a Claude session's model and effort changes are read from the person's own commands", async context => {
  const { claude } = await home(context);
  const low = [command("effort", "low"), effortSet("low")];
  for (const row of [
    { name: "the argument as typed", entries: [command("model", "opus[1m]"), modelSet("Opus 5.6"), assistant("claude-opus-5-6"), ...low],
      found: { model: "opus[1m]", effort: "low" } },
    { name: "the picker takes the first later answer", entries: [command("model", ""), modelSet("Sonnet 5.6"), assistant("<synthetic>"),
      assistant("claude-sonnet-5-6"), assistant("claude-haiku-5-5"), command("effort", ""), effortSet("medium")],
      found: { model: "claude-sonnet-5-6", effort: "medium" } },
    { name: "the picker with no answer yet", entries: [command("model", "haiku"), modelSet("Haiku 5.5"), command("model", ""), modelSet("Sonnet 5.6")],
      found: {} },
    { name: "auto", entries: [...low, command("effort", "auto"), output("Effort set to auto for this session")], found: { effort: "auto" } },
    { name: "a level Claude is not launched with ends the search", entries: [...low, command("effort", "ultracode"), effortSet("ultracode")], found: {} },
    { name: "a failed command", entries: [...low, command("effort", "max"), output("Couldn't set effort level: refused")], found: { effort: "low" } },
    // Built from the captured command and output by marking them as a sidechain.
    { name: "a sidechain", entries: [...low, { ...command("effort", "max"), isSidechain: true }, { ...effortSet("max"), isSidechain: true }],
      found: { effort: "low" } },
    // Captured from Claude 2.1.358: the effort chosen with the arrows inside the picker.
    { name: "an effort chosen in the picker", entries: [...low, command("model", ""),
      output("Set model to `Opus 5.6` for this session only with `high` effort")], found: { effort: "high" } },
    { name: "an assistant record alone", entries: [assistant("claude-haiku-5-5", { effort: "high" })], found: {} },
    { name: "pasted command text", entries: [user(`see <command-name>/effort</command-name><command-args>max</command-args>`), effortSet("max"),
      command("effort", "high"), assistant("claude-haiku-5-5")], found: {} },
  ]) assert.deepEqual(await claude(row.entries), row.found, row.name);
  assert.deepEqual(await claude(low, Date.parse(AT) + 1), {}, "a record older than the launch");
  const older = { ...assistant("claude-haiku-5-5"), timestamp: "2026-12-19T12:00:00.000Z" };
  assert.deepEqual(await claude([...low, older], Date.parse(AT)), { effort: "low" }, "an older record after a newer one");
});

void test("the table of command outputs holds exactly the model, the effort and the picker's effort", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(SUCCESS).map(([key, pattern]) => [key, pattern.source])), {
    model: "^<local-command-stdout>Set model to ",
    effort: "^<local-command-stdout>(?:Set effort level to (\\w+)|(?:Effort set|Effort level set) to (auto))",
    modelEffort: " with `(\\w+)` effort",
  });
});

void test("a read cut off after it found a change returns that change and reports the cut", async context => {
  const { claude, reader } = await home(context);
  await claude([command("effort", "max"), effortSet("max")]);
  const limit = new AbortController();
  const cut: unknown[] = [];
  const found = await readSessionSettingsWithin(async target => await reader({ ...target,
    onFound: settings => { target.onFound?.(settings); limit.abort(); } }),
  { kind: "claude", sessionId: SESSION }, limit.signal, reason => cut.push(reason));
  assert.deepEqual([found, cut.length], [{ effort: "max" }, 1]);
});

void test("a muse read cut off after it found a change returns that change and reports the cut", async context => {
  const { directory } = await home(context);
  const id = "01a2ba9b-b6cf-7682-b4fe-ded777171e6e";
  const folder = join(directory, "sessions", "2026", "12", "27", id);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "session.jsonl"),
    `${JSON.stringify({ payload_type: "runtime.reasoning_effort_reconfigure", recorded_at: 1, payload: { record: { effective: "none" } } })}\n`);
  const reader = createSessionSettingsReader({ claudeHome: directory, codexHome: directory, codexServer: undefined, museHome: directory });
  const limit = new AbortController();
  const cut: unknown[] = [];
  const found = await readSessionSettingsWithin(async target => await reader({ ...target,
    onFound: settings => { target.onFound?.(settings); limit.abort(); } }),
  { kind: "muse", sessionId: id }, limit.signal, reason => cut.push(reason));
  assert.deepEqual([found, cut.length], [{ effort: "auto" }, 1]);
});

void test("a Codex session's model and effort come from the rollout's newest settings record", async context => {
  const { directory } = await home(context);
  const path = join(directory, "sessions", `rollout-${THREAD}.jsonl`);
  await mkdir(join(directory, "sessions"));
  await writeFile(path, [
    { type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "high" } },
    { type: "event_msg", payload: { type: "thread_settings_applied", thread_id: THREAD, thread_settings: { model: "gpt-6.2-astra", reasoning_effort: "medium" } } },
  ].map(entry => `${JSON.stringify(entry)}\n`).join(""));
  const reader = createSessionSettingsReader({ claudeHome: directory, codexHome: directory,
    codexServer: { call: () => Promise.resolve({ thread: { id: THREAD, path } }) } });
  assert.deepEqual(await reader({ kind: "codex", sessionId: THREAD }), { model: "gpt-6.2-astra", effort: "medium" });
  await writeFile(path, `${JSON.stringify({ timestamp: AT, type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "high" } })}\n`);
  assert.deepEqual(await reader({ kind: "codex", sessionId: THREAD, sinceMs: Date.parse(AT) + 1 }), {}, "a record older than the launch");
  await writeFile(path, [{ timestamp: AT, model: "gpt-6.2-sol" }, { timestamp: "2026-12-19T12:00:00.000Z", model: "gpt-6.2-astra" }]
    .map(({ timestamp, model }) => `${JSON.stringify({ timestamp, type: "turn_context", payload: { model } })}\n`).join(""));
  assert.deepEqual(await reader({ kind: "codex", sessionId: THREAD, sinceMs: Date.parse(AT) }), { model: "gpt-6.2-sol" }, "an older record after a newer one");
  await writeFile(path, [
    '{"timestamp":"2027-01-01T03:57:33.623Z","type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"model":"gpt-6.2-sol","model_provider_id":"openai","service_tier":"priority"}}}',
    '{"timestamp":"2027-01-01T04:05:05.417Z","type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"model":"gpt-6.2-sol","model_provider_id":"openai","service_tier":"default"}}}',
    JSON.stringify({ timestamp: "2027-01-01T04:05:06.000Z", type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "high" } }),
  ].join("\n") + "\n");
  assert.deepEqual(await reader({ kind: "codex", sessionId: THREAD, sinceMs: Date.parse("2027-01-01T03:57:33Z") }),
    { model: "gpt-6.2-sol", effort: "high", codexSpeed: "default" });
});

void test("a record that moves to a new session takes the old session's changes into its launch settings", async context => {
  const { directory, project, reader } = await home(context);
  const cairnAgentId = "5d1c2b3a-6e7f-4a8b-9c0d-1e2f3a4b5c6d";
  const launchProcess = { pid: 42, startedAtMs: 1 };
  const tuple = { agent: "claude", source: "herdr:claude", kind: "id", value: SESSION } as const;
  const next = { ...tuple, value: NEXT_SESSION };
  const saved = { model: "opus", effort: "low", permissionMode: "default" } as const;
  const stalled: SessionSettingsReader = () => new Promise(() => undefined);
  const stalledAfterOne: SessionSettingsReader = target => {
    target.onFound?.({ effort: "max" });
    return new Promise(() => undefined);
  };
  for (const row of [
    { name: "a change", command: [command("effort", "max"), effortSet("max")], sessionSettings: reader,
      moved: { model: "opus", effort: "max", permissionMode: "default" } },
    { name: "auto", command: [command("effort", "auto"), output("Effort set to auto for this session")], sessionSettings: reader,
      moved: { model: "opus", effortAuto: true, permissionMode: "default" } },
    { name: "a read that never settles", command: [], sessionSettings: stalled, moved: saved },
    { name: "a read cut off after one change", command: [], sessionSettings: stalledAfterOne,
      moved: { model: "opus", effort: "max", permissionMode: "default" } },
  ]) {
    await writeFile(join(project, `${SESSION}.jsonl`), lines(row.command));
    const path = join(directory, `${row.name}.json`);
    await recordAgentIdentity(path, { cairnAgentId, herdrSession: "default", agentKind: "claude", tuple,
      launchTerminalId: "term-1", launchId: "launch-1", launchProcess, launchSettings: saved }, []);
    const diagnostics: string[] = [];
    const scheduled = Promise.withResolvers<() => void>();
    const identities = createAgentIdentities({ path, herdrSession: "default", sessionSettings: row.sessionSettings,
      startCodexThreadServer: () => assert.fail("no Codex server"), startMuseSessionServer: () => assert.fail("no Muse server"),
      timer: { setTimeout: run => { scheduled.resolve(run); return 0; }, clearTimeout: () => undefined }, processReader: {} as never,
      onDiagnostic: message => diagnostics.push(message) });
    const rotations = identities.processes!.rotations;
    rotations.write([{ cairnAgentId, fromTuple: tuple, tuple: next, launchProcess, launchTerminalId: "term-1", launchId: "launch-1", judgedSwitch: null }]);
    const cutOff = row.sessionSettings !== reader;
    if (cutOff) (await scheduled.promise)();
    await rotations.idle();
    const stored = async () => {
      const read = await readAgentIdentities(path);
      return read.kind === "ok" ? [read.records[0]?.tuple.value, read.records[0]?.launchSettings] : read.kind;
    };
    assert.deepEqual(await stored(), [NEXT_SESSION, row.moved], row.name);
    assert.equal(diagnostics.length, cutOff ? 1 : 0, row.name);
    if (row.name !== "auto") continue;
    for (const [effort, kept] of [[undefined, row.moved], ["high", { model: "opus", effort: "high", permissionMode: "default" }]] as const) {
      await registerAgentIdentity(path, { cairnAgentId, herdrSession: "default", agentKind: "claude", tuple: next,
        launchSettings: { permissionMode: "default", ...(effort === undefined ? {} : { effort }) } }, []);
      assert.deepEqual(await stored(), [NEXT_SESSION, kept], `registered with effort ${effort}`);
    }
  }
});

/** As Claude 2.1.358 wrote a reconnect: the caveat, the command, then its output as the command's child. */
const reconnect = (result: string): Entry[] => [
  { ...user("<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user. It's recorded here as context for later messages.</local-command-caveat>"), isMeta: true },
  command("mcp", "reconnect cairn-corpus"),
  output(result),
];

void test("a command's proof is the one later entry whose own output says it worked", async context => {
  const { directory, project } = await home(context);
  const reader = createCommandProofReader(directory);
  const path = join(project, `${SESSION}.jsonl`);
  assert.equal(await reader.mark(SESSION), 0);
  // A session with no record yet: Claude creates the file only when the command ends.
  assert.equal(await reader.read(SESSION, "reconnect-tools", 0), undefined);
  const earlier = lines(reconnect("Reconnected to cairn-corpus"));
  await writeFile(path, earlier);
  const mark = await reader.mark(SESSION);
  const after = async (entries: readonly Entry[]) => {
    const added = entries.map((entry, index) => `${JSON.stringify({ timestamp: AT, uuid: `n${index}`, parentUuid: `n${index - 1}`, ...entry })}\n`).join("");
    await writeFile(path, earlier + added);
    return await reader.read(SESSION, "reconnect-tools", mark);
  };
  assert.equal(await after([]), undefined);
  assert.equal(await after(reconnect("x").slice(0, 2)), undefined);
  assert.deepEqual(await after(reconnect("Reconnected to cairn-corpus")), { state: "done", entryId: "n1" });
  for (const failure of ["Couldn't reconnect to cairn-corpus", `MCP server "cairn-corpus" not found`]) {
    assert.deepEqual(await after(reconnect(failure)), { state: "not-confirmed", entryId: "n1", reason: failure });
  }
  assert.deepEqual(await after([...reconnect("Reconnected to cairn-corpus"), ...reconnect("Reconnected to cairn-corpus")]),
    { state: "not-confirmed", reason: "the command appears twice" });
  // The reason is the first line with words, and an output with none gives no reason.
  assert.deepEqual(await after(reconnect("\nfailed")), { state: "not-confirmed", entryId: "n1", reason: "failed" });
  assert.deepEqual(await after(reconnect("")), { state: "not-confirmed", entryId: "n1" });
  // Success words under another entry are not this command's output.
  assert.equal(await after([command("mcp", "reconnect cairn-corpus"), { ...output("Reconnected to cairn-corpus"), parentUuid: "another" }]), undefined);
  // Another server's reconnect, typed by the operator in the same seconds, proves nothing.
  assert.equal(await after([command("mcp", "reconnect other"), output("Reconnected to cairn-corpus")]), undefined);
});

void test("a muse session's changes since this launch are read, and a session with no file is refused", async context => {
  const { directory } = await home(context);
  const id = "01a2ba9b-b6cf-7682-b4fe-ded777171e6e";
  const folder = join(directory, "sessions", "2026", "12", "27", id);
  await mkdir(folder, { recursive: true });
  const reader = createSessionSettingsReader({ claudeHome: directory, codexHome: directory, codexServer: undefined, museHome: directory });
  const record = (type: string, atMs: number, facts: Record<string, unknown>) =>
    `${JSON.stringify({ payload_type: type, recorded_at: atMs * 1_000, payload: { record: facts } })}\n`;
  await writeFile(join(folder, "session.jsonl"), [
    record("runtime.session.metadata", 10, { model_id: "muse-spark-1.3" }),
    record("runtime.reasoning_effort_reconfigure", 30, { effective: "none" }),
  ].join(""));
  assert.deepEqual(await reader({ kind: "muse", sessionId: id }), { model: "muse-spark-1.3", effort: "auto" });
  assert.deepEqual(await reader({ kind: "muse", sessionId: id, sinceMs: 20 }), { effort: "auto" }, "the model is older than the launch");
  // A record inside a frame, with no time of its own, is as old as the frame.
  await writeFile(join(folder, "session.jsonl"), `${JSON.stringify({ recorded_at: 10_000, children: [
    { record_json: JSON.stringify({ payload_type: "runtime.session.metadata", payload: { record: { model_id: "muse-spark-1.3" } } }) }] })}\n`);
  assert.deepEqual(await reader({ kind: "muse", sessionId: id, sinceMs: 20 }), {});
  assert.deepEqual(await reader({ kind: "muse", sessionId: id, sinceMs: 5 }), { model: "muse-spark-1.3" });
  await assert.rejects(reader({ kind: "muse", sessionId: "00000000-0000-4000-8000-000000000000" }), /No muse session file/u);
});
