import { realpathSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { askSetupSelection, readConfirmedSelection, readSavedSetupSelection, readSetupSelection, removeSavedSetupSelection, resolveSetupJoin, saveSetupSelection, setupJoinPayload, setupSelectionPath, readInstalledGateways, readInstalledValues, type SetupSelection } from "../src/setup-selection.ts";
import { setupAnswersStep } from "../src/setup-answers.ts";
import { parseSetupAnswers, type SetupAnswers } from "../src/setup-answer-schema.ts";
import { encodeSetupJoin } from "../src/setup-join.ts";
import type { SetupHandoffs } from "../src/setup-handoffs.ts";
import { runSetupSteps } from "../src/setup-runner.ts";
import { resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { refusePublication } from "./support/publication-refusal.mts";
import { createWindowsConfigWriteOperations } from "@cairn/host-service";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";
// The product reports a path's long spelling; a Windows runner's temp folder is an 8.3 short spelling.
const scratchBase = process.platform === "win32" ? realpathSync.native(tmpdir()) : tmpdir();

const modeQuestion = "Where will you use Cairn? (1. Only on this computer, 2. With a web address)";

void test("setup selection loads without any workspace packages", async context => {
  const root = await darwinPrivateTempDirectory(join(scratchBase, "setup-selection-source-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await cp(new URL("../src/", import.meta.url), root, { recursive: true });
  const isolated = await import(pathToFileURL(join(root, "setup-selection.ts")).href) as typeof import("../src/setup-selection.ts");
  assert.equal(isolated.readSetupSelection({ role: "host", nodeId: "host", agents: ["codex"], hostMode: "local" }).hostMode, "local");
});

void test("Enter uses saved mode, installed mode, or local in that order", async () => {
  const local = readSetupSelection({ role: "host", nodeId: "host", agents: ["codex"], hostMode: "local" });
  const web = { ...local, hostMode: "web-address" } as const;
  for (const [previous, installed, expected] of [
    [undefined, undefined, "local"], [undefined, "web-address", "web-address"],
    [local, "web-address", "local"], [web, "local", "web-address"],
  ] as const) {
    const questions: string[] = [];
    const selection = await askSetupSelection((question, fallback) => {
      questions.push(question);
      if (question === modeQuestion) assert.equal(fallback, expected === "local" ? "1" : "2");
      return Promise.resolve("");
    }, "host", new AbortController().signal, undefined, previous, undefined, undefined, undefined, undefined, undefined, installed);
    assert.equal(selection.hostMode, expected);
    assert.equal(questions[0], modeQuestion);
    assert.equal(questions.includes("Host or member?"), expected === "web-address");
    assert.equal(questions.some(question => question.startsWith("Which model gateways")), expected === "web-address");
  }
});

void test("bootstrap carries the local host mode from saved answers and installed config", async context => {
  const root = await darwinPrivateTempDirectory(join(scratchBase, "setup-selection-local-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, ...windowsChildVariables(process.env) };
  const answers: SetupAnswers = { version: 1, role: "host", hostMode: "local", nodeId: "host", agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", reviewResearchHost: "host", modelGatewayMachine: null } };
  await setupAnswersStep(answers, undefined).action({ answers, environment, platform: process.platform, repositoryRoot: root },
    {} as SetupHandoffs, new AbortController().signal);
  assert.deepEqual(await readSavedSetupSelection(environment, assert.fail), {
    role: "host", hostMode: "local", nodeId: "host", agents: ["codex"], gatewayKinds: [], modelGatewayMachine: null,
  });
  const configPath = join(dirname(setupSelectionPath(environment)), "config.json");
  await writeFile(configPath, JSON.stringify({ sidecar: { hostMode: "local" } }), { mode: 0o600 });
  assert.deepEqual(await readInstalledValues(environment), { hostMode: "local" });
  assert.deepEqual(readSetupSelection({ role: "host", hostMode: "local", nodeId: "host", agents: ["codex"] }), {
    role: "host", hostMode: "local", nodeId: "host", agents: ["codex"], gatewayKinds: [], modelGatewayMachine: null,
  });
});

void test("saved selections offer Enter reuse, n replacement, or one notice before new questions", async context => {
  const root = await darwinPrivateTempDirectory(join(scratchBase, "setup-selection-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, ...windowsChildVariables(process.env) }, selection = { role: "host" as const, nodeId: "host", agents: ["codex" as const], gatewayKinds: [], modelGatewayMachine: null };
  assert.equal(await readSavedSetupSelection(environment, assert.fail), undefined);
  const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as {
    testInputs: { uplinkUrl: string }; zone: { name: string }; dns: { name: string }; policy: { include: { email: { email: string } }[] } };
  const destination = { hostNodeId: "host", uplinkUrl: recorded.testInputs.uplinkUrl, reviewResearchHost: "host", modelGatewayMachine: null };
  const hostAnswers = parseSetupAnswers({ version: 1, role: "host", nodeId: "host", agents: ["codex"], gatewayKinds: [], destination,
    cloudflare: { domain: recorded.zone.name, browserHostname: recorded.dns.name, uplinkHostname: `uplink.${recorded.zone.name}`, allowedEmail: recorded.policy.include[0]!.email.email } });
  const saveAnswers = (answers: SetupAnswers, expected?: SetupAnswers): Promise<void> =>
    setupAnswersStep(answers, expected).action({ answers, environment, platform: process.platform, repositoryRoot: root }, {} as SetupHandoffs, new AbortController().signal);
  // "complete": setup saved its complete answers, removed the selection, then stopped at a later step; Enter keeps the saved node ID.
  for (const [saved, replies, nodeId] of [["selection", [""], "host"], ["selection", ["n", "2", "host", "changed", "n", "y", "n", "none"], "changed"],
    ["malformed", ["2", "host", "changed", "n", "y", "n", "none"], "changed"], ["complete", ["n", "2", "host", "", "n", "y", "n", "none"], "host"]] as const) {
    if (saved === "complete") await removeSavedSetupSelection(environment).then(() => saveAnswers(hostAnswers));
    else await saveSetupSelection(selection, environment, process.platform);
    if (saved === "malformed") await writeFile(setupSelectionPath(environment), "{");
    const lines: string[] = [], pending = [...replies];
    const previous = await readSavedSetupSelection(environment, line => lines.push(line));
    if (saved === "complete") assert.equal(previous?.hostMode, "web-address");
    const result = await askSetupSelection((question, fallback) => { if (question === "Use these answers?") assert.equal(fallback, "Y/n"); assert.ok(pending.length); return Promise.resolve(pending.shift()!); }, "default", new AbortController().signal, undefined, previous, undefined, line => lines.push(line));
    assert.deepEqual([result, pending.length], [{ ...selection, nodeId, ...(saved === "selection" && replies.length === 1 ? {} : { hostMode: "web-address" }) }, 0]);
    assert.deepEqual(lines, saved === "malformed" ? [`Cannot read saved answers: ${setupSelectionPath(environment)}`] : ["Machine: host (host)", "Agents here: codex", "Gateway machine: none", "Gateway agents: none"]);
  }
  const member = parseSetupAnswers({ version: 1, role: "member", nodeId: "m1", agents: ["claude"], gatewayKinds: [], destination });
  await saveAnswers(member, hostAnswers);
  // Answers saved by older builds still carry publicationMarker; the rebuilt join must match the host's.
  const answersPath = join(dirname(setupSelectionPath(environment)), "setup-answers.json");
  await writeFile(answersPath, JSON.stringify({ ...member, destination: { ...member.destination, publicationMarker: "old" } }));
  const saved = await readSavedSetupSelection(environment, assert.fail);
  assert.deepEqual([saved?.nodeId, saved?.join], ["m1", encodeSetupJoin(destination)]);
});

void test("saving setup answers stops the step on a refused or unconfirmed write", async context => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const root = await darwinPrivateTempDirectory(join(scratchBase, "setup-answers-publication-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const environment = { HOME: root, ...windowsChildVariables(process.env) };
    const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as { testInputs: { uplinkUrl: string } };
    const destination = { hostNodeId: "host", uplinkUrl: recorded.testInputs.uplinkUrl, reviewResearchHost: "host", modelGatewayMachine: null };
    const prior = parseSetupAnswers({ version: 1, role: "member", nodeId: "m1", agents: ["claude"], gatewayKinds: [], destination });
    const next = parseSetupAnswers({ ...prior, agents: ["codex"] });
    const path = resolveSetupAnswersPath(environment);
    await setupAnswersStep(prior, undefined).action({ answers: prior, environment, platform: process.platform, repositoryRoot: root }, {} as SetupHandoffs, new AbortController().signal);
    const result = await runSetupSteps([setupAnswersStep(next, prior)], { answers: next, environment, platform: process.platform, repositoryRoot: root,
      writeOperations: refusePublication(path, outcome, process.platform === "win32" ? createWindowsConfigWriteOperations() : undefined) }, { print: () => undefined });
    assert.deepEqual([result.exitCode, result.stepId, result.reason?.split(" Log: ")[0]], [1, "setup-answers", outcome + ": move at " + path]);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), outcome === "confirmed-refused" ? prior : next);
  }
});

void test("selection asks fleet gateway choices and the machine once when needed", async context => {
  const root = await darwinPrivateTempDirectory(join(scratchBase, "setup-gateway-selection-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, ...windowsChildVariables(process.env) };
  const cases: [SetupSelection["agents"], ("claude" | "codex")[]][] = [[["claude"], []], [["codex"], []], [["gemini"], []], [["claude", "codex"], []], [["claude", "gemini"], []],
    [["claude"], ["codex"]], [["claude", "codex"], ["codex"]], [["claude", "codex"], ["claude"]], [["claude", "codex"], ["claude", "codex"]]];
  for (const [agents, gatewayKinds] of cases) {
    const questions: string[] = [];
    const replies = ["2", "host", "m1", agents.includes("claude") ? "y" : "n", agents.includes("codex") ? "y" : "n", agents.includes("gemini") ? "y" : "n",
      gatewayKinds.join(", ") || "none", ...(gatewayKinds.length ? ["gateway"] : [])];
    const selection = await askSetupSelection(question => {
      questions.push(question); const reply = replies.shift(); assert.notEqual(reply, undefined, question); return Promise.resolve(reply!);
    }, "default", new AbortController().signal);
    assert.deepEqual(questions, [modeQuestion, "Host or member?", "Node ID (permanent)?", "Use Claude Code here?", "Use Codex here?", "Use Gemini here?",
      "Which model gateways (claude, codex, gemini or none)?", ...(gatewayKinds.length ? ["Gateway machine's node ID?"] : [])]);
    assert.deepEqual(selection, { role: "host", hostMode: "web-address", nodeId: "m1", agents, gatewayKinds, modelGatewayMachine: gatewayKinds.length ? "gateway" : null });
    await saveSetupSelection(selection, environment, process.platform);
    const saved = await readSavedSetupSelection(environment, assert.fail);
    assert.deepEqual(saved, selection);
    assert.deepEqual(await askSetupSelection(question => { assert.equal(question, "Use these answers?"); return Promise.resolve(""); },
      "default", new AbortController().signal, undefined, saved, undefined, () => {}), selection);
  }
});

void test("an agent that was not found defaults to no and can still be chosen", async () => {
  const ask = async (agents: SetupSelection["agents"], reply: string, previous?: SetupSelection, words: "not found" | "couldn't check" = "not found") => {
    const absent = Object.fromEntries(agents.map(agent => [agent, words]));
    const asked: string[] = [];
    const selection = await askSetupSelection((question, fallback) => {
      if (!question.startsWith("Use ")) return Promise.resolve("");
      asked.push(`${question} ${fallback}`);
      return Promise.resolve(reply);
    }, "host", new AbortController().signal, undefined, previous, undefined, undefined, undefined, undefined, previous === undefined ? () => Promise.resolve(absent) : () => assert.fail("saved answers need no lookup"));
    return [selection.agents, asked];
  };
  const [claude, codex, gemini] = ["Use Claude Code here?", "Use Codex here?", "Use Gemini here?"];
  assert.deepEqual(await ask(["codex", "gemini"], ""), [["claude"], [`${claude} Y/n`, `${codex} (not found) y/N`, `${gemini} (not found) y/N`]]);
  assert.deepEqual(await ask(["claude", "gemini"], ""), [["codex"], [`${claude} (not found) y/N`, `${codex} Y/n`, `${gemini} (not found) y/N`]]);
  assert.deepEqual(await ask(["claude", "codex"], ""), [["gemini"], [`${claude} (not found) y/N`, `${codex} (not found) y/N`, `${gemini} Y/n`]]);
  assert.deepEqual(await ask(["gemini"], "", undefined, "couldn't check"), [["claude", "codex"], [`${claude} Y/n`, `${codex} Y/n`, `${gemini} (couldn't check) y/N`]]);
  assert.deepEqual(await ask([], ""), [["claude", "codex", "gemini"], [`${claude} Y/n`, `${codex} Y/n`, `${gemini} Y/n`]]);
  assert.deepEqual(await ask(["claude", "codex", "gemini"], "y"), [["claude", "codex", "gemini"], [`${claude} (not found) y/N`, `${codex} (not found) y/N`, `${gemini} (not found) y/N`]]);
  const saved: SetupSelection = { role: "host", nodeId: "host", agents: ["codex"], gatewayKinds: [], modelGatewayMachine: null };
  assert.deepEqual(await ask([], "", saved), [["codex"], [`${claude} y/N`, `${codex} Y/n`, `${gemini} y/N`]]);
});

void test("with no agent found and all declined, setup names each with its link", async () => {
  const decline = (absent: Readonly<Partial<Record<SetupSelection["agents"][number], "not found" | "couldn't check">>>) => askSetupSelection(question => Promise.resolve(question.startsWith("Use ") ? "n" : ""), "host",
    new AbortController().signal, undefined, undefined, undefined, undefined, undefined, undefined, () => Promise.resolve(absent));
  await assert.rejects(decline({ claude: "not found", codex: "not found", gemini: "not found" }), { message: /^Install one of these, then rerun:\n {2}- Claude Code: missing\. https:\/\/\S+\/setup\n {2}- Codex: missing\. https:\/\/\S+\/codex\/cli\/\n {2}- Gemini: missing\. https:\/\/\S+\/docs\/cli$/u });
  await assert.rejects(decline({ claude: "not found", codex: "not found", gemini: "couldn't check" }), { message: /^Install one of these, then rerun:\n {2}- Claude Code: missing\. https:\/\/\S+\/setup\n {2}- Codex: missing\. https:\/\/\S+\/codex\/cli\/$/u });
  await assert.rejects(decline({ claude: "not found", codex: "not found" }), { message: "Choose at least one agent." });
});

void test("CAI-6888 one question offers the saved gateways, and Enter keeps them", async () => {
  for (const gatewayKinds of [["claude", "codex", "gemini"], ["claude", "codex"], ["gemini"]] as const) {
    const previous = { role: "host" as const, hostMode: "web-address" as const, nodeId: "m1", agents: ["claude" as const], gatewayKinds: [...gatewayKinds], modelGatewayMachine: "gateway" };
    const offered: string[] = [];
    const selection = await askSetupSelection((question, fallback) => { if (question.includes("gateways")) offered.push(`${question} ${fallback}`); return Promise.resolve(""); }, "default", new AbortController().signal, undefined, previous);
    assert.deepEqual(selection.gatewayKinds, gatewayKinds);
    assert.equal(selection.modelGatewayMachine, "gateway");
    assert.deepEqual(offered, [`Which model gateways (claude, codex, gemini or none)? ${gatewayKinds.join(", ")}`]);
  }
});

void test("CAI-6888 the gateway question takes names in any case and order, and asks again on anything else", async () => {
  const ask = async (replies: string[], installed?: Parameters<typeof askSetupSelection>[8]) => {
    const asked: string[] = [];
    const selection = await askSetupSelection((question, fallback) => {
      if (question === modeQuestion) return Promise.resolve("2");
      if (!question.includes("claude, codex")) return Promise.resolve("");
      asked.push(`${question} ${fallback}`);
      return Promise.resolve(replies.shift()!);
    }, "host", new AbortController().signal, undefined, undefined, undefined, undefined, undefined, installed);
    return { kinds: selection.gatewayKinds, machine: selection.modelGatewayMachine, asked };
  };
  const first = "Which model gateways (claude, codex, gemini or none)? none";
  assert.deepEqual(await ask([""]), { kinds: [], machine: null, asked: [first] });
  assert.deepEqual(await ask(["Gemini  claude,CODEX"]), { kinds: ["claude", "codex", "gemini"], machine: "host", asked: [first] });
  assert.deepEqual(await ask(["muse", "claude none", "None"]), { kinds: [], machine: null, asked: [first, first, first] });
  const installed = { kinds: ["claude", "gemini"] as ("claude" | "gemini")[], machine: "gateway", relayHostname: undefined };
  assert.deepEqual(await ask([""], installed), { kinds: ["claude", "gemini"], machine: "gateway", asked: ["Which model gateways (claude, codex, gemini or none)? claude, gemini"] });
  assert.deepEqual(await ask(["none", "codex"], installed), { kinds: ["codex"], machine: "gateway",
    asked: ["Which model gateways (claude, codex, gemini or none)? claude, gemini", "An installed gateway can't be removed. Which ones (claude, codex or gemini)? claude, gemini"] });
});

void test("old saved selections and complete answers map gateway defaults without more questions", async context => {
  const root = await darwinPrivateTempDirectory(join(scratchBase, "setup-old-gateway-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, ...windowsChildVariables(process.env) };
  const old = { role: "host" as const, nodeId: "host", agents: ["claude"] as const, modelGatewayMachine: "gateway" };
  await saveSetupSelection({ ...old, agents: [...old.agents] }, environment, process.platform);
  for (const machine of [null, "gateway"]) {
    await writeFile(setupSelectionPath(environment), JSON.stringify({ ...old, modelGatewayMachine: machine }));
    const saved = await readSavedSetupSelection(environment, assert.fail);
    assert.deepEqual(saved?.gatewayKinds, machine === null ? [] : ["claude", "codex"]);
    assert.deepEqual(await askSetupSelection(question => { assert.equal(question, "Use these answers?"); return Promise.resolve(""); },
      "default", new AbortController().signal, undefined, saved, undefined, () => {}), saved);
  }
  await removeSavedSetupSelection(environment);
  await writeFile(join(dirname(setupSelectionPath(environment)), "config.json"), JSON.stringify({ modelRelay: { gatewayNodeId: "gateway" } }));
  assert.deepEqual((await readInstalledGateways(environment))?.kinds, ["claude", "codex"]);
  await writeFile(join(dirname(setupSelectionPath(environment)), "setup-answers.json"), JSON.stringify({ ...old, gatewayKinds: ["codex"], destination: { modelGatewayMachine: "gateway" } }), { mode: 0o600 });
  assert.deepEqual((await readSavedSetupSelection(environment, assert.fail))?.gatewayKinds, ["codex"]);
});

void test("member selection accepts member and legacy fleet answers and defaults to member on rerun", async () => {
  const data = Buffer.from(JSON.stringify({ version: 1, destination: { modelGatewayMachine: null } })).toString("base64url");
  const join = `${data}.${createHash("sha256").update(data).digest("hex")}`;
  const previous = { role: "member" as const, nodeId: "member", agents: ["codex" as const], modelGatewayMachine: null, join };
  for (const answer of ["member", "fleet", ""]) {
    const replies = ["", answer, "", "", "", "", ""];
    const selection = await askSetupSelection((question, fallback) => {
      if (question === "Host or member?") assert.equal(fallback, "member");
      const reply = replies.shift(); assert.notEqual(reply, undefined, `Unexpected prompt: ${question}`);
      return Promise.resolve(reply!);
    }, "default", new AbortController().signal, undefined, previous);
    assert.deepEqual(selection, previous);
  }
});

void test("joined selection skips host questions and uses the gateway from the host", async () => {
  const replies = ["member", "no", "yes", "no"];
  const selection = await askSetupSelection(question => { assert.ok(question !== modeQuestion && !question.includes("gateway") && !question.startsWith("Host")); return Promise.resolve(replies.shift()!); }, "default", new AbortController().signal, { modelGatewayMachine: "gateway" });
  assert.deepEqual(selection, { role: "member", nodeId: "member", agents: ["codex"], modelGatewayMachine: "gateway" });
});

void test("a member typing the host's address gets the host's join line", async () => {
  const UPLINK = ["uplink", "example", "test"].join(".");
  const destination = { hostNodeId: "host", uplinkUrl: `wss://${UPLINK}/connector`, reviewResearchHost: "host", modelGatewayMachine: "gateway" };
  const replies = ["2", "member", "member", "", "", "no", UPLINK];
  const selection = await askSetupSelection(() => Promise.resolve(replies.shift()!), "default", new AbortController().signal, undefined, undefined, undefined, undefined,
    value => Promise.resolve(value === UPLINK ? destination : undefined));
  assert.deepEqual(selection, { role: "member", nodeId: "member", agents: ["claude", "codex"], modelGatewayMachine: "gateway", join: setupJoinPayload(destination) });
  await assert.rejects(resolveSetupJoin(`${UPLINK}:8443`, () => Promise.resolve(undefined), new AbortController().signal), { message: "Use the host's uplink hostname or its join line." });
});

void test("missing, empty and malformed selections refuse before checks", () => {
  for (const value of [undefined, {}, { role: "host", nodeId: "m1", agents: [], modelGatewayMachine: null }, { role: "host", nodeId: "m1", agents: ["other"], modelGatewayMachine: null }]) assert.throws(() => readSetupSelection(value));
  for (const gatewayKinds of [null, "codex", ["other"], ["codex", "codex"], []]) {
    assert.throws(() => readSetupSelection({ role: "host", nodeId: "m1", agents: ["codex"], modelGatewayMachine: "gateway", gatewayKinds }));
  }
});

void test("an update on Windows refuses an empty answers file before any question", async context => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "setup-empty-answers-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config") };
  const path = join(dirname(setupSelectionPath(environment)), "setup-answers.json");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "", { mode: 0o600 });
  await assert.rejects(readConfirmedSelection(environment, "win32", assert.fail), { message: `Cannot replace saved answers: ${path}` });
});
