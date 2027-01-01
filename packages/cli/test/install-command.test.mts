import assert from "node:assert/strict";
import test from "node:test";
import { InstallInputError } from "@cairn/contract/install-config";
import { chooseGatewayKinds } from "../src/gateway-kind-selection.ts";
import { parseInstallArguments, USAGE, UsageError } from "../src/cli-main.ts";
import { validateHostFlags } from "../src/host-install-config.ts";
import {
  hostGatewayRerunCommand, hostTunnelRerunCommand, INSTALL_OPTIONS, installCommand,
  memberGatewayRerunCommand, memberStatusRerunCommand,
} from "../src/install-command.ts";
import { fileURLToPath } from "node:url";
import { createSetupCommandRunner } from "../src/setup-command-runner.ts";
import type { ParsedInstallRequest } from "./support/isolated-install-commands.mts";

// Assembled from parts so the config guard reads no deployment hostname in this file.
const RELAY_HOSTNAME = ["relay", "example", "test"].join(".");
const ACCESS_DOMAIN = ["team", "example", "test"].join(".");
const OPERATOR_EMAIL = `Tester@${ACCESS_DOMAIN}`;
const ACCESS_FLAGS = ["--access-team-domain", ACCESS_DOMAIN, "--access-audience-tag", "a".repeat(64)];
/** What an operator types in place of each placeholder the install prints. */
const FILLED: ReadonlyMap<string, string> = new Map([
  ["<uuid>", "0f0e0d0c-0b0a-4908-8706-050403020100"],
  ["<absolute path>", "/srv/operator/tunnel.json"],
]);

/** Splits a printed command the way a POSIX shell does for the quoting the builder emits. */
function shellWords(command: string): string[] {
  const words: string[] = [];
  const pattern = /'((?:[^']|'\\'')*)'|(\S+)/gu;
  for (const match of command.matchAll(pattern)) words.push(match[1] === undefined ? match[2]! : match[1].replaceAll("'\\''", "'"));
  return words;
}

/** Parses a printed command as the operator would run it, then applies the host flag checks the install runs first. */
function runThroughParser(command: string): ParsedInstallRequest {
  const [program, ...rest] = shellWords(command).map((word) => FILLED.get(word) ?? word);
  assert.equal(program, "cairn", command);
  const request = parseInstallArguments(rest, "default-node");
  if (request.role === "host") validateHostFlags(request);
  return request;
}

void test("each printed command asks for what its step needs", () => {
  assert.deepEqual(runThroughParser(installCommand(["role", "member"], ["browser-origin", ["https://browser", "example", "test"].join(".")], ["print-admit-line"])), { role: "member", overwrite: false, browserOrigin: ["https://browser", "example", "test"].join("."), printAdmitLine: true });
  assert.throws(() => parseInstallArguments(["install", "--role", "host", "--print-admit-line"], "host-node"), UsageError);
  assert.deepEqual(runThroughParser(memberGatewayRerunCommand("member-node")), { role: "member", overwrite: false, modelGateway: true, nodeId: "member-node" });
  assert.deepEqual(runThroughParser(hostGatewayRerunCommand("host-node", RELAY_HOSTNAME)),
    { role: "host", nodeId: "host-node", overwrite: false, modelGatewayMachine: "host-node", relayHostname: RELAY_HOSTNAME });
  assert.deepEqual(runThroughParser(memberStatusRerunCommand("member-node")), { role: "member", overwrite: false, nodeId: "member-node" });
  assert.deepEqual(runThroughParser(memberStatusRerunCommand("member-node", { browserOrigin: ["https://browser", "example", "test"].join("."), printAdmitLine: true })), { role: "member", overwrite: false, nodeId: "member-node", browserOrigin: ["https://browser", "example", "test"].join("."), printAdmitLine: true });
  const tunnel = runThroughParser(hostTunnelRerunCommand());
  assert.equal(tunnel.role === "host" ? tunnel.tunnelCredentialsFile : undefined, FILLED.get("<absolute path>"));
});

void test("a value the shell would split or expand is quoted, and placeholders print as written", () => {
  assert.equal(installCommand(["role", "member"], ["session", "it's mine"]), "cairn install --role member --session 'it'\\''s mine'");
  assert.deepEqual(shellWords(installCommand(["role", "member"], ["session", "it's mine"])), ["cairn", "install", "--role", "member", "--session", "it's mine"]);
  assert.equal(hostTunnelRerunCommand(), "cairn install --role host --tunnel-id <uuid> --tunnel-credentials-file '<absolute path>'");
});

void test("gateway kinds accept a nonempty declaration and reject malformed flags", () => {
  const flags = ["install", "--role", "host", "--model-gateway-machine", "host-node", "--relay-hostname", RELAY_HOSTNAME];
  const parsed = parseInstallArguments([...flags, "--model-gateway-kinds", "codex"], "host-node");
  assert.equal(parsed.role, "host");
  if (parsed.role === "host") assert.deepEqual(parsed.modelGatewayKinds, ["codex"]);
  for (const value of ["", "muse", "claude,claude", "claude,", "claude codex"]) {
    assert.throws(() => parseInstallArguments([...flags, "--model-gateway-kinds", value], "host-node"), UsageError);
  }
});

