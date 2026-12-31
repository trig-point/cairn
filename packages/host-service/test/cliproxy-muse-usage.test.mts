import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { test } from "node:test";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { openCliproxyMuseUsage, openMuseDocker, parseMuseUsage } from "../src/cliproxy-muse-usage.ts";
void test("Muse parses each window independently without inventing zero or accepting invalid resets", () => {
  const response = (window: unknown, weekly: unknown) => parseMuseUsage({ subs_usage: { window, weekly } });
  assert.deepEqual(response({ used_percent: -0, resets_at: " 1798491370 ", window_duration_mins: " 300 " },
    { used_percent: "8.49", resets_at: 1798491370000 }), {
    fiveHour: { percentUsed: 0, resetAt: "2026-12-28T20:56:10.000Z" }, weekly: "not-understood",
  });
  assert.deepEqual(response({ used_percent: 5, window_duration_mins: 60 }, { used_percent: "" }),
    { fiveHour: "not-understood", weekly: "not-reported" });
  assert.deepEqual(response(undefined, { used_percent: 8, resets_at: "" }),
    { fiveHour: "not-reported", weekly: { percentUsed: 8, resetAt: null } });
  assert.equal(parseMuseUsage({ is_subs_active: false }), "subscription-inactive");
});
const containerId = "a".repeat(64);
const imageId = "sha256:" + "b".repeat(64);
const instance = "2026-12-28T18:00:00.000000001Z";
const volume = "cliproxy-data";
const record = { resources: [{ kind: "container" as const, name: "cliproxyapi", image: MODEL_GATEWAY_IMAGES.gemini.repoDigest,
  volume, containerId, created: true }] };
