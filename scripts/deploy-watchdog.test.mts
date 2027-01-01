import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { judgeDisk } from "../packages/contract/src/machine-disk.ts";
import { alertsPath, parseMachine, watchdogProblems, type Machine } from "./deploy-watchdog-machine.mts";
import { POLL_DEADLINE_MS } from "./host-deploy-go.mts";
import { JOURNAL_DEAD_AFTER_MS, UPDATE_JOURNAL_STEPS } from "./host-deploy-runner.mts";
import type { RunJournal } from "../packages/contract/src/run-journal.ts";
import { runCycle, UPDATE_WINDOW_MS, type AddressReading, type Deps, type HostReading } from "./deploy-watchdog.mts";

const previous = "a".repeat(40);
const release = "b".repeat(40);
const goDigest = "c".repeat(64);
const startedAt = "2026-12-02T12:00:00.000Z";
const page = "https://github.com/trig-point/cairn/blob/main/docs/wiki/install/go-back.md";
const installing = { expected: previous, deploy: { release, previous, mode: "installing", goDigest, startedAt } };
const live = { expected: release, deploy: { release, previous, mode: "live", goDigest } };

async function setup(context: TestContext, state: unknown) {
  const folder = await mkdtemp(join(tmpdir(), "deploy-watchdog-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const machine: Machine = { sshHost: "host", origin: "https://[::1]", stateFile: join(folder, "state.json"), folder, alertCommand: ["unused"] };
  await writeFile(machine.stateFile, JSON.stringify(state));
  const world = {
    now: Date.parse(startedAt) + 60_000,
    host: { served: release, health: "ok" } as HostReading | "unreachable",
    address: { status: 200, open: false } as AddressReading,
    sending: true,
    sent: [] as string[],
    during: async () => {},
    accessFileUnread: false,
  };
  const deps: Deps = {
    now: () => world.now,
    readHost: (digest) => {
      if (world.host === "unreachable") throw new Error("ssh exit 255");
      const reading = { signIn: "on", ...world.host };
      if (digest === goDigest) return reading;
      const { served, health, signIn, disks } = reading;
      return { served, health, ...(signIn === undefined ? {} : { signIn }), ...(disks === undefined ? {} : { disks }) } as HostReading;
    },
    readAddress: async () => {
      await world.during();
      if (world.accessFileUnread) throw new Error("access file is missing CF_ACCESS_CLIENT_ID");
      return { ...world.address, open: machine.accessFile !== undefined && world.address.open };
    },
    send: (text) => {
      if (!world.sending) return Promise.reject(new Error("alert command exited 1"));
      world.sent.push(text);
      return Promise.resolve();
    },
  };
  const cycle = async () => { const result = await runCycle(machine, deps); world.now += 240_000; return result; };
  return { machine, world, cycle, deps };
}

const tail = `What to do (going back loses data written since the backup): ${page}`;
const message = (shortSha: string, ...whats: string[]) =>
  [...whats.map((what) => `${what}.`), `Since Dec 2, 7:01 AM ET, release ${shortSha}.`, tail].join("\n");

void test("an update that ended badly alerts once inside its window, even with Cairn down", async (context) => {
  const { world, cycle } = await setup(context, installing);
  world.host = { health: "unanswered", claimed: true, taskState: "Ready", receipt: { outcome: "FAILED" } };
  await cycle();
  await cycle();
  assert.deepEqual(world.sent, [message("bbbbbbbb", "Cairn update ended FAILED", "Cairn does not answer on the host")]);
});

void test("a result survives the state file being restored during its reading", async (context) => {
  const { machine, world, cycle } = await setup(context, installing);
  world.host = { health: "unanswered", claimed: true, taskState: "Running", receipt: null };
  await cycle();
  world.host = { served: previous, health: "ok", claimed: true, taskState: "Ready", receipt: { outcome: "ROLLED-BACK" } };
  const restored = { expected: previous, deploy: { release: previous, previous: "d".repeat(40), mode: "live", goDigest: "e".repeat(64) } };
  world.during = () => writeFile(machine.stateFile, JSON.stringify(restored));
  await cycle();
  world.during = async () => {};
  await cycle();
  await cycle();
  assert.deepEqual(world.sent, [message("bbbbbbbb", "Cairn update ended ROLLED-BACK").replace("7:01", "7:09")]);
});

void test("a held update alerts from the go script's hold file", async (context) => {
  const { machine, world, cycle } = await setup(context, { expected: release, deploy: null });
  await writeFile(`${machine.stateFile}.held.json`, JSON.stringify({ outcome: "ROLLBACK-UNSAFE", target: release, digest: goDigest }));
  await cycle();
  await rm(`${machine.stateFile}.held.json`);
  await writeFile(machine.stateFile, JSON.stringify(live));
  world.host = { served: release, health: "ok", claimed: true, taskState: "Ready", receipt: { outcome: "ROLLBACK-UNSAFE" } };
  await cycle();
  assert.deepEqual(world.sent, [message("bbbbbbbb", "Cairn update ended ROLLBACK-UNSAFE")]);
});

void test("a claimed update with a stopped runner and no receipt is a dead runner", async (context) => {
  const { world, cycle } = await setup(context, installing);
  world.host = { served: previous, health: "ok", claimed: true, taskState: "Ready", receipt: null };
  await cycle();
  await cycle();
  assert.deepEqual(world.sent, [message("bbbbbbbb", "Cairn update runner died without a result")]);
});

void test("a host that answers with Cairn down, unhealthy or on another build alerts once", async (context) => {
  for (const [host, what] of [
    [{ health: "unanswered" }, "Cairn does not answer on the host"],
    [{ served: release, health: "unhealthy" }, "Cairn is unhealthy"],
    [{ served: previous, health: "ok" }, "Cairn serves the wrong build (aaaaaaaa)"],
  ] as const) {
    const { world, cycle } = await setup(context, live);
    world.host = host;
    await cycle();
    await cycle();
    assert.deepEqual(world.sent, [message("bbbbbbbb", what)]);
  }
});

void test("a wrong build and then no answer are two incidents, and unhealthy after no answer is not a third", async (context) => {
  const { world, cycle } = await setup(context, live);
  world.host = { served: previous, health: "ok" };
  await cycle();
  world.host = { health: "unanswered" };
  await cycle();
  world.host = { health: "unhealthy" };
  await cycle();
  world.host = { served: previous, health: "ok" };
  await cycle();
  assert.deepEqual(world.sent.map((sent) => sent.split(".")[0]), ["Cairn serves the wrong build (aaaaaaaa)", "Cairn does not answer on the host"]);
});

void test("two incidents of one cycle are two lines of one message, the open address among them", async (context) => {
  const { machine, world, cycle } = await setup(context, installing);
  machine.accessFile = "/access";
  world.host = { served: release, health: "ok", claimed: true, taskState: "Ready", receipt: { outcome: "FAILED" } };
  world.address = { status: 200, open: true };
  await cycle();
  await cycle();
  assert.deepEqual(world.sent, [message("bbbbbbbb", "Cairn update ended FAILED", "https://[::1] answers without sign-in")]);
});

void test("a second outage during a running update alerts again", async (context) => {
  const { world, cycle } = await setup(context, installing);
  const running: HostReading = { served: previous, health: "ok", claimed: true, taskState: "Running", receipt: null };
  for (const host of ["unreachable", running, "unreachable"] as const) {
    world.host = host;
    await cycle();
  }
  assert.deepEqual(world.sent.map((sent) => sent.split(".")[0]), ["Cannot reach the host", "Cannot reach the host"]);
});

void test("an unreadable access file is its own incident and keeps what the host showed", async (context) => {
  const { world, cycle } = await setup(context, live);
  world.host = { served: release, health: "unanswered" };
  world.accessFileUnread = true;
  await cycle();
  await cycle();
  assert.deepEqual(world.sent, [message("bbbbbbbb", "Cairn does not answer on the host",
    "The deploy watchdog cannot check https://[::1]: access file is missing CF_ACCESS_CLIENT_ID")]);
});

void test("the watchdog checks sign-in against the deploy record", async (context) => {
  for (const [before, after, healthy] of [
    ["local", "local", true], ["local", "on", false], ["on", "local", false],
    ["local", "off", false], ["on", "off", false], [undefined, "on", true],
  ] as const) {
    const { world, cycle } = await setup(context, { ...live, deploy: { ...live.deploy, accessVerification: before } });
    world.host = { served: release, health: "ok", signIn: after };
    await cycle();
    assert.equal(world.sent.length, healthy ? 0 : 1, `${before} to ${after}`);
  }
});

void test("Cairn's sign-in check being off alerts on an address behind sign-in", async (context) => {
  const { machine, world, cycle } = await setup(context, live);
  world.host = { served: release, health: "ok", signIn: "off" };
  await cycle();
  assert.deepEqual(world.sent.map((sent) => sent.split(".")[0]), ["Sign-in mode mismatch (recorded on, read off)"]);
  machine.accessFile = "/access";
  await cycle();
  assert.equal(world.sent.length, 1);
});

void test("a host that signs browsers in itself alerts on an address behind sign-in", async (context) => {
  const { machine, world, cycle } = await setup(context, live);
  machine.accessFile = "/access";
  world.host = { served: release, health: "ok", signIn: null };
  await cycle();
  assert.equal(world.sent.length, 0);
  world.host = { served: release, health: "ok", signIn: "local" };
  await cycle();
  assert.deepEqual(world.sent.map((sent) => sent.split(".")[0]), ["Sign-in mode mismatch (recorded on, read local)"]);
});

void test("an unreachable host is called unreachable, and a recovery arms the next alert", async (context) => {
  const { world, cycle } = await setup(context, live);
  world.host = "unreachable";
  await cycle();
  await cycle();
  assert.deepEqual(world.sent, [message("bbbbbbbb", "Cannot reach the host")]);
  world.host = { served: release, health: "ok" };
  await cycle();
  world.host = "unreachable";
  await cycle();
  assert.equal(world.sent.length, 2);
});

void test("an address that fails or skips sign-in has its own words", async (context) => {
  for (const [address, what] of [
    [{ status: 502, open: false }, "Cairn is healthy on the host but https://[::1] fails (HTTP 502)"],
    [{ status: 200, open: true }, "https://[::1] answers without sign-in"],
  ] as const) {
    const { machine, world, cycle } = await setup(context, live);
    machine.accessFile = "/access";
    world.address = address;
    await cycle();
    assert.deepEqual(world.sent, [message("bbbbbbbb", what)]);
  }
});

void test("a sign-in mismatch keeps an ongoing public address incident open", async (context) => {
  const { machine, world, cycle } = await setup(context, live);
  machine.accessFile = "/access";
  world.address = { status: 502, open: false };
  await cycle();
  world.host = { served: release, health: "ok", signIn: "local" };
  await cycle();
  const outbox = JSON.parse(await readFile(alertsPath(machine.folder), "utf8")) as { open: string[] };
  world.host = { served: release, health: "ok", signIn: "on" };
  await cycle();
  assert.deepEqual({ open: outbox.open.sort(), addressAlerts: world.sent.filter((sent) => sent.includes("HTTP 502")).length },
    { open: ["address", "sign-in-off"], addressAlerts: 1 });
});

void test("an update running inside its window is quiet, and one past it is not", async (context) => {
  const { world, cycle } = await setup(context, installing);
  world.host = { health: "unanswered", claimed: true, taskState: "Running", receipt: null };
  assert.deepEqual((await cycle()).incidents, []);
  const running = world.host;
  world.host = "unreachable";
  await cycle();
  assert.deepEqual(world.sent, [message("bbbbbbbb", "Cannot reach the host").replace("7:01", "7:05")]);
  world.sent.length = 0;
  world.host = running;
  world.now = Date.parse(startedAt) + UPDATE_WINDOW_MS;
  await cycle();
  await cycle();
  assert.deepEqual(world.sent.map((sent) => sent.split(".")[0]), [`Cairn update has not finished after ${String(Math.round(UPDATE_WINDOW_MS / 60_000))} min`]);
});

void test("during a judge wait Cairn is judged as always, and the update's clock leaves the wait out", async (context) => {
  const { world, cycle } = await setup(context, installing);
  const at = (minutes: number) => Date.parse(startedAt) + minutes * 60_000;
  const windowMin = UPDATE_WINDOW_MS / 60_000;
  const wait = { waitedMs: 0, rounds: ["round-1"], since: new Date(at(1)).toISOString(), until: new Date(at(61)).toISOString() };
  const running = { claimed: true, taskState: "Running", receipt: null };
  const incidents = async (minutes: number, host: HostReading) => { world.now = at(minutes); world.host = host; return (await cycle()).incidents; };
  assert.deepEqual(await incidents(30, { served: previous, health: "ok", ...running, wait }), []);
  assert.deepEqual(await incidents(34, { health: "unanswered", ...running, wait }), ["Cairn does not answer on the host"]);
  const over = { waitedMs: 40 * 60_000 };
  assert.deepEqual(await incidents(50, { health: "unanswered", ...running, wait: over }), [], "quiet from the stop on");
  assert.ok((await incidents(40 + windowMin, { served: release, health: "ok", ...running, wait: over })).includes(`Cairn update has not finished after ${String(Math.round(UPDATE_WINDOW_MS / 60_000))} min`));
});

void test("a good host after a good update is quiet and records the finished cycle", async (context) => {
  const { machine, world, cycle } = await setup(context, live);
  world.host = { served: release, health: "ok", claimed: true, taskState: "Ready", receipt: { outcome: "DONE" } };
  const finishedAt = new Date(world.now).toISOString();
  assert.deepEqual(await cycle(), { incidents: [], outcome: "DONE", unsent: 0, sendFailure: undefined });
  assert.deepEqual(world.sent, []);
  assert.deepEqual(JSON.parse(await readFile(join(machine.folder, "last-cycle.json"), "utf8")), { finishedAt });
});

void test("an alert that could not be sent is sent in the next cycle", async (context) => {
  const { world, cycle } = await setup(context, live);
  world.host = "unreachable";
  world.sending = false;
  assert.equal((await cycle()).unsent, 1);
  world.sending = true;
  world.host = { served: release, health: "ok" };
  assert.equal((await cycle()).unsent, 0);
  assert.deepEqual(world.sent, [message("bbbbbbbb", "Cannot reach the host")]);
});

void test("an unreadable state file alerts that the watchdog cannot check", async (context) => {
  const { world, cycle } = await setup(context, { expected: "nonsense" });
  await cycle();
  await cycle();
  assert.equal(world.sent.length, 1);
  assert.match(world.sent[0]!, /^The deploy watchdog cannot check: state file is not a deploy record\.\n/u);
});

void test("the agent alert starts before a failing phone command finishes", async (context) => {
  const { world, cycle, deps } = await setup(context, live);
  const agentAlerts: string[] = [];
  let started = 0;
  const startedTogether: number[] = [];
  world.host = "unreachable";
  deps.sendAgents = async (text) => {
    started++;
    await Promise.resolve();
    startedTogether.push(started);
    agentAlerts.push(text);
  };
  deps.send = async () => {
    started++;
    await Promise.resolve();
    startedTogether.push(started);
    throw new Error("phone failed");
  };
  const first = await cycle();
  assert.deepEqual(startedTogether, [2, 2]);
  assert.equal(first.unsent, 1);
  assert.match(first.sendFailure ?? "", /phone failed/u);

  deps.send = (text) => { world.sent.push(text); return Promise.resolve(); };
  assert.equal((await cycle()).unsent, 0);
  assert.deepEqual(agentAlerts, [message("bbbbbbbb", "Cannot reach the host")]);
  assert.deepEqual(world.sent, agentAlerts);
});

void test("an agent retry keeps the original time and lets the host update proceed", async (context) => {
  const { machine, world, cycle, deps } = await setup(context, live);
  machine.agentCommand = ["unused"];
  const machinePath = join(machine.folder, "machine.json");
  await writeFile(machinePath, JSON.stringify(machine));
  world.host = "unreachable";
  deps.sendAgents = () => Promise.reject(new Error("relay failed"));
  const first = await cycle();
  assert.equal(first.unsent, 1);
  assert.match(first.sendFailure ?? "", /agents.*relay failed/u);
  assert.deepEqual(watchdogProblems(machinePath, machine.stateFile, world.now), []);

  const agentAlerts: string[] = [];
  deps.sendAgents = (text) => { agentAlerts.push(text); return Promise.resolve(); };
  assert.equal((await cycle()).unsent, 0);
  assert.deepEqual(agentAlerts, [message("bbbbbbbb", "Cannot reach the host")]);
  assert.deepEqual(world.sent, agentAlerts);
});

void test("a legacy queued alert goes to the phone once", async (context) => {
  const { machine, world, cycle, deps } = await setup(context, live);
  const legacyAlert = message("bbbbbbbb", "Cannot reach the host");
  const path = alertsPath(machine.folder);
  await writeFile(path, JSON.stringify({ open: ["unreachable"], pending: [legacyAlert] }));
  const agentAlerts: string[] = [];
  deps.sendAgents = (text) => { agentAlerts.push(text); return Promise.resolve(); };
  world.host = "unreachable";
  await cycle();
  await cycle();
  assert.deepEqual(world.sent, [legacyAlert]);
  assert.deepEqual(agentAlerts, []);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { open: ["unreachable"], reported: [], pending: [] });
});

void test("the optional agent command uses the phone command format", async (context) => {
  const { machine } = await setup(context, live);
  assert.deepEqual(parseMachine(machine), machine);
  const agentCommand = ["deliver", "--alert"];
  assert.deepEqual(parseMachine({ ...machine, agentCommand }).agentCommand, agentCommand);
  for (const invalid of [null, "deliver", [], [""], ["deliver", 1]]) {
    assert.throws(() => parseMachine({ ...machine, agentCommand: invalid }), /machine file field agentCommand/u);
  }
});

void test("removing the agent command keeps its queue and clears the reported failure", async (context) => {
  const { machine, cycle } = await setup(context, live);
  const queued = { open: [], reported: [], pending: [], pendingAgents: ["agent alert"] };
  const path = alertsPath(machine.folder);
  await writeFile(path, JSON.stringify(queued));
  const result = await cycle();
  assert.deepEqual(result, { incidents: [], outcome: undefined, unsent: 0, sendFailure: undefined });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), queued);
});

