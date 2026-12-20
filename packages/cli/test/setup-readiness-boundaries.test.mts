import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSetupReadinessRuntime } from "../src/setup-readiness-runtime.ts";
import type { SetupToolContext } from "../src/setup-tool-spec.ts";

const context: SetupToolContext = { platform: "darwin", architecture: "arm64", environment: process.env, signal: new AbortController().signal };

for (const source of ["DOCKER_HOST", "remote context", "local socket", "observation failure"] as const) {
  void test(`Docker checks the actual endpoint: ${source}`, { skip: process.platform === "win32" }, async (testContext) => {
    const root = await mkdtemp(join(tmpdir(), "readiness-docker-"));
    testContext.after(() => rm(root, { recursive: true, force: true }));
    const executable = join(root, "docker");
    const endpoint = source === "remote context" ? "ssh://remote.example" : "unix:///var/run/docker.sock";
    await writeFile(executable, `#!${process.execPath}\nif(process.argv[2]==='context') { ${source === "observation failure" ? "process.kill(process.pid,'SIGKILL');" : `process.stdout.write(process.env.DOCKER_HOST || ${JSON.stringify(endpoint)});`} } else process.stdout.write('28.0.1');\n`);
    await chmod(executable, 0o700);
    const environment = { ...process.env, PATH: root, DOCKER_HOST: source === "DOCKER_HOST" ? "tcp://remote.example:2375" : undefined, DOCKER_CONTEXT: source === "remote context" ? "remote" : undefined };
    const reading = await createSetupReadinessRuntime({ ...context, environment }).docker();
    assert.equal(reading.state, source === "local socket" ? "done-and-ours" : source === "observation failure" ? "unknown" : "conflicting");
  });
}
