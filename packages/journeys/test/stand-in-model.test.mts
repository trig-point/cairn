#!/usr/bin/env node
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { appendFile, link, mkdir, mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { setImmediate as nextTurn } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { prependPromptSenderLine, SETUP_CHECK_CORPUS_TOOL } from "@cairn/contract";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX, GITHUB_HOST } from "@cairn/contract/config";
import { cliSignInFixtures } from "../../../test-support/agent-sign-in-status.fixture.mts";
import { installedAgentStartArgs, privateDirectory, waitForInstalledModelRequest, writePrivateNewFile } from "../support/install-access.mts";
import { publish } from "../support/install-macos-host-guest.mts";
import { journeySignInEvidence, signInSecrets } from "../support/journey-sign-in-evidence.mts";
import { deployedSignInOutcome, journeySignIn, readSignInEvidenceHistory } from "../support/journey-sign-in.mts";
import { captureSignInCommand, journeySignInStatus, SIGN_IN_PROBE_TIMEOUT_MS, type SignInOutput } from "../support/journey-sign-in-status.mts";
import { claudeSettings, claudeState, codexConfig, failedStepOutput, pointAgentsAtStandIn, requestCounts, STAND_IN_PORT, STAND_IN_TOKEN, standInAnswer, standInFailures, standInReply, standInServer } from "../support/stand-in-model.mts";
import { branchName, CHANGED_CONTENT, CHANGED_FILE, CHECKOUT, COMMIT_MESSAGE, COMMIT_STEP, PULL_REQUEST_BODY, PULL_REQUEST_STEP, PULL_REQUEST_TITLE } from "../support/stand-in-work.mts";

void test("installed CLI checks use the cheap model and low effort", async context => {
  for (const [kind, model] of [["claude", "claude-haiku-5-5"], ["codex", "gpt-6-luna"]] as const) {
    await context.test(kind, () => {
      assert.deepEqual(installedAgentStartArgs("check", "m1", kind, "/work", "/work/brief"),
        ["lane", "start", "check", "--machine", "m1", "--kind", kind, "--cwd", "/work", "--model", model, "--effort", "low", "--brief", "/work/brief"]);
    });
  }
});

void test("the agent config keeps the provisioned Codex line and Claude's other settings, and refuses a Codex config that already names a model", () => {
  assert.equal(codexConfig('cli_auth_credentials_store = "file"\n[mcp_servers.other]\ncommand = "other"\n', 4000), 'model = "stand-in"\nmodel_provider = "standin"\ncli_auth_credentials_store = "file"\n'
    + '[mcp_servers.other]\ncommand = "other"\n\n[model_providers.standin]\nname = "Stand-in"\nbase_url = "http://127.0.0.1:4000/v1"\nwire_api = "responses"\n');
  assert.throws(() => codexConfig('model = "gpt"\n'), /already names a model/u);
  assert.deepEqual(JSON.parse(claudeSettings('{"theme":"dark","env":{"KEEP":"1"}}', 4000)), { theme: "dark",
    env: { KEEP: "1", ANTHROPIC_BASE_URL: "http://127.0.0.1:4000", ANTHROPIC_AUTH_TOKEN: STAND_IN_TOKEN, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } });
  assert.equal((JSON.parse(claudeSettings(undefined)) as { env: Record<string, string> }).env.ANTHROPIC_BASE_URL, `http://127.0.0.1:${STAND_IN_PORT}`);
  assert.throws(() => claudeSettings("[]"), /not an object/u);
  assert.deepEqual(JSON.parse(claudeState('{"projects":{"/w":{}},"hasCompletedOnboarding":false}')), { projects: { "/w": {} }, hasCompletedOnboarding: true });
});

void test("the one-computer Claude starts in manual mode while keeping its other permission settings", () => {
  const settings = JSON.parse(claudeSettings('{"permissions":{"allow":["Read"],"defaultMode":"auto"}}', STAND_IN_PORT, true)) as { permissions: unknown };
  assert.deepEqual(settings.permissions, { allow: ["Read"], defaultMode: "default" });
});

void test("the stand-in fails visibly when it never answered or an agent the journey started never asked it", () => {
  assert.deepEqual(standInFailures(false, undefined, [], {}), ["STAND_IN_UNAVAILABLE"]);
  const counts = requestCounts(["/v1/messages?beta=true", "/v1/models"]);
  assert.deepEqual(standInFailures(true, counts, ["claude"], {}), []);
  assert.deepEqual(standInFailures(true, counts, ["codex"], {}), ["STAND_IN_NOT_CALLED codex"]);
  assert.deepEqual(standInFailures(true, counts, ["claude"], requestCounts(["/v1/messages"])), ["STAND_IN_NOT_CALLED claude"]);
  for (const [after, before] of [[undefined, {}], [counts, undefined]] as const) assert.deepEqual(standInFailures(true, after, ["claude"], before), ["STAND_IN_NOT_CALLED claude (request counts unreadable)"]);
});