const signal = () => new AbortController().signal;
function fakeDocker() {
  const calls: { args: string[]; bound: AbortSignal; input: string }[] = [];
  let startedAt = instance;
  const run: Parameters<typeof openCliproxyMuseUsage>[0] = (args, input, bound) => {
    calls.push({ args, bound, input });
    let stdout = "";
    if (args[0] === "image") stdout = imageId;
    if (args[0] === "container") stdout = args[3]?.includes(".Mounts")
      ? `${containerId}|/cliproxyapi|1|["ALL"]|["no-new-privileges"]|volume:${volume}:/data:true|true|${startedAt}`
      : `${containerId}|${imageId}|true|bridge|/cliproxyapi|${startedAt}`;
    if (args[0] === "exec") stdout = "net:[4242]";
    if (args[0] === "run" && args.includes("none") && args[args.indexOf("--network") + 1] === "none") stdout = JSON.stringify("c".repeat(64));
    return Promise.resolve({ exitCode: stdout || args[0] === "rm" ? 0 : 1, stdout });
  };
  return { run, calls, restart() { startedAt = "2026-12-28T18:00:00.000000002Z"; } };
}
void test("Muse refuses a restarted container before launching the networked helper", async () => {
  const docker = fakeDocker();
  const reader = await openCliproxyMuseUsage(docker.run, record, signal());
  assert.equal(typeof reader, "object");
  if (typeof reader === "string") throw new Error("expected reader");
  docker.restart();
  assert.equal(await reader.probe(Date.now() + reader.probeMs), "failed");
  assert.equal(docker.calls.filter(({ args }) => args[0] === "run").length, 1);
});
void test("Muse cleans up lost Docker delivery with a fresh signal and treats the POST result as unknown", async () => {
  const world = fakeDocker();
  const caller = new AbortController();
  const run: Parameters<typeof openCliproxyMuseUsage>[0] = async (args, input, bound) => {
    const result = await world.run(args, input, bound);
    if (args[0] === "run" && args.includes(`container:${containerId}`)) caller.abort();
    return result;
  };
  const reader = await openCliproxyMuseUsage(run, record, caller.signal);
  if (typeof reader === "string") throw new Error("expected reader");
  assert.equal(await reader.probe(Date.now() + reader.probeMs), "lost");
  const launch = world.calls.find(({ args }) => args.includes(`container:${containerId}`));
  const cleanup = world.calls.at(-1);
  assert.ok(launch?.bound.aborted);
  assert.deepEqual(cleanup?.args, ["rm", "-f", launch.args[launch.args.indexOf("--name") + 1]]);
  assert.equal(cleanup?.bound.aborted, false);
});
void test("Muse rejects remote Docker and pins a local endpoint with a clean configuration", async () => {
  const events: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const launch: NonNullable<Parameters<typeof openMuseDocker>[4]> = (_program, args, _stdin, _signal, env) => {
    events.push({ args, env });
    return Promise.resolve({ exitCode: 0, stdout: "ssh://remote" });
  };
  assert.equal(await openMuseDocker(signal(), "ssh://remote", "darwin", {}, launch), undefined);
  assert.equal(await openMuseDocker(signal(), undefined, "darwin", { DOCKER_CONTEXT: "remote" }, launch), undefined);
  assert.equal(events.length, 1);
  const endpoint = "unix:///var/run/docker.sock";
  let contextHost = "ssh://remote";
  const wsl: typeof launch = (program, args) => Promise.resolve(program === "docker" || args.includes("rm") ? { exitCode: 1, stdout: "" }
    : { exitCode: 0, stdout: args.includes("printenv") ? "Ubuntu" : args.includes("mktemp") ? "/tmp/cairn-muse-docker.ABCDEFGH" : contextHost });
  assert.equal(await openMuseDocker(signal(), undefined, "win32", {}, wsl), undefined, "WSL remote context");
  contextHost = endpoint;
  const localWsl = await openMuseDocker(signal(), undefined, "win32", {}, wsl);
  assert.ok(localWsl);
  await assert.rejects(localWsl.close(), /WSL Docker configuration cleanup failed/u);
  const docker = await openMuseDocker(signal(), undefined, "darwin",
    { DOCKER_HOST: endpoint, DOCKER_CONFIG: "/old", DOCKER_TLS_VERIFY: "1", DOCKER_CERT_PATH: "/old", WSLENV: "TOKEN/u" }, launch);
  assert.ok(docker);
  try {
    await docker.run(["info"], "", signal());
    const event = events.at(-1)!;
    assert.deepEqual(event.args, ["--host", endpoint, "info"]);
    assert.deepEqual(Object.keys(event.env), ["DOCKER_CONFIG"]);
    assert.notEqual(event.env.DOCKER_CONFIG, "/old");
    assert.deepEqual(await readdir(event.env.DOCKER_CONFIG!), []);
  } finally { await docker.close(); }
});
void test("Muse helper emits only validated windows and discards refusal and redirect bodies", async () => {
  const world = fakeDocker();
  const auth = Buffer.from(JSON.stringify({ type: "meta", auth_kind: "oauth", dca_token: "dca:fixture-secret" }));
  const vendor = Buffer.from(JSON.stringify({ api_key: "fixture-minted-key", subs_usage: { window: { used_percent: 5 } } }));
  const { createHash } = await import("node:crypto");
  const { runInNewContext } = await import("node:vm");
  let status = 200, posts = 0, replace = false;
  let bodyReads = 0;
  const run: Parameters<typeof openCliproxyMuseUsage>[0] = async (args, input, bound) => {
    if (args[0] !== "run") return world.run(args, input, bound);
    let stdout = "";
    const process = { stdout: { write: (chunk: string) => { stdout += chunk; } }, exitCode: 0 };
    const stat = { isFile: () => true, dev: 1n, ino: 2n, size: BigInt(auth.length), mtimeNs: 3n, ctimeNs: 4n };
    const google = Buffer.from('{"type":"antigravity"}');
    const source = input.replace(/^import .+;$/gmu, "");
    await runInNewContext(`(async () => {${source}})()`, {
      process, createHash, Buffer, setTimeout: () => 1, clearTimeout: () => undefined,
      constants: { O_RDONLY: 0, O_NOFOLLOW: 1, O_NONBLOCK: 2, O_DIRECTORY: 4 },
      openSync: (path: string) => path.endsWith("/logs") ? 7 : path.endsWith("@example.com.json") ? 8 : 6,
      fstatSync: (fd: number) => ({ ...stat, isFile: () => fd !== 7 }),
      lstatSync: () => ({ ...stat, ino: replace ? 9n : stat.ino }), closeSync: () => undefined,
      readdirSync: () => ["logs", "meta-fixture.json", "antigravity-user+test@example.com.json"],
      readlinkSync: () => "net:[4242]",
      readSync: (fd: number, bytes: Buffer, offset: number) => offset === 0 ? (fd === 8 ? google : auth).copy(bytes) : 0,
      request: (url: string, options: { method: string; headers: Record<string, string> }, reply: (response: unknown) => Promise<void>) => ({
        on: () => undefined,
        end: (body: string) => {
          posts += 1;
          assert.equal(url, "https://api.meta.ai/muse-code/key");
          assert.equal(options.method, "POST");
          assert.equal(options.headers.Authorization, "Bearer dca:fixture-secret");
          assert.equal(body, "{}");
          void reply({ statusCode: status, destroy() {},
            *[Symbol.iterator]() { bodyReads += 1; yield vendor; } });
        },
      }),
    });
    assert.doesNotMatch(stdout + input + args.join(" "), /fixture-secret|fixture-minted-key/u);
    return { exitCode: process.exitCode, stdout };
  };
  const reader = await openCliproxyMuseUsage(run, record, signal());
  if (typeof reader === "string") throw new Error("expected reader");
  assert.equal(posts, 0);
  assert.deepEqual(await reader.probe(Date.now() + reader.probeMs), { fiveHour: { percentUsed: 5, resetAt: null }, weekly: "not-reported" });
  for (const refusal of [401, 403, 429, 302]) {
    status = refusal;
    assert.equal(await reader.probe(Date.now() + reader.probeMs), refusal === 302 ? "failed" : "refused");
  }
  replace = true;
  assert.equal(await reader.probe(Date.now() + reader.probeMs), "failed");
  assert.equal(posts, 5);
  assert.equal(bodyReads, 1);
});
