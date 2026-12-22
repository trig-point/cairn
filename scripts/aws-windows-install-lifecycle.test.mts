import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { test } from "node:test";
import { createWindowsInstallLifecycle, windowsInstallImage, type WindowsInstallLifecycleIo } from "../ci/aws-windows-install-lifecycle.mts";
import { createWindowsInstallAdapters } from "../ci/aws-windows-install-adapters.mts";
import { outside } from "../ci/outside-read.mts";
const attempt = { run: "42", attempt: "2" };
const repo = "trig-point/cairn", purpose = "cairn-windows-install";
const workflowPath = ".github/workflows/install-runs.yml";
const subnetId = "subnet-0123456789abcdef0", stageTime = 90;
type Instance = NonNullable<Awaited<ReturnType<WindowsInstallLifecycleIo["aws"]["getInstance"]>>>;
type Request = Parameters<WindowsInstallLifecycleIo["aws"]["launch"]>[0];
const missingInstance = () => Promise.reject(Object.assign(new Error(), { name: "InvalidInstanceID.NotFound" }));
const instance = (number: number, run = attempt.run): Instance => ({
  instanceId: "i-" + String(number).padStart(17, "0"), imageId: windowsInstallImage.id,
  instanceType: "t3a.medium", state: "running", launchedAt: 0, tags: { repo, purpose, run, attempt: attempt.attempt },
});
function harness(entries: Instance[] = [], state: Instance["state"] | "rejected" = "running") {
  let now = 7 * 60 * 60 * 1000;
  const timers = new Map<() => void, number>();
  function advance(amount: number, fire = true) {
    now += amount;
    for (const [expire, at] of timers) if (fire && now >= at) expire();
  }
  const requests: Request[] = [];
  const io: WindowsInstallLifecycleIo = {
    aws: {
      listLiveIds: tags => Promise.resolve(entries.filter(entry => entry.state !== "terminated"
        && Object.entries(tags).every(([name, value]) => entry.tags[name as keyof Instance["tags"]] === value)).map(entry => entry.instanceId)),
      launch: request => {
        requests.push(request);
        if (state === "rejected") return Promise.resolve({ rejected: true });
        const guest = { ...instance(100 + entries.length), state, tags: { ...request.tags }, clientToken: request.clientToken };
        entries.push(guest);
        return Promise.resolve(guest);
      },
      getInstance: id => Promise.resolve(entries.find(entry => entry.instanceId === id)),
      terminate: id => Promise.resolve().then(() => { entries.find(entry => entry.instanceId === id)!.state = "terminated"; }),
    },
    github: {
      readAttempt: (_repo, tags) => Promise.resolve({ ...tags, repo, workflowPath, status: "completed" }),
      readRunner: (_repo, id, _signal, name = `${purpose}-42-2`) => Promise.resolve({ id, name, labels: ["Windows", name], online: true, busy: false }),
    },
    bootstrap: { readGuestIdentityOverSsm: guest => Promise.resolve(guest), provisionOverSsm: () => Promise.resolve(17) },
    clock: {
      now: () => now,
      schedule: (milliseconds, expire) => { timers.set(expire, now + milliseconds); return () => timers.delete(expire); },
      wait: milliseconds => { advance(milliseconds); return Promise.resolve(); },
    },
  };
  return { io, requests, advance, lifecycle: createWindowsInstallLifecycle({
    repo, region: "us-east-1", subnetId, tagRestrictedTermination: true, template: { id: "lt-0123456789abcdef0", version: 3 },
    timeouts: { launch: stageTime, readiness: stageTime, cleanup: stageTime, sweep: stageTime, poll: 1 },
  }, io) };
}
void test("launch only adopts the instance proven by EC2", async () => {
  for (const outcome of ["verified", "late visibility", "absent", "lost reply", "wrong token", "wrong image", "wrong type", "wrong tags", "wrong id"]) {
    const { lifecycle, io, requests } = harness([], outcome === "absent" ? "rejected" : "running");
    const { launch, getInstance } = io.aws;
    let reads = 0;
    io.aws.launch = async (...args) => {
      const guest = await launch(...args);
      if (outcome === "lost reply") throw new Error("Reply lost");
      return guest;
    };
    io.aws.getInstance = async (...args) => {
      if (outcome === "late visibility" && ++reads === 1) return missingInstance();
      const guest = (await getInstance(...args))!;
      const changes = {
        "wrong token": { clientToken: "another request" }, "wrong image": { imageId: "wrong" },
        "wrong type": { instanceType: "wrong" }, "wrong tags": { tags: { ...guest.tags, run: "11" } },
        "wrong id": { instanceId: instance(2).instanceId },
      };
      return { ...guest, ...changes[outcome as keyof typeof changes] };
    };
    const prepared = await lifecycle.prepare(attempt);
    assert.equal(requests.length, 1, outcome);
    const request = requests[0]!;
    assert.deepEqual([request.subnetId, request.count, request.template.version], [subnetId, 1, 3]);
    if (outcome === "verified" || outcome === "late visibility") {
      assert.equal(prepared.outcome === "ready" && prepared.launch.instanceId, instance(100).instanceId);
    } else {
      assert.equal(prepared.outcome === "not tested" && prepared.step, "instance launch", outcome);
      assert.deepEqual(await lifecycle.cleanup(attempt, prepared.cleanupTarget), outcome === "absent"
        ? { outcome: "confirmed", reason: "no instance created" } : { outcome: "unconfirmed", clientToken: request.clientToken });
    }
  }
});
void test("guest and runner checks report the blocking stage", async () => {
  const runnerChanges = { id: { id: 18 }, name: { name: "wrong" }, labels: { labels: [] }, online: { online: false }, busy: { busy: true } };
  for (const failure of ["pending", "imageId", "instanceId", "repo", "purpose", "run", "attempt",
    "stalled", "late", ...Object.keys(runnerChanges), "readiness not-found", "ready"]) {
    const entries: Instance[] = [], { lifecycle, io, advance } = harness(entries, failure === "pending" ? "pending" : "running");
    io.bootstrap.readGuestIdentityOverSsm = guest => {
      if (failure in guest.tags) entries[0]!.tags[failure as keyof Instance["tags"]] = "changed";
      const wrongIdentity = failure === "imageId" || failure === "instanceId";
      return Promise.resolve(wrongIdentity ? { ...guest, [failure]: "wrong" } : guest);
    };
    const { getInstance } = io.aws, { readRunner } = io.github, expires = failure === "stalled" || failure === "late";
    let signal: AbortSignal | undefined, reads = 0, provisions = 0;
    io.aws.getInstance = (...args) => failure === "readiness not-found" && ++reads === 2
      ? missingInstance() : getInstance(...args);
    io.bootstrap.provisionOverSsm = (_guest, deadline) => {
      provisions++;
      signal = deadline;
      if (expires) advance(stageTime, failure === "stalled");
      return failure === "stalled" ? new Promise(() => {}) : Promise.resolve(17);
    };
    io.github.readRunner = async (...args) => ({ ...(await readRunner(...args))!, ...runnerChanges[failure as keyof typeof runnerChanges] });
    const prepared = await lifecycle.prepare(attempt);
    const expected = failure === "ready" ? "ready"
      : failure in runnerChanges ? "runner readiness" : "guest readiness";
    const expectedCalls = Number(expires || expected !== "guest readiness");
    assert.deepEqual([prepared.outcome === "ready" ? prepared.outcome : prepared.step, provisions, signal?.aborted],
      [expected, expectedCalls, expectedCalls ? true : undefined], failure);
    assert.deepEqual(prepared.cleanupTarget, { state: "identified", instanceId: instance(100).instanceId }, failure);
  }
});
void test("cleanup confirms only its instance and a later sweep finds the hidden VM", async () => {
  const hidden = instance(3), { lifecycle, io } = harness([instance(2), hidden]);
  const { listLiveIds, terminate, getInstance } = io.aws, instanceId = instance(102).instanceId;
  let lists = 0, terminations = 0, reads = 0;
  io.aws.listLiveIds = async (...args) => {
    const ids = await listLiveIds(...args);
    return ++lists < 5 ? ids.filter(id => id !== hidden.instanceId) : ids;
  };
  io.aws.terminate = async (...args) => { terminations++; await terminate(...args); throw new Error("Reply lost"); };
  const { cleanupTarget } = await lifecycle.prepare(attempt);
  io.aws.getInstance = (...args) => ++reads === 1 ? missingInstance() : getInstance(...args);
  assert.deepEqual([await lifecycle.cleanup(attempt, cleanupTarget), terminations],
    [{ outcome: "unconfirmed", instanceId, reason: "termination unconfirmed" }, 0]);
  assert.deepEqual(await lifecycle.cleanup(attempt, cleanupTarget), { outcome: "confirmed", instanceId });
  assert.deepEqual([hidden.state, lists], ["running", 0]);
  const next = { ...attempt, run: "43" };
  for (let count = 0; count < 4; count++) await lifecycle.sweep(next);
  assert.deepEqual((await lifecycle.sweep(next)).instances.map(row => [row.instanceId, row.outcome]), [[hidden.instanceId, "terminated"]]);
  assert.equal("run" in lifecycle, false);
});
void test("sweep gives each leftover its own deadline and reports incomplete", async () => {
  const guests = ["11", "12", "13", "14", "15", "16", attempt.run].map((run, index) => instance(index + 1, run));
  const { lifecycle, io } = harness(guests);
  const { terminate } = io.aws;
  io.aws.terminate = (...args) => args[0] === guests[0]!.instanceId ? Promise.resolve() : terminate(...args);
  io.github.readAttempt = (_repo, tags) => {
    if (tags.run === "13") return Promise.reject(new Error("HTTP 429"));
    if (tags.run === "14") guests[3]!.tags.repo = "other/repo";
    return Promise.resolve({ ...tags, repo, workflowPath, attempt: tags.run === "15" ? "1" : tags.attempt,
      status: tags.run === "16" ? "in_progress" : "completed" });
  };
  const result = await lifecycle.sweep(attempt);
  assert.equal(result.outcome, "incomplete");
  assert.deepEqual(guests.map(guest => guest.state), ["running", "terminated", "running", "running", "running", "running", "running"]);
  assert.deepEqual(result.instances.map(({ outcome, reason }) => reason ?? outcome), [
    "termination unconfirmed", "terminated", "GitHub attempt read failed", "ownership changed", "exact Install attempt unverified", "active", "active",
  ]);
});
const unknown = { kind: "unknown", code: "EVIDENCE_UNAVAILABLE" };
void test("sweep keeps matching the .github/workflows path GitHub reports when a local workflow directory is configured", async () => {
  const saved = process.env.CAIRN_INSTALL_WORKFLOW_DIR;
  process.env.CAIRN_INSTALL_WORKFLOW_DIR = "ops/workflows";
  try {
    const { lifecycle, io } = harness([instance(1, "11")]);
    const row = { id: 11, run_attempt: 2, repository: { full_name: repo }, head_branch: "main", path: workflowPath, status: "completed" };
    io.github.readAttempt = createWindowsInstallAdapters({ documentVersion: "1", runnerGroupId: 1, githubApiUrl: "file:///" },
      () => Promise.resolve(JSON.stringify(row))).github.readAttempt;
    assert.deepEqual((await lifecycle.sweep(attempt)).instances.map(({ outcome, reason }) => reason ?? outcome), ["terminated"]);
  } finally {
    if (saved === undefined) delete process.env.CAIRN_INSTALL_WORKFLOW_DIR;
    else process.env.CAIRN_INSTALL_WORKFLOW_DIR = saved;
  }
});
void test("adapter distinguishes exact EC2 absence from an uncertain read", async () => {
  const signal = new AbortController().signal;
  const failure = (code: string, prefix = "") => Object.assign(new Error(), { code: 254,
    stderr: `\n${prefix}An error occurred (${code}) when calling the DescribeInstances operation: synthetic\n` });
  const listing = (...rows: [unknown, string][]) => ({ Reservations: [{ Instances: rows.map(([id, state]) => ({ InstanceId: id, State: { Name: state } })) }] });
  const id = instance(1).instanceId;
  for (const [name, reply, expected] of [
    ["legacy not found", failure("InvalidInstanceID.NotFound"), { kind: "absent" }],
    ["current not found", failure("InvalidInstanceID.NotFound", "aws: [ERROR]: "), { kind: "absent" }],
    ["unanchored not found", failure("InvalidInstanceID.NotFound", "proxy: "), unknown],
    ["throttled", failure("RequestLimitExceeded", "aws: [ERROR]: "), unknown],
    ["listing", listing([id, "running"], [instance(2).instanceId, "terminated"]), { kind: "found", value: [id] }],
    ["malformed terminated row", listing([id, "running"], [42, "terminated"]), unknown],
  ] as const) {
    const ports = createWindowsInstallAdapters({ documentVersion: "1", runnerGroupId: 1 },
      () => reply instanceof Error ? Promise.reject(reply) : Promise.resolve(JSON.stringify(reply)));
    const read = "Reservations" in reply ? outside(() => ports.aws.listLiveIds({ repo, purpose }, signal))
      : outside(() => ports.aws.getInstance(id, signal), error => error instanceof Error && error.name === "InvalidInstanceID.NotFound");
    assert.deepEqual(await read, expected, name);
  }
});
void test("adapter passes AWS payloads in a private file and removes it", async () => {
  for (const succeeds of [true, false]) {
    let input = "";
    let seen: unknown[] = [];
    const ports = createWindowsInstallAdapters({ documentVersion: "1", runnerGroupId: 1 }, async (_program, args) => {
      input = args[args.indexOf("--cli-input-json") + 1]!;
      const file = input.replace(/^file:\/\//u, "");
      if (/\/cairn-aws-[^/]+\/input\.json$/u.test(file)) seen = [(await stat(file)).mode & 0o777, (JSON.parse(await readFile(file, "utf8")) as { ClientToken?: string }).ClientToken];
      if (!succeeds) throw new Error("CLI failed");
      return JSON.stringify({ Instances: [{ InstanceId: instance(1).instanceId }] });
    });
    const request = { subnetId, image: windowsInstallImage, template: { id: "lt-1", version: 1 }, clientToken: "token", tags: {} } as unknown as Request;
    const launch = ports.aws.launch(request, new AbortController().signal);
    await (succeeds ? launch : assert.rejects(launch, /WINDOWS_ADAPTER_WRITE_UNCONFIRMED/u));
    assert.deepEqual([input.startsWith("file:///"), ...seen], [true, 0o600, "token"]);
    await assert.rejects(stat(input.replace(/^file:\/\//u, "")), { code: "ENOENT" });
  }
});
void test("adapter requires exact job pickup evidence even with an assigned runner", async () => {
  const signal = new AbortController().signal;
  for (const [status, total, startedAt, expected] of [
    ["queued", 1, "2026-11-26T12:00:00Z", { kind: "found", value: false }], ["in_progress", 1, "2026-11-26T12:00:00Z", { kind: "found", value: true }],
    ["in_progress", 2, "2026-11-26T12:00:00Z", unknown], ["in_progress", 1, "", unknown], ["ready", 1, "2026-11-26T12:00:00Z", unknown],
    ["in_progress", 1, "2026-11-26T12:00:00+00:00", unknown], ["in_progress", 1, "2026-11-26T12:00:00", unknown],
    ["in_progress", 0, "2026-11-26T12:00:00Z", { kind: "absent" }],
  ] as const) {
    const job = { id: 7, run_id: 42, run_attempt: 2, name: "install", runner_id: 17, started_at: startedAt, status };
    const ports = createWindowsInstallAdapters({ documentVersion: "1", runnerGroupId: 1, githubApiUrl: "file:///" }, () => Promise.resolve(JSON.stringify([{ total_count: total, jobs: total ? [job] : [] }])));
    assert.deepEqual(await ports.readJobPickup(repo, { ...attempt, repo, purpose }, "install", 17, signal), expected, `${status} ${total} ${startedAt}`);
  }
});
void test("the runner document hands its registration value through the environment", async () => {
  const document = await readFile(new URL("../ci/aws-windows-install-runner.yml", import.meta.url), "utf8");
  const order = ["$env:ACTIONS_RUNNER_INPUT_JITCONFIG = $config", "Start-Process", "Remove-Item Env:ACTIONS_RUNNER_INPUT_JITCONFIG"].map(line => document.indexOf(line));
  assert.deepEqual([document.includes("--jitconfig"), order.every((at, index) => at > (order[index - 1] ?? 0))], [false, true]);
});