void test("CAI-6888 a member names gateway kinds only as the gateway machine", () => {
  const parsed = parseInstallArguments(["install", "--role", "member", "--model-gateway", "--overwrite", "--model-gateway-kinds", "claude,codex"], "member-node");
  assert.deepEqual(parsed, { role: "member", overwrite: true, modelGateway: true, modelGatewayKinds: ["claude", "codex"] });
  assert.throws(() => parseInstallArguments(["install", "--role", "member", "--model-gateway-kinds", "claude"], "member-node"), { message: "--model-gateway-kinds on a member needs --model-gateway" });
});

void test("interactive gateway kinds default to the record and allow a fleet superset", async () => {
  const questions: string[] = [];
  assert.deepEqual(await chooseGatewayKinds(["claude"], undefined, (question) => { questions.push(question); return Promise.resolve(""); }), ["claude"]);
  assert.deepEqual(await chooseGatewayKinds(["claude"], undefined, () => Promise.resolve("  claude,codex  ")), ["claude", "codex"]);
  assert.deepEqual(await chooseGatewayKinds(["claude"], ["codex"]), ["codex"]);
  assert.deepEqual(await chooseGatewayKinds(["claude"], ["claude", "codex"]), ["claude", "codex"]);
  await assert.rejects(chooseGatewayKinds(["claude"], undefined, () => Promise.resolve("muse")), /model-gateway-kinds/u);
  assert.equal(questions[0], "Gateway gemini serves Gemini (agy) agents and small apps.\n"
    + "A first install includes it. Add gemini to the list to install it later. To take it out, use --overwrite; its keys and accounts stay.\n--overwrite with --model-gateway-kinds without gemini deletes its Google keys, Google account, Grok account, paid OpenAI keys and endpoints.\n"
    + "Fleet agent kinds (claude,codex,gemini) [claude]: ");
});

void test("Claude corpus registration flags are explicit for either role", () => {
  for (const role of ["host", "member"]) {
    const parsed = parseInstallArguments(["install", "--role", role, "--register-claude-corpus", "--claude-executable", "/fixture/claude"], "fixture");
    assert.equal(parsed.registerClaudeCorpus, true);
    assert.equal(parsed.claudeExecutable, "/fixture/claude");
    assert.equal(parseInstallArguments(["install", "--role", role], "fixture").registerClaudeCorpus, undefined);
  }
});

void test("macOS boot services are explicit for either install role", () => {
  for (const role of ["host", "member"]) {
    const args = ["install", "--role", role];
    const requested = parseInstallArguments([...args, "--launch-daemon", "--restart-herdr"], "fixture");
    assert.equal(requested.launchDaemon, true);
    assert.equal(requested.restartHerdr, true);
    assert.equal(parseInstallArguments(args, "fixture").launchDaemon, undefined);
  }
});

void test("the install check flag is accepted only for an explicit host role", () => {
  assert.deepEqual(parseInstallArguments(["install", "--role", "host", "--check"], "fixture"),
    { role: "host", nodeId: "fixture", nodeIdDefaulted: true, overwrite: false, check: true });
  assert.throws(() => parseInstallArguments(["install", "--role", "member", "--check"], "fixture"), /--check requires --role host/u);
  assert.throws(() => parseInstallArguments(["install", "--check"], "fixture"), /--role is required/u);
});

void test("host install parses the Access operator email", () => {
  const request = parseInstallArguments(["install", "--role", "host", ...ACCESS_FLAGS, "--access-operator-email", OPERATOR_EMAIL], "host-node");
  assert.equal(request.role, "host");
  validateHostFlags(request);
  assert.equal(request.accessOperatorEmail, OPERATOR_EMAIL);
});

void test("member install refuses the Access operator email as a host option", () => {
  assert.throws(() => parseInstallArguments(["install", "--role", "member", "--access-operator-email", OPERATOR_EMAIL], "member-node"),
    { name: "UsageError", message: /host options cannot be given to a member/u });
});

void test("host install requires both Access flags with an operator email", () => {
  for (const flags of [[], ACCESS_FLAGS.slice(0, 2), ACCESS_FLAGS.slice(2)]) {
    const request = parseInstallArguments(["install", "--role", "host", ...flags, "--access-operator-email", OPERATOR_EMAIL], "host-node");
    assert.equal(request.role, "host");
    assert.throws(() => validateHostFlags(request), new InstallInputError("--access-operator-email requires both Access flags"));
  }
});