void test("a cycle sends only the oldest agent alert and names the rest", async (context) => {
  const { machine, cycle, deps } = await setup(context, live);
  const agentAlerts: string[] = [];
  deps.sendAgents = (text) => { agentAlerts.push(text); return Promise.resolve(); };
  await writeFile(alertsPath(machine.folder), JSON.stringify({ open: [], pending: [], pendingAgents: ["first", "second", "third"] }));
  const result = await cycle();
  assert.equal(result.unsent, 2);
  assert.deepEqual(result.unsentAlerts, { agents: ["second", "third"] });
  assert.deepEqual(agentAlerts, ["first"]);
  await cycle();
  assert.deepEqual(agentAlerts, ["first", "second"]);
});

void test("both queues record delivery when their commands finish together", async (context) => {
  const { machine, cycle, deps, world } = await setup(context, live);
  const command = Promise.withResolvers<void>();
  const started: string[] = [];
  deps.send = (text) => { started.push(text); return command.promise; };
  deps.sendAgents = (text) => { started.push(text); command.resolve(); return command.promise; };
  world.host = "unreachable";
  assert.equal((await cycle()).unsent, 0);
  assert.deepEqual(JSON.parse(await readFile(alertsPath(machine.folder), "utf8")),
    { open: ["unreachable"], reported: [], pending: [], pendingAgents: [] });
  assert.equal((await cycle()).unsent, 0);
  assert.deepEqual(started, Array<string>(2).fill(message("bbbbbbbb", "Cannot reach the host")));
});

