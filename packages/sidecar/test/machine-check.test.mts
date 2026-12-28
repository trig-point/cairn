import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { composeMachineCheck, createMachineCheck } from "../src/machine-check.ts";

const TARGET = { nodeId: "member-a", build: "a".repeat(40), kinds: ["claude", "gemini"] };
const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });
const passedFor = (...kinds: string[]) => JSON.stringify({ version: 1, ok: true, results: kinds.map(kind => ({ machine: "member-a", kind, ok: true })) });

/** A check whose program and timers are the test's. */
function started() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
    kill: (signal?: string) => { killed.push(signal); child.emit("close", null); } });
  const killed: (string | undefined)[] = [];
  const timers = new Set<() => void>();
  const launches: (readonly string[])[] = [];
  const logs: string[] = [];
  const check = createMachineCheck({ hostNodeId: "host", environment: {}, ready: () => true, diagnostics: line => logs.push(line),
    start: ((args: readonly string[]) => {
      launches.push(args);
      return child;
    }) as never,
    timer: expire => { timers.add(expire); return () => timers.delete(expire); } });
  const verdict = check(TARGET, new AbortController().signal);
  const tick = () => { for (const fire of [...timers]) { timers.delete(fire); fire(); } };
  const ends = async (output: string, code: number | null) => {
    child.stdout.write(output);
    await settle();
    child.emit("close", code);
    return verdict;
  };
  return { child, launches, killed, logs, tick, ends, verdict };
}

void test("CAI-7329: the check names the host, the machine, its build and its kinds, and passes only on a full pass", async () => {
  const run = started();
  await settle();
  const args = run.launches[0]!;
  assert.match(args[0]!, /cli[/\\]dist[/\\]setup-plane-check\.js$/u);
  assert.deepEqual(args.slice(1), ["--machine", "host", "--host", "host", "--only", "member-a", "--build", TARGET.build,
    "--expect-kinds", "claude,gemini", "--cancel-via-stdin"]);
  const report = { ...JSON.parse(passedFor("claude", "gemini")) as object, notices: ["Gemini is signed out."] };
  assert.deepEqual(await run.ends(`{"version":1,"progress":{}}\n${JSON.stringify(report)}\n`, 0), { state: "passed" });
  assert.deepEqual(run.logs, [`Machine check of member-a started: build ${TARGET.build}, kinds claude, gemini`,
    "Machine check of member-a: passed. Gemini is signed out."]);
});

void test("CAI-7329: a helper that dies, prints rubbish or reaches the limit is uncertain, never a pass", async () => {
  const report = { version: 1, ok: false, failure: { fault: "outside", code: "no-account", reason: "No account" } };
  for (const [name, output, code, expected] of [
    ["its own failure", JSON.stringify(report), 1, ["outside", "no-account"]],
    ["died", "", null, ["uncertain", "check-unreadable"]],
    ["rubbish", "Segmentation fault\n", 0, ["uncertain", "check-unreadable"]],
    ["a pass with a failed exit", passedFor("claude", "gemini"), 1, ["uncertain", "check-unreadable"]],
    ["a pass that left a kind out", passedFor("claude"), 0, ["uncertain", "check-unreadable"]],
  ] as const) {
    const run = started();
    await settle();
    const verdict = await run.ends(output, code);
    assert.deepEqual([verdict.state, verdict.fault, verdict.code], ["failed", ...expected], name);
  }
  const slow = started();
  await settle();
  slow.tick();
  assert.equal(slow.child.stdin.writableEnded, true, "the helper is told to clean up");
  slow.child.stdout.write(passedFor("claude", "gemini"));
  await settle();
  slow.tick();
  assert.deepEqual([slow.killed, (await slow.verdict).code], [["SIGKILL"], "time-limit"]);
});

void test("CAI-7329: a Gemini is expected only where the machine says its route is configured", () => {
  const present = { claude: "present", codex: "missing", gemini: "present" };
  const kinds = (route: string | undefined) => composeMachineCheck("host", {}, () => [{ nodeId: "member-a", message: { agentCliPresence: present,
    ...(route === undefined ? {} : { launchRoutes: { gemini: { route } } }) } }] as never, () => undefined).installedKinds("member-a");
  assert.deepEqual([kinds("configured"), kinds("direct"), kinds(undefined)], [["claude", "gemini"], ["claude"], ["claude"]]);
});