void test("a second install reuses its complete Codex stand-in config", () => {
  const provisioned = 'cli_auth_credentials_store = "file"\n[mcp_servers.other]\ncommand = "other"\n';
  const previous = codexConfig(provisioned);
  assert.equal(codexConfig(previous), previous);
  const afterTrustSeed = previous + '\n[projects."/work/project"]\ntrust_level = "trusted"\n';
  assert.equal(codexConfig(afterTrustSeed), afterTrustSeed);
  const empty = codexConfig("");
  assert.equal(codexConfig(empty), empty);

  const conflicts = [
    previous.replace("127.0.0.1", "localhost"),
    previous.replace('wire_api = "responses"\n', ""),
    previous + 'requires_openai_auth = true\n',
    previous + '\n[profiles.work]\nmodel = "custom"\nmodel_provider = "openai"\n',
    previous + '\n[profiles.work]\n"model" = "custom"\n"model_provider" = "openai"\n',
    previous.replace('[mcp_servers.other]\n', 'profile = "work"\n[mcp_servers.other]\n'),
    'model_provider = "custom"\n',
    '"model" = "custom"\n',
  ];
  for (const config of conflicts) {
    assert.throws(() => codexConfig(config), /already names a model/u);
  }
  const duplicate = previous.replace('[mcp_servers.other]\n', 'model = "custom"\n[mcp_servers.other]\n');
  assert.throws(() => codexConfig(duplicate), /invalid TOML/u);
  assert.throws(() => codexConfig('model_providers = { other = { name = "Unused" } }\n'), /invalid TOML/u);
});

void test("stand-in setup avoids rewriting reused or invalid Codex config", async context => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-stand-in-"));
  context.after(() => rm(folder, { recursive: true }));
  const codexHome = join(folder, ".codex");
  const configPath = join(codexHome, "config.toml");
  const existing = Buffer.from(codexConfig(""));
  await mkdir(codexHome);
  await writeFile(configPath, existing);
  await utimes(configPath, 946684800, 946684800);
  const originalModifiedAt = (await stat(configPath)).mtimeMs;
  await pointAgentsAtStandIn(folder, () => Promise.resolve(true));
  assert.equal((await stat(configPath)).mtimeMs, originalModifiedAt);
  assert.deepEqual(await readFile(configPath), existing);

  const bytes = Buffer.concat([existing, Buffer.from([0x23, 0x20, 0xe9])]);
  await writeFile(configPath, bytes);
  await assert.rejects(pointAgentsAtStandIn(folder, () => Promise.resolve(true)), { code: "ERR_ENCODING_INVALID_ENCODED_DATA" });
  assert.deepEqual(await readFile(configPath), bytes);
});

void test("CAI-3918 a setup stage that called the model, or whose counts are unreadable, fails naming the agent", () => {
  const counts = requestCounts(["/v1/messages", "/v1/models"]);
  assert.deepEqual(standInFailures(true, counts, [], {}, ["claude", "codex"]), ["STAND_IN_CALLED_DURING_SETUP claude"]);
  assert.deepEqual(standInFailures(true, counts, [], counts, ["claude", "codex"]), []);
  assert.deepEqual(standInFailures(true, undefined, [], {}, ["codex"]), ["STAND_IN_CALLED_DURING_SETUP codex (request counts unreadable)"]);
});

void test("the stand-in answers a Reply with exactly ask with its token, whatever the token is", () => assert.equal(standInReply([{ role: "user", content: [{ type: "text", text: "Reply with exactly CAIRN_CHECK_0b6c. Do not use tools." }] }]), "CAIRN_CHECK_0b6c"));

const bash = [{ function: { name: "Read" } }, { function: { name: "Bash" } }];
const user = (content: string) => ({ role: "user", content }), said = (content: string) => ({ role: "assistant", content });
const called = (id: string) => ({ role: "assistant", content: null, tool_calls: [{ id }] }), output = (id: string, content: string) => ({ role: "tool", tool_call_id: id, content });
const ordered = ({ command }: { command: string }, description: string) => ({ toolCalls: [{ name: "Bash", arguments: JSON.stringify({ command, description }) }] });
const commitPrompt = "One-computer test, step 1: commit on branch one-computer-4711.", pullPrompt = "One-computer test, step 2: push branch one-computer-4711 and open the pull request.";
const reminder = "<system-reminder>\nToday\n</system-reminder>\n", interrupted = "[Request interrupted by user for tool use]\n";
const commitOrder = ordered(COMMIT_STEP, "One-computer test, step 1:"), pullOrder = ordered(PULL_REQUEST_STEP, "One-computer test, step 2:");

void test("the latest work prompt without an answer gets its own command", () => {
  assert.deepEqual([COMMIT_STEP.prompt(4711), PULL_REQUEST_STEP.prompt(4711)], [commitPrompt, pullPrompt]);
  for (const [messages, expected] of [
    [[user(`${reminder}${commitPrompt}`)], commitOrder],
    [[user(commitPrompt), called("one"), output("one", COMMIT_STEP.mark), said("Step 1 done."), user(pullPrompt)], pullOrder],
    [[user(commitPrompt), user(pullPrompt)], pullOrder],
    // The library puts a message's text before its tool results.
    [[user(commitPrompt), called("one"), user(`${interrupted}${pullPrompt}`), output("one", "The tool use was rejected")], pullOrder],
    [[user(commitPrompt), called("one"), output("one", "The tool use was rejected"), user(pullPrompt)], pullOrder],
  ] as const) assert.deepEqual(standInAnswer([...messages], bash), expected);
});

void test("a work prompt from the page, which starts with the host's line about its sender, gets its command; a second such line or one inside does not", () => {
  const sent = (prompt: string) => prependPromptSenderLine(prompt, { kind: "operator" }, "0123456789ab");
  for (const [prompt, expected] of [
    [sent(commitPrompt), commitOrder], [`${reminder}${sent(commitPrompt)}`, commitOrder], [`${interrupted}${sent(pullPrompt)}`, pullOrder],
    [sent(sent(commitPrompt)), { content: "READY" }], [`Hello\n${sent(commitPrompt)}`, { content: "READY" }], [sent("Hello"), { content: "READY" }],
  ] as const) assert.deepEqual(standInAnswer([user(prompt)], bash), expected, prompt);
});