void test("the watchdog entry point runs the configured agent command", async (context) => {
  const { machine } = await setup(context, {});
  const machinePath = join(machine.folder, "machine.json");
  const agentLog = join(machine.folder, "agents.txt");
  machine.alertCommand = [process.execPath, "-e", "process.exit(9)"];
  machine.agentCommand = [process.execPath, "-e",
    'require("node:fs").writeFileSync(process.argv[1], require("node:fs").readFileSync(0))', agentLog];
  await writeFile(machinePath, JSON.stringify(machine));
  const worker = new Worker(new URL("./deploy-watchdog.mts", import.meta.url), {
    argv: ["--config", machinePath], stdout: true, stderr: true,
  });
  worker.stderr.resume();
  const log: string[] = [];
  worker.stdout.setEncoding("utf8").on("data", (chunk: string) => { log.push(chunk); });
  const status = await new Promise<number>((resolve, reject) => {
    worker.once("exit", resolve).once("error", reject);
  });
  assert.equal(status, 1);
  const alert = await readFile(agentLog, "utf8");
  assert.match(alert, /^The deploy watchdog cannot check/u);
  const output = JSON.parse(log.join("")) as { unsentAlerts: unknown };
  assert.deepEqual(output.unsentAlerts, { phone: [alert] });
});

