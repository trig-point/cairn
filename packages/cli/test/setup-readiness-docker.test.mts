import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import test, { after, mock } from "node:test";
import type { ReadinessResult } from "../src/setup-readiness-spec.ts";
import type { SetupToolContext } from "../src/setup-tool-spec.ts";

const contexts = new Map([["default", "npipe:////./pipe/docker_engine"], ["local", "unix:///var/run/docker.sock"], ["remote", "ssh://remote.example"]]);
const containerId = "a".repeat(64);
let fixture: { owns?: "native" | "wsl"; native: string; wsl: string; fail?: string | undefined; wslLocal?: boolean; calls: string[] };
const answer = (exitCode: number, stdout = ""): ReadinessResult => ({ exitCode, stdout, stderr: "" });
function dockerAnswer(status: string, args: readonly string[], environment: NodeJS.ProcessEnv): ReadinessResult {
  if (args[0] === "context") {
    if (status === "remote-refused") return answer(0, contexts.get("remote"));
    if (status === "empty-endpoint" || status === "invalid-endpoint") return answer(0, status === "empty-endpoint" ? "" : "invalid endpoint");
    const selected = args[2] === "--format" ? undefined : args[2];
    return answer(0, selected ? contexts.get(selected) : environment.DOCKER_HOST || contexts.get(environment.DOCKER_CONTEXT || "local"));
  }
  if (args[0] === "info" && status === "socket-refused") {
    return { ...answer(1), stderr: "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock" };
  }
  if (args[0] === "info" && status === "stopped") {
    return { ...answer(1), stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" };
  }
  return answer(status === "stopped" ? 1 : 0, status === "malformed" ? "not a version" : "29.8.2");
}
mock.module("../src/setup-tool-process.ts", { namedExports: {
  runToolProcess: () => assert.fail("No installer process"),
  captureLoggedToolProcess: (context: SetupToolContext, program: string, argumentsList: readonly string[]) => {
    const wsl = program === "wsl.exe";
    const args = wsl ? argumentsList.slice(2) : argumentsList;
    const status = wsl ? fixture.wsl : fixture.native;
    const environment = wsl && fixture.wslLocal ? { ...context.environment, DOCKER_HOST: undefined, DOCKER_CONTEXT: "local" } : context.environment;
    fixture.calls.push(`${wsl ? "wsl" : "native"}:${args[0]}`);
    if (status === "recovering" && args[0] === "container" && fixture.calls.filter(call => call === "wsl:container").length === 1) return Promise.resolve(answer(1));
    if (!wsl && fixture.fail === args[0]) return Promise.reject(new Error("fixture capture failed"));
    if (status === "missing" || status === "no-distro") return Promise.resolve(answer(wsl ? 1 : 127));
    if (status === "no-docker") return Promise.resolve({ ...answer(1), stderr: "<3>WSL (53569 - Relay) ERROR: CreateProcessCommon:818: execvpe(docker) failed: No such file or directory" });
    if (status === "no-distribution") return Promise.resolve({ ...answer(1), stderr: "Windows Subsystem for Linux has no installed distributions." });
    if (args[0] === "container") return Promise.resolve(answer(["stopped", "socket-refused", "remote-refused"].includes(status) ? 1 : 0, fixture.calls.at(-1) === `${fixture.owns}:container` ? containerId : ""));
    return Promise.resolve(dockerAnswer(status, args, environment));
  },
} });
const { captureReadinessProgram, createSetupReadinessRuntime } = await import("../src/setup-readiness-runtime.ts");
const { checkSetupReadiness, createSetupReadinessSteps } = await import("../src/setup-readiness.ts");
const emptyHome = await mkdtemp(join(tmpdir(), "setup-readiness-empty-"));
after(() => rm(emptyHome, { recursive: true, force: true }));
const context: SetupToolContext = { platform: "win32", architecture: "x64", environment: { HOME: emptyHome, XDG_STATE_HOME: emptyHome, SystemRoot: "C:\\Windows" }, signal: new AbortController().signal };

void test("Docker endpoint table covers all host/context combinations in native and WSL", { skip: process.platform === "win32" }, async (testContext) => {
  const hosts = [
    [undefined, undefined, undefined], ["", undefined, undefined], ["unix:///fixture/docker.sock", true, true],
    ["npipe:////./pipe/docker_engine", true, false], ["tcp://localhost:2375", true, true],
    ["tcp://127.0.0.1:2375", true, true], ["tcp://127.1.2.3:2375", true, true], ["tcp://[::1]:2375", true, true],
    ["tcp://remote.example:2375", false, false], ["ssh://remote.example", false, false],
  ] as const;
  const selections = [[undefined, true, true], ["", true, true], ["default", true, false], ["local", true, true], ["remote", false, false]] as const;
  for (const backend of ["native", "wsl"] as const) for (const [DOCKER_HOST, nativeLocal, wslLocal] of hosts) for (const [DOCKER_CONTEXT, nativeContextLocal, wslContextLocal] of selections) {
    await testContext.test(`${backend} host=${String(DOCKER_HOST)} context=${String(DOCKER_CONTEXT)}`, async () => {
      fixture = { native: backend === "native" ? "running" : "missing", wsl: backend === "wsl" ? "running" : "no-distro", calls: [] };
      const reading = await createSetupReadinessRuntime({ ...context, environment: { ...context.environment, DOCKER_HOST, DOCKER_CONTEXT } }).docker();
      const local = backend === "native" ? nativeLocal ?? nativeContextLocal : wslLocal ?? wslContextLocal;
      assert.equal(reading.state, local ? "done-and-ours" : "conflicting");
      if (local) assert.equal(reading.backend, backend);
      if (backend === "native" && !local) assert.ok(fixture.calls.every((call) => !call.startsWith("wsl:")));
    });
  }
});

void test("Docker backend outcome table distinguishes negative answers from failed observations", async (testContext) => {
  for (const [native, wsl, fail, expected, platform] of [
    ["running", "running", undefined, "done-and-ours"], ["missing", "no-distro", undefined, "absent"],
    ["stopped", "no-docker", undefined, "absent"], ["stopped", "stopped", undefined, "absent"],
    ["missing", "running", undefined, "done-and-ours"], ["stopped", "running", undefined, "done-and-ours"],
    ["malformed", "running", undefined, "unknown"], ["empty-endpoint", "running", undefined, "unknown"], ["invalid-endpoint", "running", undefined, "unknown"],
    ["missing", "running", undefined, "absent", "darwin"], ["stopped", "running", undefined, "absent", "darwin"], ["running", "running", "context", "unknown"], ["running", "running", "info", "unknown"],
  ]) await testContext.test(`${native}/${wsl}/${String(fail)}`, async () => {
    fixture = { native: native!, wsl: wsl!, fail, calls: [] };
    assert.equal((await createSetupReadinessRuntime({ ...context, platform: (platform ?? "win32") as NodeJS.Platform }).docker()).state, expected);
    if (fail) assert.ok(fixture.calls.every((call) => !call.startsWith("wsl:")));
  });
});

void test("a configured gateway endpoint is the only engine setup readiness asks, even when local Docker and WSL answer", async () => {
  for (const [native, expected] of [["running", "done-and-ours"], ["stopped", "absent"]] as const) {
    fixture = { native, wsl: "running", calls: [] };
    const reading = await createSetupReadinessRuntime({ ...context, environment: { ...context.environment, DOCKER_CONTEXT: "remote" } },
      undefined, () => "ssh://cairn@gateway-guest").docker();
    assert.equal(reading.state, expected);
    assert.deepEqual(fixture.calls, ["native:--host"]);
  }
});

void test("setup selects the Docker holding the recorded gateways and checks that engine's readiness", async testContext => {
  const home = await mkdtemp(join(tmpdir(), "setup-gateway-docker-"));
  testContext.after(() => rm(home, { recursive: true, force: true }));
  const environment = { ...context.environment, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_STATE_HOME: home };
  const record = resolveHostInstallPaths(environment, "").recordPath;
  await mkdir(dirname(record), { recursive: true });
  const save = (id?: string) => writeFile(record, JSON.stringify({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
    modelGateway: { publicCaPath: resolve("/fixture"), resources: [{ kind: "container", name: "codex-lb", created: true,
      image: MODEL_GATEWAY_IMAGES.codex.reference, volume: "codex-lb", ports: [2455], containerId: id }] } }));
  const runtime = createSetupReadinessRuntime({ ...context, environment });
  fixture = { native: "running", wsl: "running", owns: "wsl", calls: [] };
  assert.equal((await runtime.docker()).backend, "native");
  await save();
  assert.equal((await runtime.docker()).backend, "native");
  assert.ok(!fixture.calls.includes("wsl:container"));
  await save(containerId);
  assert.equal((await runtime.docker()).backend, "wsl");
  const holder = { state: "absent", reason: "Install WSL holder" } as const;
  assert.deepEqual(await checkSetupReadiness("wsl-holder", context, { ...runtime, holder: () => Promise.resolve(holder) }), holder);
  fixture.wsl = "malformed";
  assert.equal((await runtime.docker()).state, "unknown");
  delete fixture.owns;
  fixture.wsl = "running";
  assert.equal((await runtime.docker()).backend, "native");
  await testContext.test("an unavailable WSL listing retains the engine readiness diagnosis", async () => {
    for (const [wsl, reason] of [
      ["socket-refused", "Docker in WSL: Join the docker group. https://github.com/trig-point/cairn/blob/main/docs/wiki/install/windows.md#docker-for-a-model-gateway"],
      ["remote-refused", "Select a local Docker engine"],
    ] as const) {
      fixture.wsl = wsl;
      assert.deepEqual(await runtime.docker(), { state: "conflicting", reason });
    }
  });
  await testContext.test("WSL launcher errors prove Docker is missing", async () => {
    for (const wsl of ["no-docker", "no-distribution"]) {
      fixture = { native: "running", wsl, calls: [] };
      assert.equal((await runtime.docker()).backend, "native");
      fixture.native = "missing";
      assert.deepEqual(await runtime.docker(), { state: "absent", reason: "Start Docker with a running server" });
    }
  });
  fixture = { native: "running", wsl: "recovering", owns: "wsl", calls: [] };
  assert.equal((await runtime.docker()).backend, "wsl");
  fixture = { native: "running", wsl: "stopped", calls: [] };
  assert.deepEqual(await runtime.docker(), { state: "absent", reason: "Start Docker with a running server" });
  assert.equal((await checkSetupReadiness("wsl-holder", context, runtime)).state, "conflicting");
  fixture.wsl = "no-docker";
  assert.equal((await runtime.docker()).backend, "native");
  const timedOut = createSetupReadinessRuntime({ ...context, environment }, undefined, undefined, {
    captureProgram: async (local, program, args) => {
      if (program === "wsl.exe" && args[2] === "context") {
        await new Promise<void>(settle => local.signal.addEventListener("abort", () => settle(), { once: true }));
        return answer(127);
      }
      return captureReadinessProgram(local, program, args);
    },
    clock: { now: () => 0, wait: () => assert.fail("Readiness does not poll"), schedule: expire => {
      if (fixture.calls.at(-1) === "wsl:container") queueMicrotask(expire);
      return () => undefined;
    } },
  });
  fixture.calls.length = 0;
  assert.match((await timedOut.docker()).reason, /WSL Docker.*timed out/u);
  await testContext.test("missing native Docker permits WSL after an empty listing", async () => {
    fixture = { native: "missing", wsl: "running", calls: [] };
    assert.equal((await runtime.docker()).backend, "wsl");
  });
  await testContext.test("stopped native Docker pauses setup after an empty WSL listing", async () => {
    fixture = { native: "stopped", wsl: "running", calls: [] };
    assert.deepEqual(await runtime.docker(), { state: "absent", reason: "Start Docker with a running server" });
  });
  fixture.native = fixture.wsl = "running";
  fixture.owns = "wsl";
  fixture.calls.length = 0;
  for (const platform of ["darwin", "linux"] as const) {
    assert.equal((await createSetupReadinessRuntime({ ...context, environment, platform }).docker()).backend, "native");
  }
  assert.equal((await createSetupReadinessRuntime({ ...context, environment }, undefined, () => "ssh://cairn@gateway-guest").docker()).backend, "native");
  assert.ok(!fixture.calls.some(call => call.endsWith(":container")));
  const clock = { now: () => 0, schedule: (expire: () => void) => { queueMicrotask(expire); return () => undefined; },
    wait: () => assert.fail("Readiness does not poll the record") };
  fixture.calls.length = 0;
  assert.equal((await createSetupReadinessRuntime({ ...context, environment }, undefined, undefined, { clock }).docker()).state, "unknown");
  assert.deepEqual(fixture.calls, []);
  delete fixture.owns;
  fixture.fail = "container";
  fixture.native = fixture.wsl = "stopped";
  assert.equal((await runtime.docker()).state, "absent");
  await rm(record);
  await mkdir(record);
  assert.match((await runtime.docker()).reason, /Cannot read the gateway install record/u);
});

async function assertWslDockerReadiness(wsl: "socket-refused" | "stopped", state: "conflicting" | "absent", reason: string) {
  fixture = { native: "missing", wsl, wslLocal: true, calls: [] };
  const runtime = createSetupReadinessRuntime(context);
  assert.deepEqual(await checkSetupReadiness("docker", context, runtime), { state, reason });
  assert.deepEqual(fixture.calls, ["native:context", "wsl:context", "wsl:info"]);

  const dockerStep = createSetupReadinessSteps(() => ({ gateway: true }), "x64", () => runtime)[1]!;
  const handoffs: string[] = [];
  await assert.rejects(dockerStep.action({ ...context, answers: {} }, {
    human: async (label, check) => {
      handoffs.push(label);
      assert.deepEqual(await check(), { state, reason });
    },
  }, context.signal), { message: reason });
  assert.deepEqual(handoffs, state === "absent" ? [reason] : []);
}

void test("WSL Docker readiness names the docker group when the socket refuses access", () =>
  assertWslDockerReadiness("socket-refused", "conflicting",
    "Docker in WSL: Join the docker group. https://github.com/trig-point/cairn/blob/main/docs/wiki/install/windows.md#docker-for-a-model-gateway"));

void test("WSL Docker readiness asks to start a stopped engine", () =>
  assertWslDockerReadiness("stopped", "absent", "Start Docker with a running server"));