void test("a work step ends as done only when its own command printed its last line", () => {
  const refused = `This Bash command contains multiple operations. The following parts require approval: git -C repository add one-computer.txt, echo ${COMMIT_STEP.mark}`;
  for (const [prompt, result, expected] of [
    [commitPrompt, "[one-computer-4711 1a2b3c4] One-computer test change\r\none-computer-step-1-done", "Step 1 done."],
    [pullPrompt, "one-computer-step-2-done\nTo ../remote.git", "Step 2 done."],
    [commitPrompt, refused, "Step 1 failed."],
    [pullPrompt, "Exit code 128\nfatal: Could not read from remote repository.", "Step 2 failed."],
    [pullPrompt, "one-computer-step-1-done", "Step 2 failed."],
  ] as const) assert.deepEqual(standInAnswer([user("Earlier"), said("READY"), user(prompt), called("two"), user(reminder), output("two", result)], bash), { content: expected });
  assert.deepEqual(standInAnswer([user(commitPrompt), called("two"), output("one", COMMIT_STEP.mark)], bash), commitOrder);
});

void test("a failed work step logs its last lines with tokens removed, and a passed step logs nothing extra", async context => {
  const githubPat = `${GITHUB_FINE_GRAINED_TOKEN_PREFIX}11ABCDEFG_0123456789`;
  const classicPat = `${["gh", "p"].join("")}_0123456789abcdefghijklmnop`;
  const urlValue = "invented-url-value";
  const cairnHeader = "invented-relay-value";
  const lines = [
    ...Array.from({ length: 12 }, (_, index) => `line ${index + 1}`),
    `Authorization: Basic dXNlcjpwYXNz`,
    `Authorization: Cairn ${cairnHeader}`,
    `https://x-access-token:${urlValue}@${GITHUB_HOST}/trig-point/first-day-test.git`,
    `token=${githubPat} classic=${classicPat}`,
    `fatal: could not read Username for 'https://${GITHUB_HOST}'`,
  ];
  const line = failedStepOutput([user(pullPrompt), called("two"), output("two", lines.join("\n"))], bash);
  assert.ok(line?.startsWith(`STAND_IN_STEP_FAILED ${PULL_REQUEST_STEP.ask} `));
  const logged = JSON.parse(line!.slice(`STAND_IN_STEP_FAILED ${PULL_REQUEST_STEP.ask} `.length)) as string;
  assert.ok(!logged.includes("line 1\n") && logged.includes("line 12"), logged);
  assert.ok(logged.includes(`fatal: could not read Username for 'https://${GITHUB_HOST}'`), logged);
  assert.ok(logged.includes("Authorization: Basic [redacted]"), logged);
  assert.ok(logged.includes("Authorization: Cairn [redacted]"), logged);
  assert.ok(logged.includes(`https://x-access-token:[redacted]@${GITHUB_HOST}/trig-point/first-day-test.git`), logged);
  for (const leaked of [githubPat, classicPat, urlValue, cairnHeader, "dXNlcjpwYXNz"]) assert.ok(!logged.includes(leaked), `leaked ${leaked}`);
  assert.equal(failedStepOutput([user(pullPrompt), called("two"), output("two", `ok\n${PULL_REQUEST_STEP.mark}`)], bash), undefined);
  assert.equal(failedStepOutput([user(commitPrompt), called("one"), output("one", "Exit code 1\npermission denied")], bash), `STAND_IN_STEP_FAILED ${COMMIT_STEP.ask} "Exit code 1\\npermission denied"`);
  const logs: string[] = [];
  const logMock = context.mock.method(console, "log", (entry: string) => { logs.push(entry); });
  context.after(() => logMock.mock.restore());
  const server = await standInServer(0, 0);
  await server.start();
  context.after(() => server.stop());
  const call = { type: "tool_use", id: "tool_1", name: "Bash", input: { command: PULL_REQUEST_STEP.command } };
  await fetch(`${server.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet", max_tokens: 100, tools: [{ name: "Bash", description: "Runs a command", input_schema: { type: "object" } }],
      messages: [{ role: "user", content: pullPrompt }, { role: "assistant", content: [call] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tool_1", content: [{ type: "text", text: `fatal: failed\n${githubPat}` }] }] }] }) });
  const stepLog = logs.find(entry => entry.startsWith("STAND_IN_STEP_FAILED "));
  assert.equal(stepLog, `STAND_IN_STEP_FAILED ${PULL_REQUEST_STEP.ask} "fatal: failed\\n[redacted]"`);
});

void test("every prompt but the two exact work prompts keeps the plain reply", () => {
  const worked = [user(commitPrompt), called("one"), output("one", COMMIT_STEP.mark), said("Step 1 done.")];
  for (const prompt of ["Hello", reminder, `What does "${commitPrompt}" do?`, `${commitPrompt} Then stop.`, commitPrompt.replace("4711", "04711"), commitPrompt.replace("-4711", "")]) {
    assert.deepEqual(standInAnswer([...worked, user(prompt)], bash), { content: "READY" }, prompt);
  }
  assert.deepEqual(standInAnswer([user(commitPrompt), called("one"), user(`${interrupted}Hello`), output("one", "The tool use was rejected")], bash), { content: "READY" });
  assert.deepEqual(standInAnswer([...worked, user("Reply with exactly TOKEN_1. Do not use tools.")], bash), { content: "TOKEN_1" });
  // Codex names its shell tool differently, and Claude's own request for a session title offers no tools.
  for (const tools of [[{ function: { name: "shell" } }], [], undefined]) assert.deepEqual(standInAnswer([user(commitPrompt)], tools), { content: "READY" });
});

void test("the running stand-in orders the command and reads Claude's own form of the result", async context => {
  const server = await standInServer(0, 0);
  await server.start();
  context.after(() => server.stop());
  const ask = async (messages: object[]) => {
    const response = await fetch(`${server.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet", max_tokens: 100, tools: [{ name: "Bash", description: "Runs a command", input_schema: { type: "object" } }], messages }) });
    return (await response.json() as { content: { type: string; id?: string; name?: string; input?: { command: string }; text?: string }[] }).content;
  };
  const prompt = { role: "user", content: [{ type: "text", text: reminder }, { type: "text", text: commitPrompt }] };
  const [call] = await ask([prompt]);
  assert.deepEqual([call?.type, call?.name, call?.input?.command], ["tool_use", "Bash", COMMIT_STEP.command]);
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: call!.id, content: [{ type: "text", text: `committed\n${COMMIT_STEP.mark}` }] }] };
  assert.deepEqual((await ask([prompt, { role: "assistant", content: [call!] }, result])).map(({ text }) => text), ["Step 1 done."]);
});