void test("a later save repairs a failed save and the cycle finishes", async (context) => {
  const { machine, deps, world } = await setup(context, live);
  const path = alertsPath(machine.folder);
  await writeFile(path, JSON.stringify({ open: [], pending: ["first", "second"], pendingAgents: ["agent"] }));
  const firstSaveFailed = Promise.withResolvers<void>();
  deps.sendAgents = () => firstSaveFailed.promise;
  deps.send = (text) => {
    world.sent.push(text);
    return Promise.resolve();
  };
  let queueWrites = 0;
  const save = async (file: string, value: unknown) => {
    if (file === path && ++queueWrites === 2) {
      firstSaveFailed.resolve();
      throw new Error("first acknowledgement could not be saved");
    }
    await writeFile(file, JSON.stringify(value));
  };
  assert.equal((await runCycle(machine, deps, save)).unsent, 0);
  assert.deepEqual(world.sent, ["first", "second"]);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { open: [], reported: [], pending: [], pendingAgents: [] });
  assert.deepEqual(JSON.parse(await readFile(join(machine.folder, "last-cycle.json"), "utf8")),
    { finishedAt: new Date(world.now).toISOString() });
});

void test("a machine file with a missing field is refused by name", () => {
  const whole = { sshHost: "host", origin: "https://[::1]", stateFile: "/state.json", folder: "/folder", alertCommand: ["send"] };
  assert.deepEqual(parseMachine(whole), whole);
  for (const name of Object.keys(whole)) {
    assert.throws(() => parseMachine({ ...whole, [name]: undefined }), { message: `machine file is missing ${name}` });
  }
});

