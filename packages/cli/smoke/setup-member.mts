#!/usr/bin/env node
import { createModelGatewayDockerAdapter } from "../src/model-gateway-install.ts";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSetupCommand } from "../src/setup-command.ts";
import { encodeSetupJoin } from "../src/setup-join.ts";
import { HumanStepRequired } from "../src/setup-handoffs.ts";
import { checkSetupReadiness } from "../src/setup-readiness.ts";
import { createSetupGatewaySignIn } from "../src/setup-gateway-sign-in.ts";
import { runSetupSteps } from "../src/setup-runner.ts";
import { emitHelperRun } from "../src/command-telemetry.ts";

const started = process.hrtime.bigint();
const root = await mkdtemp(join(tmpdir(), "cairn-member-smoke-"));
const home = join(root, "home");
const environment = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
let exitCode = 1;
try {
  await mkdir(home, { mode: 0o700 });
  await writeFile(join(root, ".nvmrc"), "22.23.4\n");
  const lines: string[] = [];
  const questions: string[] = [];
  const responses = ["setup-test-member", "no", "yes", "no", "no"];
  const destination = { hostNodeId: "setup-test-host", uplinkUrl: "ws://127.0.0.1:8422/connector", reviewResearchHost: "setup-test-host", corpusRepository: "git@github.com:tester/corpus.git", modelGatewayMachine: null };
  const options = { environment, repositoryRoot: root, platform: process.platform, docker: createModelGatewayDockerAdapter(process.platform), isTTY: true, print: (line: string) => lines.push(line),
    prompt: (question: string) => {
      questions.push(question);
      const next = responses.shift();
      assert.notEqual(next, undefined, `Unexpected prompt: ${question}`);
      return Promise.resolve(next!);
    },
  };
  assert.equal(await runSetupCommand(["--join", "corrupt"], options), 1);
  assert.equal(questions.length, 0);
  assert.equal(await runSetupCommand(["--join", encodeSetupJoin(destination)], options), 0);
  assert.ok(lines.includes("Destination host: setup-test-host") && lines.at(-1) === "No changes made.");
  assert.ok(questions.includes("Continue with host setup-test-host?"));
  const configHome = await lstat(join(home, "config")).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  assert.equal(configHome, undefined);
  console.log(JSON.stringify({ platform: process.platform, node: process.versions.node, corruptJoinRefused: true, destinationShown: true, confirmationDeclined: true, noInstallWrites: true }));
  if (process.platform === "win32") {
    const docker = await checkSetupReadiness("docker", { platform: process.platform, architecture: process.arch, environment: process.env, signal: new AbortController().signal });
    console.log(JSON.stringify({ check: "docker", ...docker }));
    if (docker.state !== "done-and-ours") { exitCode = 3; throw new HumanStepRequired(docker.reason); }
  }
  const gateway = createSetupGatewaySignIn({ print: line => console.log(line), interactive: false, applies: () => true,
    check: () => Promise.resolve({ state: "done-and-ours" }), install: () => assert.fail("Provider sign-in must not start") });
  const handoff = await runSetupSteps([gateway.step], { answers: {}, environment, platform: process.platform, repositoryRoot: root }, { isTTY: false, print: line => console.log(line) });
  assert.equal(handoff.exitCode, 3);
  assert.equal(handoff.stepId, "gateway-sign-in");
  assert.equal(handoff.reason, "Sign in to the model gateway in a terminal.");
  console.log(JSON.stringify({ gatewayTTYHandoff: true, providerSignInStarted: false }));
  console.log(JSON.stringify({ memberAdmission: "not-run", reason: "No test host supplied" }));
  exitCode = 0;
} finally {
  await rm(root, { recursive: true, force: true });
  await emitHelperRun("setup-member.mts", started, exitCode, environment, line => process.stderr.write(`${line}\n`));
  process.exitCode = exitCode;
  console.log(JSON.stringify({ scratchRemoved: true }));
}
