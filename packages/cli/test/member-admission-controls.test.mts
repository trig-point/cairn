import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hostname, tmpdir } from "node:os";
import test from "node:test";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { SIDECAR_AUTH_SUBPROTOCOL } from "@cairn/contract";
import { JOIN_LABEL_SUBPROTOCOL, JOIN_PROGRESS_SUBPROTOCOL, connectorJoinSchema, decodeSocketText, defaultMachineName } from "@cairn/contract/fleet";
import { joinComparisonValue } from "@cairn/contract/fleet-revocation";
import { requestMemberJoin } from "../src/member-join.ts";
import { admissionClock } from "../src/admission-probe.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { buildMemberInstallConfig, HOST_INSTALL_SERVICE_PREFIX } from "@cairn/contract/install-config";
import { parseAdmitArguments } from "../src/admit-arguments.ts";
import { runMemberInstall, memberAdmitLine } from "./support/isolated-install-commands.mts";
import { bashEnvironment, bashExecutable } from "../../../test-support/bash.mts";
import { memberFixture, memberRequest, treeBytes } from "./member-install-fixture.mts";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";

const flagShapedSecret = "--private-machine-credential";

void test("member join negotiates progress while accepting a legacy host response", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const labels = ["Original label", "Renamed machine"];
  for (const protocol of [SIDECAR_AUTH_SUBPROTOCOL, JOIN_PROGRESS_SUBPROTOCOL, JOIN_LABEL_SUBPROTOCOL]) {
    const schema = protocol === JOIN_LABEL_SUBPROTOCOL ? connectorJoinSchema : connectorJoinSchema.omit({ machineLabel: true });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0, handleProtocols: offered => offered.has(SIDECAR_AUTH_SUBPROTOCOL) ? protocol : false });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const phases: string[] = [], frames: unknown[] = [];
    server.on("connection", socket => socket.on("message", bytes => {
      frames.push(schema.safeParse(JSON.parse(decodeSocketText(bytes))));
      socket.send(JSON.stringify({ type: "connector.join.pending", requestId: "a".repeat(32),
        comparisonValue: joinComparisonValue(flagShapedSecret), ...(protocol === SIDECAR_AUTH_SUBPROTOCOL ? {} : { phase: "reloading" }) }));
    }));
    try {
      for (const machineLabel of labels) {
        assert.equal((await requestMemberJoin({ url: `ws://127.0.0.1:${address.port}/connector`, nodeId: "member", secret: flagShapedSecret, machineLabel,
          os: "darwin", clock: admissionClock, deadline: admissionClock.now() + BACKUP_TEST_HANG_CEILING_MILLISECONDS, signal: new AbortController().signal,
          onPhase: phase => phases.push(phase) })).kind, "pending");
      }
      assert.deepEqual(frames, labels.map(machineLabel => ({ success: true, data: { type: "connector.join", protocolVersion: 29, nodeId: "member", os: "darwin",
        machineName: defaultMachineName(hostname(), "member"), ...(protocol === JOIN_LABEL_SUBPROTOCOL ? { machineLabel } : {}) } })));
      assert.deepEqual(phases, protocol === SIDECAR_AUTH_SUBPROTOCOL ? [] : ["reloading", "reloading"]);
    } finally {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});