void test("an update needs a watchdog that finished a cycle in the last 10 minutes on the same state file", async (context) => {
  const { machine, world, cycle } = await setup(context, live);
  const { folder, stateFile } = machine;
  const machinePath = join(folder, "machine.json"), cyclePath = join(folder, "last-cycle.json"), alertsPath = join(folder, "alerts.json");
  await writeFile(machinePath, JSON.stringify(machine));
  const minute = 60_000, finishedAt = world.now;
  await cycle();
  const [finished, quiet] = [await readFile(cyclePath, "utf8"), await readFile(alertsPath, "utf8")];
  const problems = async (changed: { cycle?: string | null; alerts?: string | null; age?: number; state?: string }) => {
    for (const [path, text] of [[cyclePath, changed.cycle === undefined ? finished : changed.cycle], [alertsPath, changed.alerts === undefined ? quiet : changed.alerts]] as const) {
      if (text === null) await rm(path); else await writeFile(path, text);
    }
    return watchdogProblems(machinePath, changed.state ?? stateFile, finishedAt + (changed.age ?? minute));
  };
  assert.deepEqual({
    fresh: await problems({ age: 10 * minute }),
    tooOld: await problems({ age: 10 * minute + 1 }),
    future: await problems({ age: -11 * minute }),
    missing: await problems({ cycle: null }),
    unreadable: await problems({ cycle: "secret" }),
    noTime: await problems({ cycle: "{}" }),
    otherState: await problems({ state: join(folder, "other.json") }),
    alertsMissing: await problems({ alerts: null }),
    alertsUnreadable: await problems({ alerts: "secret" }),
    alertsMisshapen: await problems({ alerts: "{}" }),
  }, {
    fresh: [],
    tooOld: ["the watchdog's last cycle finished 11 min ago; the limit is 10 min"],
    future: ["the watchdog's last cycle finished 11 min in the future; the limit is 10 min"],
    missing: ["the watchdog's last cycle cannot be read (ENOENT)"],
    unreadable: ["the watchdog's last cycle cannot be read (not JSON)"],
    noTime: ["the watchdog's last cycle has no finish time"],
    otherState: ["the watchdog watches another state file"],
    alertsMissing: ["the watchdog's alerts cannot be read (ENOENT)"],
    alertsUnreadable: ["the watchdog's alerts cannot be read (not JSON)"],
    alertsMisshapen: ["the watchdog's alerts are not an alert queue"],
  });
  await writeFile(machinePath, "secret");
  assert.deepEqual(await problems({}), ["machine file cannot be read (not JSON)"]);
});