const checkMarker = "CAIRN_CHECK_0b6c", checkAsk = `Call the index_status tool of the cairn-corpus server once and use no other tool. Then reply with exactly ${checkMarker}.`;
const claudeTool = { function: { name: "mcp__cairn-corpus__index_status" } }, loader = { function: { name: "ToolSearch" } };
const codexTools = [{ function: { name: "exec_command" } }, { namespace: "mcp__other", function: { name: "index_status" } }, { namespace: "mcp__cairn_corpus", function: { name: "index_status" } }];
const calls = (id: string, name: string) => ({ role: "assistant", content: null, tool_calls: [{ id, function: { name } }] });
const statusLines = "engine: bm25\ndocs: 12\nembedder: none (0d): DISABLED";
const loadCall = { toolCalls: [{ name: "ToolSearch", arguments: JSON.stringify({ query: "select:mcp__cairn-corpus__index_status", max_results: 1 }) }] };
const claudeCall = { toolCalls: [{ name: "mcp__cairn-corpus__index_status", arguments: "{}" }] }, codexCall = { toolCalls: [{ name: "index_status", arguments: "{}", namespace: "mcp__cairn_corpus" }] };

void test("setup's check with a tool gets that tool's call first, for Claude and for Codex", () => {
  // Claude names a tool it hasn't loaded only in its notes, and reports a loaded one as text before the empty result.
  const loaded = [user(`${reminder}${checkAsk}`), calls("load", "ToolSearch"), user("Tool loaded."), output("load", "")];
  for (const [messages, tools, expected] of [
    [[user(checkAsk)], codexTools, codexCall],
    [[user("Reply with READY. Do not use tools."), said("READY"), user(`${reminder}${checkAsk}`)], [...bash, loader], loadCall],
    [loaded, [...bash, loader, claudeTool], claudeCall],
    [[user(checkAsk)], [...bash, loader, claudeTool], claudeCall],
  ] as const) assert.deepEqual(standInAnswer([...messages], [...tools]), expected);
});

void test("setup's check gets its marker only after its own tool printed its status", () => {
  const codexResult = (text: string) => ({ role: "tool", tool_call_id: "status", content: [{ type: "input_text", text: "Wall time: 0.0016 seconds\nOutput:" }, { type: "input_text", text }] });
  for (const [result, tools, name] of [
    [output("status", statusLines), [...bash, loader, claudeTool], "mcp__cairn-corpus__index_status"], [codexResult(statusLines), codexTools, "index_status"],
  ] as const) assert.deepEqual(standInAnswer([user(checkAsk), calls("status", name), result], [...tools]), { content: checkMarker });
  for (const [result, tools, name] of [
    [output("status", "[host-unreachable] The corpus host cannot be reached."), [claudeTool], "mcp__cairn-corpus__index_status"],
    [output("status", ""), [claudeTool], "mcp__cairn-corpus__index_status"],
    [codexResult("[host-unreachable] The corpus host cannot be reached."), codexTools, "index_status"],
  ] as const) assert.deepEqual(standInAnswer([user(checkAsk), calls("status", name), result], [...tools]), { content: "The tool did not answer." });
  assert.deepEqual(standInAnswer([user(checkAsk)], bash), { content: "The tool is not offered." });
  assert.deepEqual(standInAnswer([user(checkAsk), calls("load", "ToolSearch"), output("load", "No matching deferred tools found")], [...bash, loader]), { content: "The tool is not offered." });
});

// Journeys may not import CLI source, so the check's two questions are read from checkPrompt in packages/cli/src/setup-plane-agent.ts.
void test("the stand-in understands both questions as setup's check words them", async () => {
  const source = await readFile(new URL("../../cli/src/setup-plane-agent.ts", import.meta.url), "utf8");
  const body = /^function checkPrompt\(.*?^\}/msu.exec(source)?.[0] ?? "";
  const questions = [...body.matchAll(/`([^`]+)`/gu)].map(([, words]) => words!.replaceAll("${marker}", checkMarker).replaceAll("${SETUP_CHECK_CORPUS_TOOL}", SETUP_CHECK_CORPUS_TOOL));
  assert.deepEqual(questions.map(question => standInAnswer([user(question)], codexTools)), [codexCall, { content: checkMarker }], questions.join("\n"));
});

void test("the running stand-in orders Codex's grouped tool and reads its result", async context => {
  const server = await standInServer(0, 0);
  await server.start();
  context.after(() => server.stop());
  const ask = async (input: object[]) => {
    const tools = [{ type: "namespace", name: "mcp__cairn_corpus", tools: [{ type: "function", name: "index_status", parameters: { type: "object" } }] }];
    const response = await fetch(`${server.url}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "stand-in", tools, input }) });
    return (await response.json() as { output: { type: string; name?: string; namespace?: string; call_id?: string; content?: { text: string }[] }[] }).output;
  };
  const question = { type: "message", role: "user", content: [{ type: "input_text", text: checkAsk }] };
  const [call] = await ask([question]);
  assert.deepEqual([call?.type, call?.namespace, call?.name], ["function_call", "mcp__cairn_corpus", "index_status"]);
  const result = { type: "function_call_output", call_id: call!.call_id, output: [{ type: "input_text", text: statusLines }] };
  assert.deepEqual((await ask([question, call!, result])).flatMap(({ content }) => content ?? []).map(({ text }) => text), [checkMarker]);
});

