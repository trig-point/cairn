import assert from "node:assert/strict";
import test from "node:test";
import { createDockerBackendSelector } from "../src/docker-backend.ts";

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