void test("a live watchdog that cannot send or cannot check stops an update, and an alerted host does not", async (context) => {
  const { machine, world, cycle } = await setup(context, live);
  const machinePath = join(machine.folder, "machine.json");
  await writeFile(machinePath, JSON.stringify(machine));
  const after = async () => { await cycle(); return watchdogProblems(machinePath, machine.stateFile, world.now); };
  world.host = "unreachable";
  world.sending = false;
  assert.deepEqual(await after(), ["the watchdog has an alert it could not send"]);
  world.sending = true;
  assert.deepEqual(await after(), [], "the host is still unreachable, and that alert was sent");
  await writeFile(machine.stateFile, "{}");
  assert.deepEqual(await after(), ["the watchdog cannot check"]);
});

void test("a low disk rings once, and again only after a reading above the closing limit", async (context) => {
  const { world, cycle } = await setup(context, live);
  const disk = (free: number, nodeId = "desk", use: "state" | "lanes" = "state") => {
    const space = { freeBytes: free * 1e9, totalBytes: 1000 * 1e9 };
    return { nodeId, name: `${nodeId}-name`, use, ageMs: 0, expiresInMs: 1, space: judgeDisk(space, { freeGigabytes: 20, freePercent: 1 }) };
  };
  const unread = { nodeId: "desk", name: "desk-name", use: "state" as const, ageMs: 0, expiresInMs: 0 };
  const see = async (disks: HostReading["disks"]) => {
    world.sent.length = 0;
    world.host = { served: release, health: "ok", ...(disks === undefined ? {} : { disks }) };
    await cycle();
    return world.sent.map(text => text.split("\n"));
  };
  assert.deepEqual(await see([disk(300), unread]), []);
  assert.deepEqual(await see([disk(12), disk(300, "desk", "lanes")]), [["desk-name: Disk low, 12 GB free of 1000 GB.", "Since Dec 2, 7:05 AM ET."]]);
  for (const quiet of [[disk(11)], [unread], [], null, undefined, "unread: 403", [disk(21)], [disk(19)]]) assert.deepEqual(await see(quiet), []);
  world.host = "unreachable";
  await cycle();
  assert.deepEqual(await see([disk(19)]), []);
  assert.deepEqual(await see([disk(19), disk(5, "desk", "lanes")]).then(sent => sent.map(([what]) => what)), ["desk-name: Lanes disk low, 5 GB free of 1000 GB."]);
  assert.deepEqual(await see([disk(22), disk(5, "desk", "lanes")]), []);
  assert.equal((await see([disk(12), disk(5, "desk", "lanes")])).length, 1);
  assert.deepEqual(await see([unread]), []);
  assert.deepEqual(await see([disk(12), disk(5, "desk", "lanes")]), [], "a machine that was away still has both alerts open");
  assert.deepEqual(await see([disk(12)]), []);
  assert.equal((await see([disk(12), disk(5, "desk", "lanes")])).length, 1, "the lanes disk was gone in between");
  assert.deepEqual(await see([disk(300, "other")]), []);
  assert.equal((await see([disk(12), disk(300, "other")])).length, 1, "the machine was gone in between");
});