void test("member's printed admit command preserves the flag-shaped secret through a POSIX shell", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "cairn-member-admit-argv-"));
  const executable = join(scratch, "cairn");
  const capture = join(scratch, "argv.bin");
  try {
    await writeFile(executable, "#!/bin/sh\nprintf '%s\\0' \"$@\" > \"$CAIRN_TEST_ARGV\"\n", { mode: 0o700 });
    await chmod(executable, 0o700);
    const command = memberAdmitLine("research-node", "member-node", flagShapedSecret);
    // Git Bash stands in for the POSIX shell on Windows.
    const shell = spawnSync(process.platform === "win32" ? bashExecutable : "/bin/sh", ["-c", command], {
      cwd: scratch,
      env: bashEnvironment({ PATH: scratch, CAIRN_TEST_ARGV: capture, ...(process.platform === "win32" ? windowsChildVariables(process.env) : {}) }),
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(shell.status, 0, "isolated shell invocation exits successfully");
    assert.equal(shell.stdout.length === 0 && shell.stderr.length === 0, true, "the scratch command writes no credential-bearing output");
    const argvBytes = await readFile(capture);
    const argv = argvBytes.toString("utf8").split("\0").filter((argument) => argument.length > 0);
    const expected = ["admit", "--review-research-host", "research-node", "--", "member-node", flagShapedSecret];
    assert.equal(argv.length === expected.length && expected.every((argument, index) => argv[index] === argument), true, "shell receives the exact expected argument vector");
    assert.equal(argv[0], "admit", "the scratch executable receives the dispatched subcommand");
    let parsedMatches = false;
    try {
      const request = parseAdmitArguments(argv.slice(1));
      parsedMatches = request.reviewResearchHost === "research-node" && request.nodeId === "member-node" && request.secret === flagShapedSecret;
    } catch {
      parsedMatches = false;
    }
    assert.equal(parsedMatches, true, "the dispatched argument vector parses to the same credential");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

void test("member refuses a valid but changed uplink origin or port before authenticated dial or writes", async () => {
  const fixture = await memberFixture();
  try {
    await runMemberInstall(memberRequest, fixture.context);
    const before = await treeBytes(fixture.root);
    let dials = 0;
    const context = { ...fixture.context, member: { ...fixture.context.member, preflight: () => { dials++; return Promise.resolve(true); } } };
    for (const uplinkUrl of ["wss://uplink.example.invalid:8422/connector", "ws://127.0.0.1:8423/connector"]) {
      const outcome = await runMemberInstall({ ...memberRequest, uplinkUrl, overwrite: true }, context);
      assert.equal(outcome.status, "refused");
      assert.equal(JSON.stringify(await treeBytes(fixture.root)) === JSON.stringify(before), true, "changed destination writes no member state");
    }
    assert.equal(dials, 0, "changed destination is refused before credential authentication");
  } finally {
    await fixture.close();
  }
});

void test("member refuses plaintext uplink hosts outside literal loopback before preflight or writes", async () => {
  const fixture = await memberFixture();
  try {
    const before = await treeBytes(fixture.root);
    let dials = 0;
    const context = { ...fixture.context, member: { ...fixture.context.member, preflight: () => { dials++; return Promise.resolve(true); } } };
    const outcome = await runMemberInstall({ ...memberRequest, uplinkUrl: "ws://uplink.example.invalid:8422/connector" }, context);
    assert.equal(outcome.status, "refused");
    assert.equal(JSON.stringify(await treeBytes(fixture.root)) === JSON.stringify(before), true, "plaintext remote endpoint writes no member state");
    assert.equal(dials, 0, "plaintext remote endpoint is refused before preflight");
  } finally {
    await fixture.close();
  }
});

void test("member refuses an external daemon socket before creating or replacing jobs", async () => {
  const fixture = await memberFixture();
  try {
    await runMemberInstall(memberRequest, fixture.context);
    const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { daemon: { stateFeedUrl: string } };
    const foreignEnvironment = {
      ...fixture.context.environment,
      HOME: join(fixture.root, "foreign-home"),
      XDG_CONFIG_HOME: join(fixture.root, "foreign-config"),
      XDG_STATE_HOME: join(fixture.root, "foreign-state"),
    };
    config.daemon.stateFeedUrl = buildMemberInstallConfig({
      nodeId: "member-node",
      uplinkUrl: memberRequest.uplinkUrl!,
      environment: foreignEnvironment,
      repositoryRoot: fixture.context.repositoryRoot,
      nodeProgram: process.execPath,
      connectorLabel: `${HOST_INSTALL_SERVICE_PREFIX}connector`,
    }).daemon.stateFeedUrl;
    await writeFile(fixture.paths.configPath, JSON.stringify(config), { mode: 0o600 });
    const before = await treeBytes(fixture.root);
    const calls = fixture.launchctl.calls.length;
    const outcome = await runMemberInstall({ ...memberRequest, overwrite: true }, fixture.context);
    assert.equal(outcome.status, "refused");
    assert.equal(JSON.stringify(await treeBytes(fixture.root)) === JSON.stringify(before), true, "external socket refusal leaves all member files unchanged");
    assert.equal(fixture.launchctl.calls.length, calls, "external socket refusal precedes service inspection and replacement");
  } finally {
    await fixture.close();
  }
});

void test("member mints its local credential once and keeps it across reruns", async () => {
  const fixture = await memberFixture();
  try {
    const bytes = Buffer.alloc(32, 90);
    let mintCalls = 0;
    const context = { ...fixture.context, member: { ...fixture.context.member, random: () => { mintCalls++; return bytes; } } };
    await runMemberInstall({ ...memberRequest, printAdmitLine: true }, context);
    const firstCredential = JSON.parse(await readFile(fixture.paths.credentialPath, "utf8")) as { nodeId: string; secret: string };
    const expectedSecret = bytes.toString("base64url");
    assert.equal(firstCredential.secret === expectedSecret && mintCalls === 1, true, "member credential must come from the local mint source");
    const transferLine = fixture.output.find((line) => line.startsWith("cairn admit "));
    assert.equal(transferLine === memberAdmitLine("research-node", "member-node", expectedSecret), true, "only the intended host transfer line carries the credential");
    assert.equal(fixture.output.filter((line) => line.includes(expectedSecret)).length, 1, "credential appears once in member output");
    assert.equal(fixture.warnings.some((line) => line.includes(expectedSecret)), false, "credential is absent from warnings");
    assert.equal(fixture.warnings.some((line) => line.includes("runtime-test-private-half")), false, "private key bytes are absent from warnings");
    assert.equal((await readFile(fixture.paths.credentialPath, "utf8")).includes(expectedSecret), true, "minted credential is durably stored");
    fixture.output.length = 0;
    await runMemberInstall({ role: "member", overwrite: false }, context);
    const rerunCredential = JSON.parse(await readFile(fixture.paths.credentialPath, "utf8")) as { nodeId: string; secret: string };
    assert.equal(rerunCredential.secret === expectedSecret && mintCalls === 1, true, "rerun preserves the original credential without minting again");
  } finally {
    await fixture.close();
  }
});
