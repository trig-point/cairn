import assert from "node:assert/strict";
import test from "node:test";
import { createDockerBackendSelector, findGatewayDockerBackend } from "../src/docker-backend.ts";

void test("Docker backend selection is native first, cached across concurrent calls and reset per selector", async () => {
  for (const version of ["27.0\n", "", " \n"]) {
    const calls: string[] = [];
    const select = createDockerBackendSelector((program) => {
      calls.push(program);
      return Promise.resolve({ exitCode: 0, stdout: program === "docker" ? version : "28.0\n" });
    });
    const results = await Promise.all([select(), select()]);
    assert.equal(results[0], results[1]);
    assert.equal(results[0]?.backend, version.trim() ? "native" : "wsl");
    assert.deepEqual(calls, version.trim() ? ["docker"] : ["docker", "wsl.exe"]);
  }
});

void test("Docker backend selection retries failure and caches the recovered backend", async () => {
  const calls: string[] = [];
  let available = false;
  const select = createDockerBackendSelector((program) => {
    calls.push(program);
    return Promise.resolve({ exitCode: available ? 0 : 1, stdout: available ? "27.0\n" : "" });
  });
  const failed = await Promise.all([select(), select()]);
  assert.equal(failed[0], failed[1]);
  assert.equal(failed[0]?.backend, undefined);
  assert.deepEqual(calls, ["docker", "wsl.exe"]);
  available = true;
  const recovered = await Promise.all([select(), select()]);
  assert.equal(recovered[0]?.backend, "native");
  assert.deepEqual(calls, ["docker", "wsl.exe", "docker"]);
});

void test("findGatewayDockerBackend selects native before WSL by recorded container ID and separates absent from unavailable", async () => {
  const id = "a".repeat(64);
  const targets = { ids: new Set([id, ""]), names: new Set(["owned"]) };
  const asked: string[] = [];
  assert.deepEqual(await findGatewayDockerBackend((program, args) => { asked.push(`${program} ${args.join(" ")}`);
    return Promise.resolve({ exitCode: 0, stdout: `${id}\tteamclaude\n` }); }, targets), { kind: "found", backend: "native", matchedBy: "id" });
  assert.deepEqual(asked, ["docker container ls --all --no-trunc --format {{.ID}}\t{{.Names}}"]);
  // Recorded ID on WSL beats a recorded name on native.
  assert.deepEqual(await findGatewayDockerBackend((program) => Promise.resolve({ exitCode: 0, stdout: program === "docker" ? "other\towned\n" : `${id}\tteamclaude\n` }), targets),
    { kind: "found", backend: "wsl", matchedBy: "id" });
  // Name matches require a definite non-match on the other Docker; WSL failures probe sh -c where only "missing" is not installed.
  for (const [nativeReply, wslReply, shReply, expected] of [
    [{ exitCode: 0, stdout: "other\towned\n" }, { exitCode: 0, stdout: "" }, undefined, "found:native"],
    [{ exitCode: 0, stdout: "other\towned\n" }, { exitCode: 1, stdout: "" }, { exitCode: 0, stdout: "missing\n" }, "found:native"],
    [{ exitCode: 0, stdout: "other\towned\n" }, { exitCode: 1, stdout: "" }, { exitCode: 0, stdout: "installed\n" }, "unavailable"],
    [{ exitCode: 127, stdout: "", spawnErrorCode: "ENOENT" }, { exitCode: 0, stdout: "other\towned\n" }, undefined, "found:wsl"],
    [{ exitCode: 1, stdout: "" }, { exitCode: 0, stdout: "other\towned\n" }, undefined, "unavailable"],
    [{ exitCode: 0, stdout: "other\towned\n" }, { exitCode: 0, stdout: "other\towned\n" }, undefined, "unavailable"],
    [{ exitCode: 0, stdout: "\n" }, { exitCode: 0, stdout: "\n" }, undefined, "absent"],
    [{ exitCode: 127, stdout: "", spawnErrorCode: "ENOENT" }, { exitCode: 0, stdout: "" }, undefined, "absent"],
    [{ exitCode: 127, stdout: "" }, { exitCode: 0, stdout: "" }, undefined, "unavailable"],
    [{ exitCode: 0, stdout: "" }, { exitCode: 1, stdout: "" }, { exitCode: 0, stdout: "missing\n" }, "absent"],
    [{ exitCode: 0, stdout: "" }, { exitCode: 1, stdout: "" }, { exitCode: 0, stdout: "installed\n" }, "unavailable"],
    [{ exitCode: 0, stdout: "" }, { exitCode: 1, stdout: "" }, { exitCode: 1, stdout: "" }, "unavailable"],
  ] as const) {
    const result = await findGatewayDockerBackend((program, args) => Promise.resolve(
      program === "docker" ? nativeReply : args.includes("sh") ? (shReply ?? { exitCode: 1, stdout: "" }) : wslReply), targets);
    assert.equal(result.kind === "found" ? `found:${result.backend}` : result.kind, expected);
    if (expected === "unavailable" && (nativeReply.stdout.includes("owned") || wslReply.stdout.includes("owned"))) {
      assert.ok("reason" in result && typeof result.reason === "string" && result.reason.length > 0);
    }
  }
  const wslMissingCalls: string[] = [];
  const wslMissing = await findGatewayDockerBackend((program, args) => {
    wslMissingCalls.push(`${program}:${args[0] ?? ""}`);
    return Promise.resolve(program === "docker" ? { exitCode: 0, stdout: "" } : { exitCode: 127, stdout: "", spawnErrorCode: "ENOENT" });
  }, targets);
  assert.equal(wslMissing.kind, "absent");
  assert.equal(wslMissing.wsl.status, "not-installed");
  assert.deepEqual(wslMissingCalls, ["docker:container", "wsl.exe:--exec"]);
  const wslTimedOut = await findGatewayDockerBackend((program) => Promise.resolve({ exitCode: program === "docker" ? 0 : 124, stdout: "" }), targets);
  assert.equal(wslTimedOut.kind, "unavailable");
  assert.equal(wslTimedOut.wsl.result.exitCode, 124);
});
