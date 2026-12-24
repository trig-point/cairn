import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseMachine, runCycle, type AddressReading, type Deps, type HostReading, type Machine } from "./deploy-watchdog.mts";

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
  };
  const deps: Deps = {
    now: () => world.now,
    readHost: (digest) => {
      if (world.host === "unreachable") throw new Error("ssh exit 255");
      if (digest === goDigest) return world.host;
      const { served, health, signIn } = world.host;
      return { served, health, ...(signIn === undefined ? {} : { signIn }) } as HostReading;
    },
    readAddress: async () => { await world.during(); return world.address; },
    send: (text) => {
      if (!world.sending) return Promise.reject(new Error("alert command exited 1"));
      world.sent.push(text);
      return Promise.resolve();
    },
  };
  const cycle = async () => { const result = await runCycle(machine, deps); world.now += 240_000; return result; };
  return { machine, world, cycle };
}

const alone = (what: string, shortSha: string) => `${what}. Since Dec 2, 7:01 AM ET, release ${shortSha}.`;
const costly = `Way back (loses data written since the backup): ${page}`;
const text = (what: string, shortSha: string) => `${alone(what, shortSha)}\n${costly}`;

void test("an update that ended badly alerts once inside its window, even with Cairn down", async (context) => {
  const { world, cycle } = await setup(context, installing);
  world.host = { health: "unanswered", claimed: true, taskState: "Ready", receipt: { outcome: "FAILED" } };
  await cycle();
  await cycle();
  assert.deepEqual(world.sent[0], text("Cairn update ended FAILED", "bbbbbbbb"));
  assert.deepEqual(world.sent.slice(1), []);
});

void test("a result survives the state file being restored during its reading", async (context) => {
  const { machine, world, cycle } = await setup(context, installing);
  world.host = { health: "unanswered", claimed: true, taskState: "Running", receipt: null };
  await cycle();
  world.host = { served: previous, health: "ok", claimed: true, taskState: "Ready", receipt: { outcome: "ROLLED-BACK" } };
  world.during = () => writeFile(machine.stateFile, JSON.stringify({ expected: previous, deploy: null }));
  await cycle();
  world.during = async () => {};
  await cycle();
  await cycle();
  assert.deepEqual(world.sent, ["Cairn update ended ROLLED-BACK. Since Dec 2, 7:09 AM ET, release bbbbbbbb."]);
});

void test("a held update alerts from the go script's hold file", async (context) => {
  const { machine, world, cycle } = await setup(context, { expected: release, deploy: null });
  await writeFile(`${machine.stateFile}.held.json`, JSON.stringify({ outcome: "ROLLBACK-UNSAFE", target: release, digest: goDigest }));
  await cycle();
  await rm(`${machine.stateFile}.held.json`);
  await writeFile(machine.stateFile, JSON.stringify(live));
  world.host = { served: release, health: "ok", claimed: true, taskState: "Ready", receipt: { outcome: "ROLLBACK-UNSAFE" } };
  await cycle();
  assert.deepEqual(world.sent, [text("Cairn update ended ROLLBACK-UNSAFE", "bbbbbbbb")]);
});