void test("the two commands commit only their own file, push the prepared branch and open the pull request", { skip: process.platform === "win32" }, async context => {
  const folder = await mkdtemp(join(await realpath(tmpdir()), "cairn-stand-in-work-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const bin = join(folder, "bin"), checkout = join(folder, CHECKOUT), remote = join(folder, "remote.git"), calls = join(folder, "gh-calls");
  await Promise.all([mkdir(bin), mkdir(checkout)]);
  await writeFile(join(bin, "gh"), '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@" >> "$GH_CALLS"\n', { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: folder, GH_CALLS: calls, GIT_CONFIG_NOSYSTEM: "1" };
  const shell = (command: string, cwd = checkout) => { const { status, stdout, stderr } = spawnSync("/bin/sh", ["-c", command], { cwd, env, encoding: "utf8", windowsHide: true }); return { status, stdout, stderr }; };
  assert.ok(!COMMIT_STEP.command.includes(CHECKOUT) && !PULL_REQUEST_STEP.command.includes(CHECKOUT), "commands must run from the checkout folder itself");
  const prepared = shell(`git init -q --bare remote.git && cd ${CHECKOUT} && git init -q -b main && git config user.name Test && git config user.email test@example.invalid && echo one > README && git add README && git commit -qm first`
    + ` && git remote add origin "${remote}" && git switch -qc ${branchName(4711)} && echo other > other.txt && git add other.txt`, folder);
  assert.equal(prepared.status, 0, prepared.stderr);
  // One shell for both, starting inside the checkout as the one-computer agent does.
  const worked = shell(`${COMMIT_STEP.command}\n${PULL_REQUEST_STEP.command}\npwd`);
  assert.deepEqual(worked.stdout.split("\n").filter(line => [COMMIT_STEP.mark, PULL_REQUEST_STEP.mark, folder, checkout].includes(line)), [COMMIT_STEP.mark, PULL_REQUEST_STEP.mark, checkout], worked.stderr);
  assert.equal(shell(`git --git-dir=remote.git show --format=%B --name-only ${branchName(4711)}`, folder).stdout, `${COMMIT_MESSAGE}\n\n\n${CHANGED_FILE}\n`);
  assert.equal(shell(`git --git-dir=remote.git show ${branchName(4711)}:${CHANGED_FILE}`, folder).stdout, CHANGED_CONTENT);
  assert.deepEqual((await readFile(calls, "utf8")).trimEnd().split("\n"), [checkout, "pr", "create", "--title", PULL_REQUEST_TITLE, "--body", PULL_REQUEST_BODY]);
  await rm(remote, { recursive: true });
  assert.notEqual(shell(PULL_REQUEST_STEP.command).status, 0);
});

void test("the installed lane stops only after its endpoint records a new request", async () => {
  const endpoint = "/v1/responses", nextRead = Promise.withResolvers<void>(), recorded = Promise.withResolvers<void>();
  let reads = 0;
  const stop = waitForInstalledModelRequest("nightly-codex", endpoint, 1, async () => {
    if (++reads === 1) return requestCounts([endpoint, "/v1/messages"]);
    nextRead.resolve();
    await recorded.promise;
    return requestCounts([endpoint, endpoint, "/v1/messages"]);
  }).then(() => "stopped");
  try {
    assert.equal(await Promise.race([nextRead.promise.then(() => "waiting for journal"), stop]), "waiting for journal");
  } finally { recorded.resolve(); }
  assert.equal(await stop, "stopped");
});

const codexReady = { exitCode: 0, stdout: "", stderr: "Logged in using ChatGPT" };
const codexConfigText = 'cli_auth_credentials_store = "file"\n[mcp_servers.cairn-corpus]\ncommand = "cairn"\n';
const fakeCodexAuth = (input: string) => JSON.stringify({ OPENAI_API_KEY: input.trim() });
const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";

async function realSignInFixture(context: TestContext) {
  const home = await mkdtemp(join(await realpath(tmpdir()), "cairn-sign-in-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const codex = join(home, ".codex"), work = join(home, "private"), auth = join(codex, "auth.json"), config = join(codex, "config.toml");
  await Promise.all([mkdir(codex), mkdir(work)]);
  await writeFile(config, codexConfigText);
  const account = "fixture-desktop", masks: string[] = [];
  const keychain = '{"claudeAiOauth":{"accessToken":"synthetic-claude-keychain-token","refreshToken":"synthetic-refresh-keychain-token"}}';
  const make = (output: SignInOutput = codexReady, agent: "claude" | "codex" = "codex", privateCodexAuthFile?: string) => journeySignIn({ agent, accountHome: home, account, privateRunDirectory: work,
    environment: { [homeKey]: join(home, "foreign"), CODEX_HOME: codex, OPENAI_API_KEY: "synthetic-ambient-key" }, mask: line => masks.push(line),
    ...(privateCodexAuthFile ? { privateCodexAuthFile } : {}),
    readClaudeKeychain: () => Promise.resolve(keychain),
    claude: (_args, environment) => {
      assert.equal(environment[homeKey], home);
      return Promise.resolve(cliSignInFixtures[0][1]);
    },
    codex: async (args, environment, input) => {
      assert.equal(environment.OPENAI_API_KEY, undefined);
      if (args[1] === "status") return output;
      await writeFile(join(environment.CODEX_HOME!, "auth.json"), fakeCodexAuth(input!));
      return { exitCode: 0, stdout: "", stderr: "" };
    } });
  return { make, account, auth, config, home, work };
}

void test("real auth and MCP config survive the stand-in stage", async context => {
  const { make, account, auth, config, work } = await realSignInFixture(context);
  const run = make(), real = { account, environment: run.environment.deployed }, isolated = run.environment["stand-in"];
  const credential = fakeCodexAuth("synthetic-real-key");
  await writeFile(auth, credential);
  await run.prepareStandIn(real);
  await assert.rejects(run.verifyStandIn(real), /installed-home/u);
  await run.verifyStandIn({ account, environment: isolated });
  assert.equal(await readFile(join(isolated.CODEX_HOME, "auth.json"), "utf8"), fakeCodexAuth(STAND_IN_TOKEN));
  const restored = join(work, "agent-sign-in", "restored");
  await writeFile(restored, "");
  await make().restoreAfterStandIn(() => Promise.resolve());
  assert.equal(await readFile(restored, "utf8"), account);
  assert.equal(await readFile(auth, "utf8"), credential);
  assert.equal(await readFile(config, "utf8"), codexConfigText);
  await appendFile(join(isolated.CODEX_HOME, "config.toml"), '\n[mcp_servers.cairn-corpus]\ncommand = "cairn"\n');
  await run.verifyCorpusRegistration(real, () => Promise.reject(new Error("Existing registration must be kept")));
  assert.equal(await run.deployed(real, () => Promise.resolve(codexReady)), "complete");
  await writeFile(auth, fakeCodexAuth("synthetic-rotated-key"));
  await make().evidence.refresh();
  assert.deepEqual(new Set(await readSignInEvidenceHistory(run.tokenHistory)), new Set(["synthetic-real-key", "synthetic-ambient-key", "synthetic-rotated-key"]));
  await run.cleanStandIn();
  await assert.rejects(readFile(join(isolated.CODEX_HOME, "auth.json")), { code: "ENOENT" });

  const tart = await realSignInFixture(context);
  const claude = tart.make(undefined, "claude");
  const keychainCommand = context.mock.method(childProcess, "execFile", () => assert.fail("The injected reader must keep the real keychain closed"));
  syncBuiltinESMExports();
  context.after(() => { keychainCommand.mock.restore(); syncBuiltinESMExports(); });
  const claudeLaunch = { account: tart.account, environment: { ...claude.environment.deployed, [homeKey]: tart.home } };
  for (const home of [join(tart.home, "foreign"), "."]) {
    await assert.rejects(claude.prepareStandIn({ ...claudeLaunch, environment: { ...claudeLaunch.environment, [homeKey]: home } }), /installed-home/u);
  }
  await claude.prepareStandIn(claudeLaunch);
  assert.ok((await readSignInEvidenceHistory(claude.tokenHistory)).includes("synthetic-claude-keychain-token"));
  const unexpected = join(tart.home, ".claude.json");
  await writeFile(unexpected, '{"hasCompletedOnboarding":true}');
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(claude.restoreAfterStandIn(() => Promise.resolve()), /stand-in-changed-real-files/u);
  await assert.rejects(readFile(unexpected), { code: "ENOENT" });
  assert.equal(await readFile(tart.config, "utf8"), codexConfigText);
  assert.equal(keychainCommand.mock.callCount(), 0);
});

void test("a temporary Codex seed leaves absent auth absent after refusal, interruption and use", async context => {
  const { make, account, auth, work } = await realSignInFixture(context);
  const seed = join(work, "seed.json"), pending = join(work, "agent-sign-in", "codex-seed.pending");
  const refused = make({ exitCode: 1, stdout: "", stderr: "Not logged in" }, "codex", seed);
  const credential = fakeCodexAuth("synthetic-private-seed");
  await writePrivateNewFile(seed, Buffer.from(fakeCodexAuth(STAND_IN_TOKEN)));
  await assert.rejects(refused.prepareStandIn({ account, environment: refused.environment.deployed }), /placement/u);
  await assert.rejects(readFile(auth), { code: "ENOENT" });
  await rm(seed);
  await writePrivateNewFile(seed, Buffer.from(credential));
  await assert.rejects(refused.prepareStandIn({ account, environment: refused.environment.deployed }), /absent/u);
  await assert.rejects(readFile(auth), { code: "ENOENT" });
  const run = make(codexReady, "codex", seed), real = { account, environment: run.environment.deployed };
  await run.prepareStandIn(real);
  await run.verifyStandIn({ account, environment: run.environment["stand-in"] });
  await run.restoreAfterStandIn(() => Promise.resolve());
  await appendFile(join(run.environment["stand-in"].CODEX_HOME, "config.toml"), '\n[mcp_servers.cairn-corpus]\ncommand = "cairn"\n');
  await run.verifyCorpusRegistration(real, () => Promise.reject(new Error("Existing registration must be kept")));
  await writePrivateNewFile(join(work, "agent-sign-in", "codex-seed.target"), Buffer.from(JSON.stringify({ account, runDirectory: work, authFile: auth })));
  await writePrivateNewFile(pending, Buffer.from(credential));
  await link(pending, auth);
  assert.equal(await run.deployed(real, async () => {
    assert.equal(await readFile(auth, "utf8"), credential);
    await rm(auth);
    await writeFile(auth, fakeCodexAuth("synthetic-private-rotation"));
    return codexReady;
  }), "complete");
  assert.ok((await readSignInEvidenceHistory(run.tokenHistory)).includes("synthetic-private-rotation"));
  await assert.rejects(readFile(auth), { code: "ENOENT" });
  const legitimate = fakeCodexAuth("synthetic-unrelated-login");
  const refusal = await run.deployed(real, async () => {
    await rm(auth);
    await writeFile(auth, legitimate);
    throw new Error("Interrupted before the invocation could certify ownership");
  }).catch((error: unknown) => error);
  assert.equal(await readFile(auth, "utf8").catch(() => null), legitimate);
  assert.match(String(refusal), /seed-ownership/u);
  await assert.rejects(make(codexReady, "codex", seed).deployed(real, () => Promise.resolve(codexReady)), /seed-ownership/u);
  assert.equal(await readFile(auth, "utf8"), legitimate);
});

void test("Claude checks the corpus override for the installed working directory", async context => {
  const { make, account, home } = await realSignInFixture(context);
  const run = make(codexReady, "claude"), isolated = run.environment["stand-in"];
  const cwd = join(home, "project", "subfolder"), real = { account, cwd, environment: run.environment.deployed };
  await mkdir(cwd, { recursive: true });
  const root = await realpath(join(cwd, ".."));
  await mkdir(join(root, ".git"));
  const mcpServers = { "cairn-corpus": { command: "cairn" } };
  await run.prepareStandIn(real);
  await run.verifyStandIn({ account, environment: isolated });
  await run.restoreAfterStandIn(() => Promise.resolve());
  await writeFile(join(isolated.CLAUDE_CONFIG_DIR, ".claude.json"), JSON.stringify({ mcpServers }));
  const state = join(home, ".claude.json");
  const override = JSON.stringify({ mcpServers, projects: { [root]: { mcpServers: { "cairn-corpus": { command: "other" } } } } });
  await writeFile(state, override);
  await assert.rejects(run.verifyCorpusRegistration(real, () => Promise.resolve()), /corpus-registration/u);
  await writeFile(state, JSON.stringify({ mcpServers }));
  await run.verifyCorpusRegistration(real, () => Promise.resolve());
  await writeFile(state, override);
  await assert.rejects(run.deployed(real, () => Promise.resolve(codexReady)), /corpus-registration/u);
});

void test("absent, unreadable and stand-in sign-ins refuse before install, and a deployed CLI denial refuses", async context => {
  const { make, account, auth, config } = await realSignInFixture(context);
  for (const [stderr, reason] of [["Not logged in", /absent/u], ["ERROR: login status unreadable", /probe-failed/u]] as const) {
    const run = make({ exitCode: 1, stdout: "", stderr });
    await assert.rejects(run.prepareStandIn({ account, environment: run.environment.deployed }), reason);
  }
  const run = make();
  await writeFile(auth, fakeCodexAuth(STAND_IN_TOKEN));
  await assert.rejects(run.prepareStandIn({ account, environment: run.environment.deployed }), /stand-in-residue/u);
  assert.equal(await readFile(config, "utf8"), codexConfigText);
  assert.equal(deployedSignInOutcome("claude", { exitCode: 1, stderr: "", stdout: JSON.stringify({ type: "result", is_error: true, result: "Not logged in · Please run /login" }) }), "sign-in-refused");
  assert.equal(deployedSignInOutcome("codex", { exitCode: 1, stdout: "", stderr: "ERROR: unexpected status 401 Unauthorized" }), "sign-in-refused");
  for (const [status, expected] of [["401 Unauthorized", "sign-in-refused"], ["403 Forbidden", "failed"]] as const) {
    const stdout = JSON.stringify({ type: "turn.failed", error: { message: `unexpected status ${status}: provider refused request` } });
    assert.equal(deployedSignInOutcome("codex", { exitCode: 1, stdout, stderr: "" }), expected);
  }
  for (const [agent, output, expected] of cliSignInFixtures) assert.equal(journeySignInStatus(agent, output).status, expected);
});

void test("artifact and job output refuse every harvested token, including rotation and wrapped UTF-16", async context => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cairn-sign-in-output-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const staging = join(root, "staging"), upload = join(root, "upload");
  const previousSummary = process.env.GITHUB_STEP_SUMMARY, summary = join(root, "job-summary.md");
  process.env.GITHUB_STEP_SUMMARY = summary;
  context.after(() => {
    if (previousSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = previousSummary;
  });
  await mkdir(staging);
  const initial = "synthetic-initial-access-token", rotated = "synthetic-rotated-access-token";
  let current = initial;
  const masks: string[] = [];
  const evidence = journeySignInEvidence(() => Promise.resolve([
    ...signInSecrets("codex", JSON.stringify({ tokens: { access_token: current, refresh_token: "synthetic-refresh-token", id_token: "synthetic-id-token" } })),
    ...signInSecrets("claude", '{"claudeAiOauth":{"accessToken":"synthetic-claude-access","refreshToken":"synthetic-claude-refresh"}}'),
  ]), line => masks.push(line));
  await evidence.refresh();
  current = rotated;
  const values = await evidence.refresh();
  for (const [index, token] of [initial, rotated, "synthetic-refresh-token", "synthetic-id-token", "synthetic-claude-access", "synthetic-claude-refresh"].entries()) {
    await writeFile(join(staging, `leak-${index}.log`), Buffer.from(`\ufeff${token.slice(0, 13)}\r\n\x1b[31m${token.slice(13)}`, "utf16le"));
    await assert.rejects(evidence.publish(Buffer.from(token), () => Promise.reject(new Error("Leaked into job log"))), /EVIDENCE_REFUSED/u);
  }
  await writeFile(join(staging, "clean.log"), "journey passed\n");
  await writeFile(join(staging, "archive.zip"), "opaque data");
  await writeFile(join(staging, "summary.md"), rotated);
  const historyDirectory = join(root, "private-history"), history = () => readSignInEvidenceHistory(historyDirectory);
  const publishRun = () => publish(staging, upload, ["fixture-legacy-token"], { history });
  assert.equal(await publish(staging, upload, []), undefined);
  assert.equal(await publishRun(), undefined);
  await privateDirectory(historyDirectory);
  const initialBatch = join(historyDirectory, "ae729f07-0186-4a31-9eed-76339ec1a1d9.json");
  const rotationBatch = join(historyDirectory, "ae729f07-0186-4a31-9eed-76339ec1a1da.json");
  await writePrivateNewFile(initialBatch, Buffer.from("malformed"));
  assert.equal(await publishRun(), undefined);
  await rm(initialBatch);
  await writePrivateNewFile(initialBatch, Buffer.from(JSON.stringify(values.filter(token => token !== rotated))));
  await writePrivateNewFile(rotationBatch, Buffer.from(JSON.stringify([rotated])));
  const pending = join(historyDirectory, "harvest-pending");
  await writePrivateNewFile(pending, Buffer.alloc(0));
  assert.equal(await publishRun(), undefined);
  await assert.rejects(stat(upload), { code: "ENOENT" });
  await rm(pending);
  assert.equal((await publishRun())?.length, 8);
  assert.equal(await readFile(join(upload, "clean.log"), "utf8"), "journey passed\n");
  for (const name of ["leak-0.log", "leak-1.log", "summary.md"]) await assert.rejects(readFile(join(upload, name)), { code: "ENOENT" });
  await assert.rejects(readFile(summary), { code: "ENOENT" });
  assert.ok(masks.includes(`::add-mask::${initial}`) && masks.includes(`::add-mask::${rotated}`));
});

void test("CAI-6081 the sign-in probe waits 90 seconds for a slow agent, then fails as a probe failure", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let outcome = "pending";
  const probe = captureSignInCommand(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], process.env)
    .then(() => { outcome = "settled"; }, (error: unknown) => { outcome = error instanceof Error ? error.message : "rejected"; });
  context.mock.timers.tick(89_999);
  await nextTurn();
  assert.equal(outcome, "pending");
  context.mock.timers.tick(1);
  await nextTurn();
  assert.equal(outcome, "JOURNEY_SIGN_IN_PROBE_FAILED");
  assert.equal(SIGN_IN_PROBE_TIMEOUT_MS, 90_000);
  await probe;
});

void test("CAI-6081 a timed-out Windows sign-in probe stops the program cmd.exe started", { skip: process.platform !== "win32" }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "sign-in-probe-tree-"));
  const pidPath = join(directory, "grandchild.pid"), script = join(directory, "idle.mjs"), batch = join(directory, "probe.cmd");
  let grandchild: number | undefined;
  context.after(async () => {
    if (grandchild !== undefined) try { process.kill(grandchild); } catch { /* already stopped */ }
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(script, 'import { renameSync, writeFileSync } from "node:fs";\nwriteFileSync(`${process.argv[2]}.tmp`, String(process.pid));\nrenameSync(`${process.argv[2]}.tmp`, process.argv[2]);\nsetInterval(() => {}, 60_000);\n');
  await writeFile(batch, `@"${process.execPath}" "${script}" "${pidPath}"\r\n`);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const probe = captureSignInCommand("cmd.exe", ["/d", "/c", batch], process.env, undefined, 5_000);
  while (grandchild === undefined) grandchild = await readFile(pidPath, "utf8").then(Number, () => nextTurn().then(() => undefined));
  context.mock.timers.tick(5_000);
  await assert.rejects(probe, { message: "JOURNEY_SIGN_IN_PROBE_FAILED" });
  while (processRunning(grandchild)) await nextTurn();
});

function processRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

void test("built fake model bundle rejects missing token, ignores env proxy, and stops when stdin closes", async context => {
  let proxyHits = 0;
  const proxy = createServer((req, res) => { proxyHits += 1; req.resume(); res.writeHead(403, { connection: "close" }); res.end(); });
  proxy.on("connect", (_req, socket) => { proxyHits += 1; socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); });
  await new Promise<void>(resolve => { proxy.listen(0, "127.0.0.1", resolve); });
  context.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`, http_proxy: `http://127.0.0.1:${(proxy.address() as { port: number }).port}` };
  delete env.NO_PROXY; delete env.no_proxy;
  const bundle = new URL("../../connector/dist/stand-in-model.mjs", import.meta.url);
  const child = childProcess.spawn(process.execPath, [fileURLToPath(bundle), "--kind", "claude", "--token", "tok"], { env, stdio: ["pipe", "pipe", "pipe"] });
  context.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  const ready = await new Promise<{ url: string }>((resolve, reject) => {
    let text = "";
    child.stdout.on("data", chunk => { text += String(chunk); if (text.includes("\n")) resolve(JSON.parse(text.split("\n")[0]!) as { url: string }); });
    child.once("exit", code => reject(new Error(`early exit ${String(code)}`)));
  });
  const unauth = await fetch(`${ready.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "claude", messages: [], tools: [] }) });
  assert.equal(unauth.status, 401);
  assert.equal(proxyHits, 0);
  const exited = new Promise<number | null>(resolve => { child.once("exit", resolve); });
  child.stdin.end();
  assert.equal(await exited, 0);
});