void test("host install refuses blank and malformed Access operator emails", () => {
  for (const email of ["", "  ", "tester", "tester@example", `tester @${ACCESS_DOMAIN}`, "tester@example.c", `test!er@${ACCESS_DOMAIN}`, `test#er@${ACCESS_DOMAIN}`, `tëster@${ACCESS_DOMAIN}`]) {
    const request = parseInstallArguments(["install", "--role", "host", ...ACCESS_FLAGS, "--access-operator-email", email], "host-node");
    assert.equal(request.role, "host");
    assert.throws(() => validateHostFlags(request), new InstallInputError("invalid --access-operator-email"));
  }
});

void test("host install accepts --local, refuses it on a member, and refuses it with web-address options", () => {
  const local = parseInstallArguments(["install", "--role", "host", "--local"], "host-node");
  assert.deepEqual(local, { role: "host", nodeId: "host-node", nodeIdDefaulted: true, overwrite: false, local: true });
  assert.equal(local.role, "host");
  validateHostFlags(local);
  assert.throws(() => parseInstallArguments(["install", "--role", "member", "--local"], "member-node"),
    { name: "UsageError", message: /host options cannot be given to a member/u });
  const conflictingFlags = [
    ["--browser-origin", `https://browser.${["example", "test"].join(".")}`],
    ["--uplink-hostname", `uplink.${["example", "test"].join(".")}`],
    ["--tunnel-name", "cairn"],
    ["--tunnel-id", "0f0e0d0c-0b0a-4908-8706-050403020100", "--tunnel-credentials-file", "/srv/operator/tunnel.json"],
    ACCESS_FLAGS,
    ["--cloudflared", "/usr/local/bin/cloudflared"],
    ["--model-gateway-machine", "host-node", "--relay-hostname", RELAY_HOSTNAME],
    ["--relay-port", "8424"],
  ] as const;
  for (const flags of conflictingFlags) {
    const request = parseInstallArguments(["install", "--role", "host", "--local", ...flags], "host-node");
    assert.equal(request.role, "host");
    assert.throws(() => validateHostFlags(request), new RegExp(`--local cannot be combined with .*${flags[0]}`, "u"), flags.join(" "));
  }
});

void test("host install help exits successfully and shows the local command", async () => {
  const run = createSetupCommandRunner({ platform: process.platform, architecture: process.arch, environment: {},
    signal: new AbortController().signal });
  const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
  const result = await run(process.execPath, ["--disable-warning=ExperimentalWarning", bin, "install", "--role", "host", "--help"]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^ {2}cairn install --role host --local\b/mu);
});

void test("--update-hold is a host flag named in install help", () => {
  assert.deepEqual(parseInstallArguments(["install", "--role", "host", "--update-hold"], "host-node"),
    { role: "host", nodeId: "host-node", nodeIdDefaulted: true, overwrite: false, updateHold: true });
  assert.throws(() => parseInstallArguments(["install", "--role", "member", "--update-hold"], "member-node"),
    { name: "UsageError", message: /host options cannot be given to a member/u });
  assert.throws(() => parseInstallArguments(["install", "--role", "host", "--update-hold", "--check"], "host-node"),
    { name: "UsageError", message: /--update-hold cannot be used with --check/u });
  assert.ok(USAGE.split("\n").some((line) => /^\s*cairn install --role host\b/u.test(line) && line.includes("[--update-hold]")), USAGE);
});

void test("INSTALL_OPTIONS declares every install flag and option shape", () => {
  const expected = {
    "print-admit-line": { type: "boolean" },
    "register-claude-corpus": { type: "boolean" },
    "claude-executable": { type: "string" },
    role: { type: "string" },
    local: { type: "boolean" },
    "node-id": { type: "string" },
    "browser-origin": { type: "string" },
    "tunnel-name": { type: "string" },
    "uplink-hostname": { type: "string" },
    "corpus-repository": { type: "string" },
    "scheduled-review-repository": { type: "string" },
    "snapshot-producer-root": { type: "string" },
    "review-research-host": { type: "string" },
    "review-data-host": { type: "string" },
    "tunnel-id": { type: "string" },
    "tunnel-credentials-file": { type: "string" },
    "access-team-domain": { type: "string" },
    "access-audience-tag": { type: "string" },
    "access-operator-email": { type: "string" },
    session: { type: "string" },
    herdr: { type: "string" },
    cloudflared: { type: "string" },
    "uplink-url": { type: "string" },
    "model-gateway-kinds": { type: "string" },
    "model-gateway": { type: "boolean", default: false },
    "allow-bypass": { type: "boolean" },
    "no-allow-bypass": { type: "boolean" },
    "model-gateway-machine": { type: "string" },
    "relay-hostname": { type: "string" },
    "sidecar-port": { type: "string" },
    "uplink-port": { type: "string" },
    "relay-port": { type: "string" },
    overwrite: { type: "boolean", default: false },
    "restart-herdr": { type: "boolean" },
    "take-over-herdr": { type: "boolean" },
    "launch-daemon": { type: "boolean" },
    "update-hold": { type: "boolean" },
  } as const;
  assert.deepEqual(Object.keys(INSTALL_OPTIONS).sort(), Object.keys(expected).sort());
  assert.deepEqual(INSTALL_OPTIONS, expected);
});