void test("a low disk beside a broken Cairn keeps the page that says what to do", async (context) => {
  const { world, cycle } = await setup(context, live);
  world.host = { served: release, health: "unhealthy", disks: [{ nodeId: "desk", name: "desk", use: "state", ageMs: 0, expiresInMs: 1,
    space: judgeDisk({ freeBytes: 1e9, totalBytes: 1000 * 1e9 }, { freeGigabytes: 20, freePercent: 1 }) }] };
  await cycle();
  assert.deepEqual(world.sent, [message("bbbbbbbb", "Cairn is unhealthy", "desk: Disk low, 1 GB free of 1000 GB")]);
});

void test("a running update hides no low disk", async (context) => {
  const { world, cycle } = await setup(context, installing);
  const row = (free: number) => ({ nodeId: "desk", name: "desk", use: "state" as const, ageMs: 0, expiresInMs: 1,
    space: judgeDisk({ freeBytes: free * 1e9, totalBytes: 1000 * 1e9 }, { freeGigabytes: 20, freePercent: 1 }) });
  for (const free of [12, 12, 300, 12]) {
    world.host = { served: previous, health: "ok", claimed: true, taskState: "Running", receipt: null, disks: [row(free)] };
    await cycle();
  }
  assert.deepEqual(world.sent.map((text) => text.split("\n")[0]), Array(2).fill("desk: Disk low, 12 GB free of 1000 GB."));
});