void test("a claimed update with a stopped runner and no receipt is a dead runner", async (context) => {
  const { world, cycle } = await setup(context, installing);
  world.host = { served: previous, health: "ok", claimed: true, taskState: "Ready", receipt: null };
  await cycle();
  await cycle();
  assert.deepEqual(world.sent, [text("Cairn update runner died without a result", "bbbbbbbb")]);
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
    assert.deepEqual(world.sent, [text(what, "bbbbbbbb")]);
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

void test("a failed update never hides that the address answers without sign-in", async (context) => {
  const { world, cycle } = await setup(context, installing);
  world.host = { served: release, health: "ok", claimed: true, taskState: "Ready", receipt: { outcome: "FAILED" } };
  world.address = { status: 200, open: true };
  await cycle();
  assert.deepEqual(world.sent, [text("Cairn update ended FAILED", "bbbbbbbb"), alone("https://[::1] answers without sign-in", "bbbbbbbb")]);
});

void test("an update that changed nothing or was rolled back names no way back", async (context) => {
  for (const outcome of ["REFUSED", "ROLLED-BACK", "RESUME-UNCONFIRMED", "EXTERNAL-OUTAGE"]) {
    const { world, cycle } = await setup(context, installing);
    world.host = { served: previous, health: "ok", claimed: true, taskState: "Ready", receipt: { outcome } };
    if (outcome.startsWith("RE") && outcome !== "REFUSED" || outcome === "EXTERNAL-OUTAGE") world.host.served = release;
    await cycle();
    assert.deepEqual(world.sent, [alone(`Cairn update ended ${outcome}`, "bbbbbbbb")]);
  }
});

void test("a rolled-back update does not explain a Cairn that does not answer", async (context) => {
  const { world, cycle } = await setup(context, installing);
  world.host = { health: "unanswered", claimed: true, taskState: "Ready", receipt: { outcome: "ROLLED-BACK" } };
  await cycle();
  assert.deepEqual(world.sent, [alone("Cairn update ended ROLLED-BACK", "bbbbbbbb"), text("Cairn does not answer on the host", "bbbbbbbb")]);
});

void test("Cairn's sign-in check being off alerts on an address behind sign-in", async (context) => {
  const { machine, world, cycle } = await setup(context, live);
  world.host = { served: release, health: "ok", signIn: "off" };
  await cycle();
  assert.equal(world.sent.length, 0);
  machine.accessFile = "/access";
  await cycle();
  assert.deepEqual(world.sent.map((sent) => sent.split(".")[0]), ["Cairn's sign-in check is off"]);
});

void test("an unreachable host is called unreachable, and a recovery arms the next alert", async (context) => {
  const { world, cycle } = await setup(context, live);
  world.host = "unreachable";
  await cycle();
  await cycle();
  assert.deepEqual(world.sent, [alone("Cannot reach the host", "bbbbbbbb")]);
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
    const { world, cycle } = await setup(context, live);
    world.address = address;
    await cycle();
    assert.deepEqual(world.sent, [alone(what, "bbbbbbbb")]);
  }
});

void test("an update running inside its window is quiet, and one past it is not", async (context) => {
  const { world, cycle } = await setup(context, installing);
  world.host = { health: "unanswered", claimed: true, taskState: "Running", receipt: null };
  assert.deepEqual((await cycle()).incidents, []);
  const running = world.host;
  world.host = "unreachable";
  await cycle();
  assert.deepEqual(world.sent, [alone("Cannot reach the host", "bbbbbbbb").replace("7:01", "7:05")]);
  world.sent.length = 0;
  world.host = running;
  world.now = Date.parse(startedAt) + 20 * 60_000;
  await cycle();
  await cycle();
  assert.deepEqual(world.sent.map((sent) => sent.split(".")[0]), ["Cairn update has not finished after 20 min"]);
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
  assert.deepEqual(world.sent, [alone("Cannot reach the host", "bbbbbbbb")]);
});

void test("an unreadable state file alerts that the watchdog cannot check", async (context) => {
  const { world, cycle } = await setup(context, { expected: "nonsense" });
  await cycle();
  await cycle();
  assert.equal(world.sent.length, 1);
  assert.match(world.sent[0]!, /^The deploy watchdog cannot check: state file is not a deploy record\. /u);
});

void test("a machine file with a missing field is refused by name", () => {
  const whole = { sshHost: "host", origin: "https://[::1]", stateFile: "/state.json", folder: "/folder", alertCommand: ["send"] };
  assert.deepEqual(parseMachine(whole), whole);
  for (const name of Object.keys(whole)) {
    assert.throws(() => parseMachine({ ...whole, [name]: undefined }), { message: `machine file is missing ${name}` });
  }
});
