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
  const ids = new Set([id, ""]);
  const asked: string[] = [];
  assert.deepEqual(await findGatewayDockerBackend((program, args) => { asked.push(`${program} ${args.join(" ")}`); return Promise.resolve({ exitCode: 0, stdout: `${id}\n` }); }, ids), { kind: "found", backend: "native" });
  assert.deepEqual(asked, ["docker container ls --all --no-trunc --format {{.ID}}"]);
  assert.deepEqual(await findGatewayDockerBackend((program) => Promise.resolve({ exitCode: 0, stdout: program === "docker" ? "\nother\n" : `other\n${id}\n` }), ids),
    { kind: "found", backend: "wsl", native: { status: "absent", result: { exitCode: 0, stdout: "\nother\n" } } });
  const bothAbsent = await findGatewayDockerBackend(() => Promise.resolve({ exitCode: 0, stdout: "\n" }), ids);
  assert.deepEqual(bothAbsent, { kind: "not-found", native: { status: "absent", result: { exitCode: 0, stdout: "\n" } }, wsl: { status: "absent", result: { exitCode: 0, stdout: "\n" } } });
  const wslTimedOut = await findGatewayDockerBackend((program) => Promise.resolve({ exitCode: program === "docker" ? 0 : 124, stdout: "" }), ids);
  assert.deepEqual(wslTimedOut, { kind: "not-found", native: { status: "absent", result: { exitCode: 0, stdout: "" } }, wsl: { status: "unavailable", result: { exitCode: 124, stdout: "" } } });
});