void test("watchdog treats an interrupted run as quiet until two host-clock minutes, skips go-back.md when dead before stop, and stays quiet on way-back", async (context) => {
  assert.ok(UPDATE_WINDOW_MS > POLL_DEADLINE_MS, "watchdog window sits outside sender poll deadline");
  const mtime = "2026-12-02T12:00:00.000Z";
  const freshNow = new Date(Date.parse(mtime) + JOURNAL_DEAD_AFTER_MS - 1_000).toISOString();
  const deadNow = new Date(Date.parse(mtime) + JOURNAL_DEAD_AFTER_MS).toISOString();
  const journal = (step: string, direction: RunJournal["direction"] = "forward"): RunJournal => {
    const targetIndex = UPDATE_JOURNAL_STEPS.indexOf(step as (typeof UPDATE_JOURNAL_STEPS)[number]);
    return {
      version: 1, run: "host-update", id: goDigest, startedAt, direction, reason: null, end: null,
      steps: UPDATE_JOURNAL_STEPS.map((name, index) => ({
        name,
        state: index < targetIndex ? "finished" : index === targetIndex ? (direction === "back" ? "undoing" : "begun") : "waiting",
        at: index <= targetIndex ? mtime : null,
        reason: null,
      })),
    };
  };

  // Interrupted in preparation (< 2 min): not dead yet.
  const prep = await setup(context, installing);
  prep.world.host = { served: previous, health: "ok", claimed: true, taskState: "Ready", receipt: null, journal: journal("preflight"), journalMtime: mtime, hostNow: freshNow, stoppedList: false };
  assert.deepEqual((await prep.cycle()).incidents, []);
  // Dead in preparation (>= 2 min): says nothing was stopped and omits go-back.md.
  prep.world.host = { ...prep.world.host, hostNow: deadNow };
  await prep.cycle();
  assert.equal(prep.world.sent.length, 1);
  assert.match(prep.world.sent[0]!, /died before it stopped anything/u);
  assert.ok(!prep.world.sent[0]!.includes("go-back.md"), "prep death does not send anybody to go-back.md");

  // Dead after first stop (>= 2 min): names the step and includes go-back.md.
  const mid = await setup(context, installing);
  mid.world.host = { served: previous, health: "ok", claimed: true, taskState: "Ready", receipt: null, journal: journal("install"), journalMtime: mtime, hostNow: deadNow, stoppedList: true };
  await mid.cycle();
  assert.equal(mid.world.sent.length, 1);
  assert.match(mid.world.sent[0]!, /died at install without a result\. Automatic recovery did not finish/u);
  assert.ok(mid.world.sent[0]!.includes("go-back.md"));

  const scheduled = await setup(context, installing);
  scheduled.world.host = { ...mid.world.host, resumeTaskState: "Ready", recoveryScheduled: true };
  assert.deepEqual((await scheduled.cycle()).incidents, []);

  // Way-back with fresh mtime: quiet while rolling back.
  const back = await setup(context, installing);
  back.world.host = { health: "unanswered", claimed: true, taskState: "Running", receipt: null, journal: journal("install", "back"), journalMtime: mtime, hostNow: freshNow, stoppedList: true };
  assert.deepEqual((await back.cycle()).incidents, []);

  // A live run (runner OR resume task Running) is never called dead even after 2+ min.
  const liveRunner = await setup(context, installing);
  liveRunner.world.host = { health: "unanswered", claimed: true, taskState: "Running", resumeTaskState: "Ready", receipt: null, journal: journal("install"), journalMtime: mtime, hostNow: deadNow, stoppedList: true };
  assert.deepEqual((await liveRunner.cycle()).incidents, []);
  const liveResume = await setup(context, installing);
  liveResume.world.host = { health: "unanswered", claimed: true, taskState: "Ready", resumeTaskState: "Running", receipt: null, journal: journal("install", "back"), journalMtime: mtime, hostNow: deadNow, stoppedList: true };
  assert.deepEqual((await liveResume.cycle()).incidents, []);

  // An unreadable journal while either task is Running stays quiet; when both tasks are stopped, one reading is quiet and a second consecutive one alerts.
  for (const running of [{ taskState: "Running", resumeTaskState: "Ready" }, { taskState: "Ready", resumeTaskState: "Running" }] as const) {
    const unreadRunning = await setup(context, installing);
    unreadRunning.world.host = { served: previous, health: "ok", claimed: true, ...running, receipt: null, journal: { unreadable: true, cause: "locked" }, journalMtime: mtime, hostNow: freshNow };
    assert.deepEqual((await unreadRunning.cycle()).incidents, []);
    assert.deepEqual((await unreadRunning.cycle()).incidents, []);
  }
  const unread = await setup(context, installing);
  unread.world.host = { served: previous, health: "ok", claimed: true, taskState: "Ready", resumeTaskState: "Ready", receipt: null, journal: { unreadable: true, cause: "locked" }, journalMtime: mtime, hostNow: freshNow };
  assert.deepEqual((await unread.cycle()).incidents, []);
  assert.equal((await unread.cycle()).incidents.length, 1);

  const armedUnreadable = await setup(context, installing);
  armedUnreadable.world.host = { ...unread.world.host, recoveryScheduled: true };
  assert.deepEqual((await armedUnreadable.cycle()).incidents, []);
  assert.deepEqual((await armedUnreadable.cycle()).incidents, []);
  armedUnreadable.world.host = { ...armedUnreadable.world.host, hostNow: deadNow };
  assert.equal((await armedUnreadable.cycle()).incidents.length, 1);
  assert.match(armedUnreadable.world.sent[0]!, /update journal is unreadable.*Automatic recovery/u);
  await armedUnreadable.cycle();
  assert.equal(armedUnreadable.world.sent.length, 1);

  const noHostClock = await setup(context, installing);
  noHostClock.world.host = { served: previous, health: "ok", claimed: true, taskState: "Ready",
    recoveryScheduled: true, journal: { unreadable: true, cause: "locked" } };
  assert.deepEqual((await noHostClock.cycle()).incidents, []);
  noHostClock.world.now = Date.parse(startedAt) + UPDATE_WINDOW_MS;
  assert.match((await noHostClock.cycle()).incidents[0] ?? "", /update journal is unreadable/u);

  // After close-journal (ended went-back/stayed without receipt), watchdog is quiet; pre-stop REFUSED has no go-back.md link.
  const closed = await setup(context, installing);
  closed.world.host = { served: previous, health: "ok", claimed: true, taskState: "Ready", receipt: null, journal: { ...journal("install", "back"), end: "went-back" } };
  assert.deepEqual((await closed.cycle()).incidents, []);
  assert.deepEqual(closed.world.sent, []);

  const refused = await setup(context, installing);
  refused.world.host = { served: previous, health: "ok", claimed: true, taskState: "Ready", receipt: { outcome: "REFUSED" }, stoppedList: false };
  await refused.cycle();
  assert.equal(refused.world.sent.length, 1);
  assert.ok(!refused.world.sent[0]!.includes("go-back.md"), "pre-stop REFUSED never gets the way-back link");
});
