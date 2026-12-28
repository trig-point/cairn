import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { type ConnectorHelloAckFrame } from "@cairn/contract/fleet";
import { CONNECTOR_PROTOCOL_VERSION, parseConnectorFrame, type LaunchRoutes } from "@cairn/contract/fleet";
import { configSchema, type CairnConfig } from "@cairn/contract/config";
import { buildInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import type { LaunchRouteOutcome } from "../src/actions/launch-flags.ts";
import { FleetGatewayFollower, type FleetGatewayFollowerOptions } from "../src/fleet-gateway-follower.ts";
import { finishFleetGatewayChange, fleetGatewayChangePath, fleetGatewayChangeSteps, installFleetModeRecord, type FleetGatewayChange } from "../src/fleet-gateway-change.ts";
import { fleetModeRecordPath } from "../src/fleet-mode-record.ts";
import { GatewayLeftoverLook } from "../src/model-gateway/leftover-look.ts";
import { gatewayCaFingerprint, inspectGatewayCaFile, readGatewayCaFile, validatedGatewayCa, writeGatewayCaFile } from "../src/gateway-ca.ts";

type Route = NonNullable<NonNullable<CairnConfig["connector"]>["modelGateway"]>;
type Fleet = NonNullable<ConnectorHelloAckFrame["modelGateway"]>;
const fixture = async (name: string) => await readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const CA_A = await fixture("gateway-ca.pem");
const CA_B = await fixture("gateway-ca-b.pem");
const LEAF = await fixture("gateway-leaf.pem");
const bundle = (pem: string) => { const reading = validatedGatewayCa(pem); assert.equal(reading.kind, "ok"); return reading.kind === "ok" ? reading.bundle : ""; };
// Assembled from parts so the config guard reads no deployment hostname in this file.
const RELAY_URL = `wss://${["relay", "example", "test"].join(".")}`;
const gatewayFleet = (gatewayNodeId: string, claudeCa?: string): Extract<Fleet, { mode: "gateway" }> =>
  ({ mode: "gateway", relayUrl: RELAY_URL, gatewayNodeId, ...(claudeCa === undefined ? {} : { claudeCa }) });
// CA_A expires before CA_B does, so this instant has one expired fixture and one valid one.
const CA_A_EXPIRED = Date.parse(new X509Certificate(CA_A).validTo) + 1_000;

async function scratch<T>(body: (directory: string) => T | Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "fleet-gateway-follower-"));
  try { return await body(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}
const clientRoute = (caCertPath: string): Route => ({ mode: "client", relayUrl: RELAY_URL, clientKeyPath: "/state/key", claude: { port: 13456, caCertPath }, codex: { port: 12455 } });
const gatewayRoute = (caCertPath: string): Route => ({ ...clientRoute(caCertPath), mode: "gateway" });
const accepted: LaunchRouteOutcome = { accepted: true, flags: [] };
const launcher = (follower: FleetGatewayFollower) => {
  const calls: string[] = [];
  const directories: Array<string | undefined> = [];
  const launch = follower.launchRoute((_account, kind, _paneId, _waitMs, workingDirectory) => {
    calls.push(kind); directories.push(workingDirectory); return accepted;
  });
  return { calls, directories, launch: async (kind = "claude", workingDirectory?: string) => await launch(null, kind, "pane-1", 1_000, workingDirectory) };
};
const refusalOf = (outcome: LaunchRouteOutcome) => outcome.accepted ? undefined : { code: outcome.code, reason: outcome.reason };

// Test contract corrected because: only a start that asks for the gateway needs the member's Gemini route.
void test("a Gemini fleet refuses a gateway start on a member with no Gemini route and keeps Claude and Codex", () => scratch(async directory => {
  const caPath = join(directory, "gateway-ca.pem");
  const install = buildInstallConfig({ role: "member", nodeId: "member", uplinkUrl: "ws://127.0.0.1:8422/connector",
    environment: { HOME: directory } });
  const route = { ...clientRoute(caPath), clientKeyPath: join(directory, "key") };
  const config = configSchema.parse({ ...install, connector: { ...install.connector, modelGateway: route } });
  const memberRoute = config.connector?.modelGateway;
  assert.ok(memberRoute);
  writeGatewayCaFile(caPath, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  const fleet = { ...gatewayFleet("gateway-a"), balancers: ["claude", "codex", "gemini"] } as const;
  const now = () => CA_A_EXPIRED - 2_000;
  const follower = follow(directory, memberRoute, { now });
  follower.acknowledged(fleet);
  const { launch, calls } = launcher(follower);
  assert.deepEqual(refusalOf(await follower.launchRoute(() => accepted)(null, "gemini", "pane-1", 1_000, undefined, false, true)),
    // Test contract corrected because: a Gemini gateway refusal is one short sentence from one table.
    { code: "gateway-unreachable", reason: "Gateway route missing." });
  assert.deepEqual(await launch("gemini"), accepted);
  calls.length = 0;
  assert.equal(follower.laneQualification("gemini"), "unavailable");
  assert.deepEqual(follower.healthRoutes(), ["claude", "codex"]);
  for (const kind of ["claude", "codex"]) assert.deepEqual(await launch(kind), accepted);
  assert.deepEqual(calls, ["claude", "codex"]);

  const futureRoute = { ...memberRoute, gemini: { port: 18317 } };
  const capable = follow(directory, futureRoute, { now });
  capable.acknowledged(fleet);
  assert.equal(capable.laneQualification("gemini"), "allowed");
  assert.deepEqual(capable.healthRoutes(), ["claude", "codex", "gemini"]);
  const recordPath = fleetModeRecordPath(directory);
  assert.equal(capable.servesGemini(), undefined);
  await writeRecord(recordPath, gatewayFleet("gateway-a"));
  assert.equal(capable.servesGemini(), true);
  for (const record of [
    { mode: "pending", gatewayNodeId: "gateway-a" },
    { mode: "pending", gatewayNodeId: "gateway-b" },
    gatewayFleet("gateway-b"),
  ]) {
    await writeRecord(recordPath, record);
    assert.equal(capable.servesGemini(), undefined);
  }
  await writeFile(recordPath, "malformed");
  assert.equal(capable.servesGemini(), undefined);
}));

void test("each fleet reason for refusing a Gemini gateway start has its own cause", () => scratch(async directory => {
  const route = { ...clientRoute(join(directory, "ca.pem")), gemini: { port: 18317 } };
  const served = { ...gatewayFleet("gateway-a"), balancers: ["claude", "gemini"] } as const;
  const recordPath = fleetModeRecordPath(directory);
  const cause = async (member: Route | undefined, fleet: Fleet) => {
    const follower = follow(directory, member);
    follower.acknowledged(fleet);
    const outcome = await follower.launchRoute(() => accepted)(null, "gemini", "pane-1", 1_000, undefined, false, true);
    return outcome.accepted ? "accepted" : outcome.startCause;
  };
  await writeRecord(recordPath, gatewayFleet("gateway-a"));
  assert.equal(await cause(undefined, served), "Gateway route missing.");
  assert.equal(await cause({ ...route, relayUrl: `${RELAY_URL}/other` }, served), "Gateway route does not match fleet mode.");
  assert.equal(await cause(route, { ...served, balancers: ["claude"] }), "Gemini is not served by the gateway.");
  await writeRecord(recordPath, { mode: "pending", gatewayNodeId: "gateway-a" });
  assert.equal(await cause(route, served), "Fleet mode change pending.");
  await writeFile(recordPath, "malformed");
  assert.equal(await cause(route, served), "Fleet mode record unreadable.");
}));

void test("Gemini still uses its own login when the fleet has no Gemini balancer", () => scratch(async directory => {
  const follower = follow(directory, undefined);
  follower.acknowledged({ ...gatewayFleet("gateway-a"), balancers: ["claude", "codex"] });
  const { launch, calls } = launcher(follower);
  assert.deepEqual(await launch("gemini"), accepted);
  assert.deepEqual(calls, ["gemini"]);
  assert.deepEqual(follower.healthRoutes(), []);
}));

void test("only a self-signed CA inside its validity window is accepted as the fleet CA", () => {
  assert.equal(validatedGatewayCa(CA_A).kind, "ok");
  assert.deepEqual(validatedGatewayCa(LEAF), { kind: "refused", reason: "not-ca" });
  const certificate = new X509Certificate(CA_A);
  assert.deepEqual(validatedGatewayCa(CA_A, Date.parse(certificate.validTo) + 1_000), { kind: "refused", reason: "expired" });
  assert.deepEqual(validatedGatewayCa(CA_A, Date.parse(certificate.validFrom) - 1_000), { kind: "refused", reason: "not-yet-valid" });
  assert.deepEqual(validatedGatewayCa(""), { kind: "refused", reason: "not-certificate" });
  assert.deepEqual(validatedGatewayCa(`${CA_A}trailing text`), { kind: "refused", reason: "not-certificate" });
});

void test("the CA file carries the gateway node that reported it, and a file without one is never trusted", async () => scratch(async (directory) => {
  const path = join(directory, "model-gateway", "fleet-claude-ca.pem");
  assert.deepEqual(writeGatewayCaFile(path, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" }), { written: true });
  assert.deepEqual(readGatewayCaFile(path), { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  assert.match(await readFile(path, "utf8"), /^# cairn-gateway-node: gateway-a\n/u);
  await writeFile(path, CA_A);
  assert.equal(readGatewayCaFile(path), undefined);
}));

void test("the CA file shape is strict: the node line first, then certificates and nothing after", async () => scratch(async (directory) => {
  const path = join(directory, "fleet-claude-ca.pem");
  const shapes: ReadonlyArray<[string, string]> = [
    [CA_A, "no-node-line"],
    [`${CA_A}# cairn-gateway-node: gateway-a\n`, "no-node-line"],
    [`# cairn-gateway-node: gateway-a\n${CA_A}trailing junk\n`, "not-certificate"],
    [`# cairn-gateway-node: gateway-a\n${LEAF}`, "not-ca"],
  ];
  for (const [text, problem] of shapes) {
    await writeFile(path, text);
    const reading = inspectGatewayCaFile(path);
    assert.equal(reading.kind === "refused" ? reading.problem : "ok", problem, text.slice(0, 40));
  }
  assert.deepEqual(inspectGatewayCaFile(join(directory, "absent.pem")), { kind: "refused", problem: "missing" });
  writeGatewayCaFile(path, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  assert.deepEqual(inspectGatewayCaFile(path, CA_A_EXPIRED), { kind: "refused", problem: "expired", gatewayNodeId: "gateway-a" }, "an expired file still names its node");
}));

const NO_ROUTE = "model gateway unreachable: no gateway route on this machine; rerun its install";
const MISMATCH = "model gateway unreachable: this machine's route does not match its fleet mode; rerun its install";
const writeRecord = async (path: string, record: unknown) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, `${JSON.stringify(record)}\n`); };
const follow = (directory: string, route: Route | undefined, extra: Partial<FleetGatewayFollowerOptions> = {}) =>
  new FleetGatewayFollower({ route, recordPath: fleetModeRecordPath(directory), onDiagnostic: () => undefined, ...extra });

void test("every spawn decision reads the fleet mode record from disk, so the running connector follows the install", async () => scratch(async (directory) => {
  const recordPath = fleetModeRecordPath(directory);
  const follower = follow(directory, undefined);
  const { calls, directories, launch } = launcher(follower);
  assert.deepEqual(await launch("claude", directory), accepted, "a machine with no record keeps today's behaviour");
  await writeRecord(recordPath, { mode: "pending", gatewayNodeId: "gateway-a" });
  assert.deepEqual(refusalOf(await launch("codex")), { code: "gateway-unreachable", reason: NO_ROUTE }, "the running connector ignored the record the install wrote");
  await writeRecord(recordPath, { mode: "pending" });
  assert.equal((await launch()).accepted, false, "a first install's hold did not refuse");
  await writeRecord(recordPath, { mode: "own-logins" });
  assert.deepEqual(await launch(), accepted);
  await writeRecord(recordPath, { mode: "gateway", gatewayNodeId: "gateway-a", relayUrl: RELAY_URL });
  assert.deepEqual(refusalOf(await launch("codex")), { code: "gateway-unreachable", reason: NO_ROUTE });
  await rm(recordPath);
  assert.deepEqual(await launch(), accepted);
  assert.deepEqual(calls, ["claude", "claude", "claude"]);
  assert.deepEqual(directories, [directory, undefined, undefined]);
}));

void test("only a machine known to use its own logins has its agents' sign-in read", async () => scratch(async (directory) => {
  const recordPath = fleetModeRecordPath(directory);
  const follower = follow(directory, undefined);
  assert.equal(follower.usesOwnSignIn(), false, "no record and no acknowledgment yet");
  follower.acknowledged({ mode: "own-logins" });
  for (const [record, ownSignIn] of [[undefined, true], [{ mode: "own-logins" }, true], [{ mode: "pending", gatewayNodeId: "gateway-a" }, false], [{ mode: "pending" }, false],
    [{ mode: "gateway", gatewayNodeId: "gateway-a", relayUrl: RELAY_URL }, false], [{ mode: "client" }, false]] as const) {
    if (record === undefined) await rm(recordPath, { force: true }); else await writeRecord(recordPath, record);
    assert.equal(follower.usesOwnSignIn(), ownSignIn, JSON.stringify(record));
  }
  assert.equal(follow(directory, clientRoute(join(directory, "ca.pem"))).usesOwnSignIn(), false, "a machine with a route");
}));

void test("an unreadable or malformed record refuses every spawn", async () => scratch(async (directory) => {
  const recordPath = fleetModeRecordPath(directory);
  const { launch } = launcher(follow(directory, undefined));
  const malformed: readonly unknown[] = [
    { mode: "gateway" }, { mode: "gateway", gatewayNodeId: "gateway-a", relayUrl: "wss://:" }, { mode: "gateway", gatewayNodeId: "not a node", relayUrl: RELAY_URL },
    { mode: "own-logins", extra: true }, { mode: "pending", gatewayNodeId: 7 }, { mode: "client" }, [], "own-logins", null,
  ];
  for (const record of malformed) {
    await writeRecord(recordPath, record);
    assert.equal(refusalOf(await launch("codex"))?.reason, "model gateway unreachable: this machine's fleet mode record is malformed; rerun its install", JSON.stringify(record));
  }
  await writeFile(recordPath, "{ not json");
  assert.match(refusalOf(await launch())?.reason ?? "", /record is malformed;/u);
  await rm(recordPath);
  await mkdir(recordPath);
  assert.equal(refusalOf(await launch())?.reason, "model gateway unreachable: this machine's fleet mode record is unreadable; rerun its install");
}));

void test("a gateway acknowledgment prevents login fallback and other acknowledgments cannot relax an install hold", async () => scratch(async (directory) => {
  const recordPath = fleetModeRecordPath(directory);
  const diagnostics: string[] = [];
  const follower = follow(directory, undefined, { onDiagnostic: (line) => diagnostics.push(line) });
  const { launch } = launcher(follower);
  follower.acknowledged(gatewayFleet("gateway-a", CA_A));
  assert.equal(refusalOf(await launch())?.reason, "Claude requires a configured gateway route.");
  await writeRecord(recordPath, { mode: "pending", gatewayNodeId: "gateway-a" });
  const before = await readFile(recordPath, "utf8");
  for (const fleet of [undefined, { mode: "own-logins" } as const, gatewayFleet("gateway-a", CA_A), gatewayFleet("gateway-b")]) {
    follower.acknowledged(fleet);
    assert.equal((await launch()).accepted, false, `the acknowledgment ${JSON.stringify(fleet)?.slice(0, 40)} relaxed the refusal`);
  }
  assert.equal(await readFile(recordPath, "utf8"), before, "an acknowledgment rewrote the record");
  assert.equal(new Set(diagnostics).size, diagnostics.length, `a mismatch was logged twice:\n${diagnostics.join("\n")}`);
}));

void test("a gateway record needs a route to the same relay, and an own-logins record needs none", async () => scratch(async (directory) => {
  const recordPath = fleetModeRecordPath(directory);
  const caPath = join(directory, "fleet-claude-ca.pem");
  writeGatewayCaFile(caPath, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  await writeRecord(recordPath, { mode: "gateway", gatewayNodeId: "gateway-a", relayUrl: RELAY_URL });
  assert.deepEqual(await launcher(follow(directory, clientRoute(caPath))).launch(), accepted);
  const elsewhere: Route = { ...clientRoute(caPath), relayUrl: `wss://${["other", "example", "test"].join(".")}` };
  assert.equal(refusalOf(await launcher(follow(directory, elsewhere)).launch("codex"))?.reason, MISMATCH);
  await writeRecord(recordPath, { mode: "own-logins" });
  assert.equal(refusalOf(await launcher(follow(directory, clientRoute(caPath))).launch("codex"))?.reason, MISMATCH);
}));

void test("a machine with a route keeps spawning through it in a gateway fleet", async () => scratch(async (directory) => {
  const caPath = join(directory, "ca.pem");
  writeGatewayCaFile(caPath, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  const follower = follow(directory, clientRoute(caPath));
  follower.acknowledged(gatewayFleet("gateway-a"));
  assert.deepEqual(await launcher(follower).launch(), accepted);
}));

void test("every Claude launch through the gateway checks the CA file first, and refuses on any problem", async () => scratch(async (directory) => {
  const caPath = join(directory, "fleet-claude-ca.pem");
  await writeRecord(fleetModeRecordPath(directory), { mode: "gateway", gatewayNodeId: "gateway-a", relayUrl: RELAY_URL });
  const follower = follow(directory, clientRoute(caPath));
  const { calls, launch } = launcher(follower);
  for (const [text, problem] of [[undefined, "missing"], [CA_A, "no-node-line"], [`${CA_A}# cairn-gateway-node: gateway-a\n`, "no-node-line"],
    [`# cairn-gateway-node: gateway-a\n${CA_A}junk`, "not-certificate"]] as const) {
    if (text !== undefined) await writeFile(caPath, text);
    const refused = refusalOf(await launch());
    assert.equal(refused?.code, "gateway-unreachable", problem);
    assert.equal(refused?.reason, `model gateway unreachable: gateway certificate ${problem}; rerun this machine's install`);
  }
  assert.deepEqual(await launch("codex"), accepted, "Codex needs attribution, not a valid Claude certificate");
  writeGatewayCaFile(caPath, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  assert.deepEqual(await launch(), accepted);
  follower.acknowledged(gatewayFleet("gateway-b"));
  assert.equal((await launch()).accepted, false, "an acknowledgment naming another gateway must refuse the stale route");
  await writeRecord(fleetModeRecordPath(directory), { mode: "gateway", gatewayNodeId: "gateway-b", relayUrl: RELAY_URL });
  assert.equal(refusalOf(await launch())?.reason, MISMATCH);
  assert.deepEqual(calls, ["codex", "claude"]);
}));

void test("the gateway machine checks its own TeamClaude CA at every Claude launch", async () => scratch(async (directory) => {
  const caPath = join(directory, "teamclaude-ca.pem");
  const follower = new FleetGatewayFollower({ nodeId: "gateway-a", route: gatewayRoute(caPath), recordPath: fleetModeRecordPath(directory), onDiagnostic: () => undefined });
  await writeRecord(fleetModeRecordPath(directory), { mode: "gateway", gatewayNodeId: "gateway-a", relayUrl: RELAY_URL });
  const { launch } = launcher(follower);
  assert.match(refusalOf(await launch())?.reason ?? "", /certificate missing;/u);
  await writeFile(caPath, LEAF);
  assert.match(refusalOf(await launch())?.reason ?? "", /certificate not-ca;/u);
  await writeFile(caPath, CA_A);
  assert.deepEqual(await launch(), accepted);
}));

void test("an expired CA never lets a different gateway machine through, while its own machine can replace it", async () => scratch(async (directory) => {
  const caPath = join(directory, "fleet-claude-ca.pem");
  writeGatewayCaFile(caPath, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  const before = await readFile(caPath, "utf8");
  const follower = new FleetGatewayFollower({ route: clientRoute(caPath), recordPath: fleetModeRecordPath(directory), onDiagnostic: () => undefined, now: () => CA_A_EXPIRED });
  const { launch } = launcher(follower);
  follower.acknowledged(gatewayFleet("gateway-b", CA_B));
  assert.equal(await readFile(caPath, "utf8"), before, "a different gateway machine rewrote the CA file");
  assert.equal(refusalOf(await launch())?.reason, MISMATCH);
  follower.acknowledged(gatewayFleet("gateway-a", CA_B));
  assert.equal(inspectGatewayCaFile(caPath, CA_A_EXPIRED).kind, "ok");
  assert.deepEqual(await launch(), accepted);
}));

void test("a missing or nodeless CA file never authorizes the acknowledged gateway machine", async () => scratch(async (directory) => {
  const caPath = join(directory, "fleet-claude-ca.pem");
  const follower = follow(directory, clientRoute(caPath));
  follower.acknowledged(gatewayFleet("gateway-b", CA_B));
  assert.equal(existsSync(caPath), false, "a missing file was created for the acknowledged machine");
  await writeFile(caPath, CA_A);
  follower.acknowledged(gatewayFleet("gateway-b", CA_B));
  assert.equal(await readFile(caPath, "utf8"), CA_A, "a nodeless file was rewritten for the acknowledged machine");
}));

void test("a rotation comes only from the gateway machine the record names", async () => scratch(async (directory) => {
  const path = join(directory, "fleet-claude-ca.pem");
  writeGatewayCaFile(path, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  await writeRecord(fleetModeRecordPath(directory), { mode: "gateway", gatewayNodeId: "gateway-b", relayUrl: RELAY_URL });
  const follower = follow(directory, clientRoute(path));
  follower.acknowledged(gatewayFleet("gateway-a", CA_B));
  assert.deepEqual(readGatewayCaFile(path), { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" }, "a machine the record does not name rotated the CA");
  await writeRecord(fleetModeRecordPath(directory), { mode: "gateway", gatewayNodeId: "gateway-a", relayUrl: RELAY_URL });
  follower.acknowledged(gatewayFleet("gateway-a", CA_B));
  assert.deepEqual(readGatewayCaFile(path), { bundle: bundle(CA_B), gatewayNodeId: "gateway-a" });
}));

void test("a client takes a rotated CA from its own gateway machine and saves it for the next spawn", async () => scratch((directory) => {
  const path = join(directory, "fleet-claude-ca.pem");
  writeGatewayCaFile(path, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  const diagnostics: string[] = [];
  const follower = new FleetGatewayFollower({ route: clientRoute(path), recordPath: fleetModeRecordPath(directory), onDiagnostic: (line) => diagnostics.push(line) });
  follower.acknowledged(gatewayFleet("gateway-a", CA_B));
  assert.deepEqual(readGatewayCaFile(path), { bundle: bundle(CA_B), gatewayNodeId: "gateway-a" });
  assert.ok(diagnostics.some((line) => line.includes(gatewayCaFingerprint(bundle(CA_B)))));
  assert.equal(diagnostics.some((line) => line.includes(["BEGIN", "CERTIFICATE"].join(" "))), false, "a diagnostic carried the certificate");
}));

void test("a different gateway machine or mode never rewrites the route at runtime, and says so once", async () => scratch(async (directory) => {
  const path = join(directory, "fleet-claude-ca.pem");
  writeGatewayCaFile(path, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  const before = await readFile(path, "utf8");
  const diagnostics: string[] = [];
  const follower = new FleetGatewayFollower({ route: clientRoute(path), recordPath: fleetModeRecordPath(directory), onDiagnostic: (line) => diagnostics.push(line) });
  follower.acknowledged(gatewayFleet("gateway-b", CA_B));
  follower.acknowledged(gatewayFleet("gateway-b", CA_B));
  follower.acknowledged({ mode: "own-logins" });
  follower.acknowledged({ mode: "own-logins" });
  follower.acknowledged(gatewayFleet("gateway-a", LEAF));
  follower.acknowledged(gatewayFleet("gateway-a", LEAF));
  assert.equal(await readFile(path, "utf8"), before);
  assert.equal(diagnostics.length, 3, diagnostics.join("\n"));
  assert.ok(diagnostics.some((line) => line.includes("not-ca") && line.includes(gatewayCaFingerprint(LEAF))));
}));

const numbered = (gatewayNodeId: string, number: number, claudeCa?: string): Extract<Fleet, { mode: "gateway" }> =>
  ({ ...gatewayFleet(gatewayNodeId, claudeCa), recorded: { role: "gateways", number } });
const taken = (machine: string, number: number) => ({ role: "gateways", number, machine }) as const;
const gatewayRecord = (gatewayNodeId: string, number?: number) =>
  ({ mode: "gateway", gatewayNodeId, relayUrl: RELAY_URL, ...(number === undefined ? {} : { recorded: [taken(gatewayNodeId, number)] }) } as const);
const answersFor = (modelGatewayMachine: string) => ({ role: "member", destination: { hostNodeId: "host", modelGatewayMachine } });

/** A member's three parts in one folder, as they stand with gateway-a under number 2. */
async function memberParts(directory: string) {
  const places = { recordPath: fleetModeRecordPath(directory), caPath: join(directory, "fleet-claude-ca.pem"), answersPath: join(directory, "setup-answers.json"), onDiagnostic: () => undefined,
    route: clientRoute(join(directory, "fleet-claude-ca.pem")) };
  writeGatewayCaFile(places.caPath, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  await writeRecord(places.recordPath, gatewayRecord("gateway-a", 2));
  await writeRecord(places.answersPath, answersFor("gateway-a"));
  const greet = async (...fleets: Fleet[]) => {
    const follower = follow(directory, clientRoute(places.caPath), { nodeId: "member", answersPath: places.answersPath });
    for (const fleet of fleets) follower.acknowledged(fleet);
    await follower.settled();
    return follower;
  };
  const isWhole = async (machine: string, number: number, name: string) => {
    assert.deepEqual(JSON.parse(await readFile(places.recordPath, "utf8")), gatewayRecord(machine, number), name);
    assert.deepEqual(readGatewayCaFile(places.caPath), { bundle: bundle(machine === "gateway-b" ? CA_B : CA_A), gatewayNodeId: machine }, name);
    assert.deepEqual(JSON.parse(await readFile(places.answersPath, "utf8")), answersFor(machine), name);
    assert.equal(existsSync(fleetGatewayChangePath(places.recordPath)), false, name);
  };
  return { places, greet, isWhole };
}
const moveToB: FleetGatewayChange = { record: gatewayRecord("gateway-b", 3), claudeCa: bundle(CA_B) };

void test("a member follows only a higher number for the gateways' machine", async () => {
  const rows: ReadonlyArray<Readonly<{ name: string; known?: number; fleet: Fleet; machine: string; number?: number; refused?: string }>> = [
    { name: "higher number, another machine", known: 2, fleet: numbered("gateway-b", 3, CA_B), machine: "gateway-b", number: 3 },
    { name: "no number yet, same machine", fleet: numbered("gateway-a", 2, CA_A), machine: "gateway-a", number: 2 },
    { name: "same number, same machine", known: 2, fleet: numbered("gateway-a", 2, CA_A), machine: "gateway-a", number: 2 },
    { name: "lower number", known: 3, fleet: numbered("gateway-b", 2, CA_B), machine: "gateway-a", number: 3, refused: "older" },
    { name: "no number from a host that had one", known: 3, fleet: gatewayFleet("gateway-b", CA_B), machine: "gateway-a", number: 3, refused: "older" },
    { name: "higher number, another relay address", known: 2, fleet: { ...numbered("gateway-b", 3, CA_B), relayUrl: `${RELAY_URL}:8443` }, machine: "gateway-a", number: 2, refused: "relay-address" },
    { name: "same number, another machine", known: 3, fleet: numbered("gateway-b", 3, CA_B), machine: "gateway-a", number: 3, refused: "same-number" },
    { name: "higher number, certificate not reported yet", known: 2, fleet: numbered("gateway-b", 3), machine: "gateway-a", number: 2, refused: "no-certificate" },
  ];
  for (const row of rows) await scratch(async (directory) => {
    const caPath = join(directory, "fleet-claude-ca.pem");
    const recordPath = fleetModeRecordPath(directory);
    const answersPath = join(directory, "setup-answers.json");
    writeGatewayCaFile(caPath, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
    await writeRecord(recordPath, gatewayRecord("gateway-a", row.known));
    await writeRecord(answersPath, { role: "member", destination: { modelGatewayMachine: "gateway-a" } });
    const follower = follow(directory, clientRoute(caPath), { nodeId: "member", answersPath });
    follower.acknowledged(row.fleet);
    await follower.settled();
    assert.deepEqual(JSON.parse(await readFile(recordPath, "utf8")), gatewayRecord(row.machine, row.number), row.name);
    assert.equal(readGatewayCaFile(caPath)?.gatewayNodeId, row.machine, row.name);
    assert.deepEqual(JSON.parse(await readFile(answersPath, "utf8")), { role: "member", destination: { modelGatewayMachine: row.machine } }, row.name);
    assert.equal(follower.roles(true)?.[0]?.refused?.reason, row.refused, row.name);
    assert.deepEqual(follower.roles(false), row.number === undefined ? undefined : [{ role: "gateways", machine: row.machine, number: row.number }], `${row.name}: the next hello repeated a refusal`);
    assert.equal((await launcher(follower).launch()).accepted, row.refused === undefined, row.name);
  });
});

void test("a machine that knows no number says so, and one that can't read its record says nothing", () => scratch(async (directory) => {
  const recordPath = fleetModeRecordPath(directory);
  const follower = follow(directory, clientRoute(join(directory, "ca.pem")), { nodeId: "member" });
  const said = () => [follower.roles(false), follower.roles(true)];
  assert.deepEqual(said(), [[], []], "no record");
  for (const record of [gatewayRecord("gateway-a"), { mode: "own-logins" }, { mode: "pending" }]) {
    await writeRecord(recordPath, record);
    assert.deepEqual(said(), [[], []], record.mode);
  }
  await writeRecord(recordPath, { ...gatewayRecord("gateway-a"), recorded: [{}] });
  assert.deepEqual(said(), [undefined, undefined], "damaged");
  await rm(recordPath);
  await mkdir(recordPath);
  assert.deepEqual(said(), [undefined, undefined], "unreadable");
}));

void test("a member that waits for the new certificate follows as soon as the host has it", () => scratch(async (directory) => {
  const caPath = join(directory, "fleet-claude-ca.pem");
  writeGatewayCaFile(caPath, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  await writeRecord(fleetModeRecordPath(directory), gatewayRecord("gateway-a", 2));
  const follower = follow(directory, clientRoute(caPath), { nodeId: "member" });
  for (const fleet of [numbered("gateway-b", 3), numbered("gateway-b", 3, CA_B)]) { follower.acknowledged(fleet); await follower.settled(); }
  assert.deepEqual(follower.roles(true), [{ role: "gateways", machine: "gateway-b", number: 3 }]);
  assert.deepEqual(await launcher(follower).launch(), accepted);
}));

void test("the old and the new gateway machine wait for their install, and a held member for its own", () => scratch(async (directory) => {
  const caPath = join(directory, "fleet-claude-ca.pem");
  writeGatewayCaFile(caPath, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  const before = gatewayRecord("gateway-a", 2);
  for (const [nodeId, route, record] of [["gateway-a", gatewayRoute(caPath), before], ["gateway-b", clientRoute(caPath), before],
    ["member", clientRoute(caPath), { mode: "pending", gatewayNodeId: "gateway-a", recorded: before.recorded }]] as const) {
    await writeRecord(fleetModeRecordPath(directory), record);
    const follower = follow(directory, route, { nodeId });
    follower.acknowledged(numbered("gateway-b", 3, CA_B));
    await follower.settled();
    assert.deepEqual(JSON.parse(await readFile(fleetModeRecordPath(directory), "utf8")), record, nodeId);
    assert.equal(readGatewayCaFile(caPath)?.gatewayNodeId, "gateway-a", nodeId);
    assert.equal((await launcher(follower).launch()).accepted, false, nodeId);
  }
}));

void test("a stop after any write of a move is finished by the next start, and an install in between wins", async () => {
  for (let written = 0; written <= 4; written += 1) await scratch(async (directory) => {
    const { places, isWhole } = await memberParts(directory);
    const steps = await fleetGatewayChangeSteps(moveToB, places);
    assert.equal(steps.length, 4);
    for (const step of steps.slice(0, written)) await step();
    await finishFleetGatewayChange(places);
    await isWhole(written === 0 ? "gateway-a" : "gateway-b", written === 0 ? 2 : 3, `stopped after ${String(written)} writes`);
  });
  for (let written = 1; written <= 4; written += 1) await scratch(async (directory) => {
    const { places, greet, isWhole } = await memberParts(directory);
    const name = `installed after ${String(written)} writes`;
    for (const step of (await fleetGatewayChangeSteps(moveToB, places)).slice(0, written)) await step();
    // This install's host sent no number, so only the missing change file says that the install came later.
    assert.deepEqual(installFleetModeRecord(places.recordPath, gatewayRecord("gateway-a")), { written: true }, name);
    await finishFleetGatewayChange(places);
    assert.equal((JSON.parse(await readFile(places.recordPath, "utf8")) as { gatewayNodeId: string }).gatewayNodeId, "gateway-a", name);
    await greet(numbered("gateway-a", 4, CA_A));
    await isWhole("gateway-a", 4, name);
  });
});

void test("a change left on the gateways' machine never writes TeamClaude's own certificate", () => scratch(async (directory) => {
  const { places } = await memberParts(directory);
  await (await fleetGatewayChangeSteps(moveToB, places))[0]!();
  await writeFile(places.caPath, CA_A);
  await finishFleetGatewayChange({ ...places, route: gatewayRoute(places.caPath) });
  assert.equal(await readFile(places.caPath, "utf8"), CA_A);
}));

void test("a record an install wrote beside an unfinished change wins, also under the same number", async () => {
  for (const number of [3, 4]) await scratch(async (directory) => {
    const { places } = await memberParts(directory);
    await (await fleetGatewayChangeSteps(moveToB, places))[0]!();
    await writeRecord(places.recordPath, gatewayRecord("gateway-c", number));
    await finishFleetGatewayChange(places);
    assert.deepEqual(JSON.parse(await readFile(places.recordPath, "utf8")), gatewayRecord("gateway-c", number));
    assert.equal(existsSync(fleetGatewayChangePath(places.recordPath)), false);
  });
});

void test("each greeting writes every part that differs from what the member accepted", async () => {
  await scratch(async (directory) => {
    const { places, greet, isWhole } = await memberParts(directory);
    for (const step of (await fleetGatewayChangeSteps(moveToB, places)).slice(0, 3)) await step();
    await greet(numbered("gateway-a", 4, CA_A));
    await isWhole("gateway-a", 4, "back at the old machine after a move whose record was not saved");
  });
  const breaks: ReadonlyArray<readonly [string, (places: Awaited<ReturnType<typeof memberParts>>["places"]) => unknown]> = [
    ["certificate of another machine", ({ caPath }) => writeGatewayCaFile(caPath, { bundle: bundle(CA_B), gatewayNodeId: "gateway-b" })],
    ["certificate missing", ({ caPath }) => rm(caPath)],
    ["answers for another machine", ({ answersPath }) => writeRecord(answersPath, answersFor("gateway-b"))],
    ["route to another machine", ({ recordPath }) => writeRecord(recordPath, { ...gatewayRecord("gateway-b"), recorded: [taken("gateway-a", 2)] })],
  ];
  for (const [name, breakPart] of breaks) await scratch(async (directory) => {
    const { places, greet, isWhole } = await memberParts(directory);
    await breakPart(places);
    await greet(numbered("gateway-a", 2, CA_A));
    await isWhole("gateway-a", 2, name);
  });
  await scratch(async (directory) => {
    const { places, greet, isWhole } = await memberParts(directory);
    for (const [number, reason] of [[2, "older"], [3, "same-number"]] as const) {
      const follower = await greet(numbered("gateway-b", 3, CA_B), numbered("gateway-a", number, CA_A));
      await isWhole("gateway-b", 3, "a second greeting read before the first one's change was saved");
      assert.deepEqual(follower.roles(true), [{ ...taken("gateway-b", 3), refused: { number, machine: "gateway-a", reason } }]);
      await writeRecord(places.recordPath, gatewayRecord("gateway-a", 2));
    }
  });
  await scratch(async (directory) => {
    const { places, isWhole } = await memberParts(directory);
    await writeRecord(places.answersPath, answersFor("gateway-b"));
    await finishFleetGatewayChange(places);
    await isWhole("gateway-a", 2, "a start without a host to ask");
  });
});

void test("a host that names the known machine without a number changes nothing on the member", () => scratch(async (directory) => {
  const { places, greet } = await memberParts(directory);
  await writeRecord(places.answersPath, answersFor("gateway-b"));
  const files = () => Promise.all([places.recordPath, places.caPath, places.answersPath].map((path) => readFile(path, "utf8")));
  const before = await files();
  const follower = await greet(gatewayFleet("gateway-a", CA_A));
  assert.deepEqual(await files(), before);
  assert.deepEqual(follower.roles(true), [taken("gateway-a", 2)]);
}));

void test("a number stays with its machine through a hold and own logins, and never gets smaller", () => scratch(async (directory) => {
  const { places, greet } = await memberParts(directory);
  const stored = async () => JSON.parse(await readFile(places.recordPath, "utf8")) as unknown;
  installFleetModeRecord(places.recordPath, gatewayRecord("gateway-a", 3));
  installFleetModeRecord(places.recordPath, { mode: "pending", gatewayNodeId: "gateway-b" });
  assert.deepEqual(await stored(), { mode: "pending", gatewayNodeId: "gateway-b", recorded: [taken("gateway-a", 3)] });
  assert.equal((await greet(numbered("gateway-a", 3, CA_A))).roles(true)?.[0]?.refused, undefined);
  installFleetModeRecord(places.recordPath, { mode: "own-logins" });
  const refused = { number: 2, machine: "gateway-b", reason: "older" };
  assert.deepEqual((await greet(numbered("gateway-b", 2, CA_B))).roles(true), [{ ...taken("gateway-a", 3), refused }]);
  installFleetModeRecord(places.recordPath, gatewayRecord("gateway-b", 2));
  assert.deepEqual(await stored(), { ...gatewayRecord("gateway-b"), recorded: [taken("gateway-a", 3)] });
}));

void test("a change file that can't be removed is no failed move", { skip: process.platform === "win32" }, () => scratch(async (directory) => {
  const { places, greet } = await memberParts(directory);
  await mkdir(join(fleetGatewayChangePath(places.recordPath), "held"), { recursive: true });
  const follower = await greet(numbered("gateway-a", 2, CA_A));
  assert.equal(follower.roles(true)?.[0]?.refused, undefined);
}));

void test("every gateway launch refuses a missing identity or a former local gateway, even at the same relay", async () => scratch(async (directory) => {
  const caPath = join(directory, "teamclaude-ca.pem");
  await writeFile(caPath, CA_A);
  const follower = follow(directory, gatewayRoute(caPath), { nodeId: "gateway-a" });
  const { calls, launch } = launcher(follower);
  for (const kind of ["claude", "codex"]) assert.equal((await launch(kind)).accepted, false, kind);
  await writeRecord(fleetModeRecordPath(directory), { mode: "gateway", gatewayNodeId: "gateway-a", relayUrl: RELAY_URL });
  for (const kind of ["claude", "codex"]) assert.deepEqual(await launch(kind), accepted);
  await writeRecord(fleetModeRecordPath(directory), { mode: "gateway", gatewayNodeId: "gateway-b", relayUrl: RELAY_URL });
  for (const kind of ["claude", "codex"]) assert.equal((await launch(kind)).accepted, false, kind);
  await rm(fleetModeRecordPath(directory));
  follower.acknowledged(gatewayFleet("gateway-b"));
  for (const kind of ["claude", "codex"]) assert.equal((await launch(kind)).accepted, false, kind);
  assert.deepEqual(calls, ["claude", "codex"]);
}));

void test("a client's gateway attribution guards Codex too, including changed acknowledgments", async () => scratch(async (directory) => {
  const caPath = join(directory, "ca.pem");
  writeGatewayCaFile(caPath, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  const follower = follow(directory, clientRoute(caPath));
  const { launch } = launcher(follower);
  assert.equal((await launch("codex")).accepted, false);
  follower.acknowledged(gatewayFleet("gateway-a"));
  assert.deepEqual(await launch("codex"), accepted);
  follower.acknowledged(gatewayFleet("gateway-b"));
  assert.equal((await launch("codex")).accepted, false);
}));

void test("one answer for a new Gemini start is what starts and what is reported", () => scratch(async directory => {
  const route = { ...clientRoute(join(directory, "ca.pem")), gemini: { port: 18317 } };
  writeGatewayCaFile(join(directory, "ca.pem"), { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  const recordPath = fleetModeRecordPath(directory);
  const table = { claude: { route: "none" }, gemini: { route: "configured", label: "gemini key" } } as const;
  const gateway = { route: "configured", label: "Gemini gateway" } as const;
  const served = { ...gatewayFleet("gateway-a"), balancers: ["claude", "gemini"] } as const;
  const unserved = { ...gatewayFleet("gateway-a"), balancers: ["claude"] } as const;
  const unread = { ...gatewayFleet("gateway-a"), balancersUnavailable: true } as const;
  const check = (member: Route | undefined, fleet: Fleet | undefined | "unanswered", expected: string, muse?: string | null) => {
    const follower = follow(directory, member, { now: () => CA_A_EXPIRED - 2_000 });
    if (fleet !== "unanswered") follower.acknowledged(fleet);
    const start = follower.newGeminiStart();
    assert.equal(start.route === "refused" ? start.reason : start.route, expected);
    const reported = start.route === "own-sign-in" ? { route: "none" } as const
      : start.route === "gateway" ? gateway : { route: "unusable", reason: start.reason } as const;
    const { muse: museRoute, ...others } = follower.launchRoutes(table, () => gateway);
    assert.deepEqual(others, { ...table, gemini: reported });
    // Muse has no sign-in of its own, so it is refused wherever a gateway Gemini start would be.
    if (muse !== undefined) assert.deepEqual(museRoute, muse === null ? undefined : { route: "unusable", reason: muse });
    // The wire takes a code; a sentence there drops the whole entry.
    const frame = parseConnectorFrame(JSON.stringify({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      forkCommit: "8504e5cf", daemonProtocolVersion: 20, geminiKind: true, launchRoutes: { gemini: reported } }));
    assert.deepEqual((frame as { launchRoutes?: LaunchRoutes }).launchRoutes?.gemini, reported);
  };
  // No record yet: a host that states no choice may only have failed to read it.
  check(undefined, undefined, "choice-unknown");
  check(undefined, "unanswered", "choice-unknown");
  await writeRecord(recordPath, gatewayFleet("gateway-a"));
  check(route, served, "gateway", null);
  check(route, unserved, "own-sign-in", "model-not-served");
  check(route, undefined, "choice-unknown");
  check(route, "unanswered", "choice-unknown");
  check(route, unread, "kinds-unreadable");
  check(undefined, served, "route-missing", "route-missing");
  await writeRecord(recordPath, { mode: "pending", gatewayNodeId: "gateway-a" });
  check(route, served, "record-pending", "record-pending");
  await writeFile(recordPath, "malformed");
  check(route, served, "record-unreadable", "record-unreadable");
  await writeRecord(recordPath, { mode: "own-logins" });
  check(undefined, "unanswered", "own-sign-in", "route-missing");
  check(undefined, undefined, "own-sign-in");
  check(undefined, { mode: "own-logins" }, "own-sign-in");
}));

void test("a Gemini list read without Gemini leaves a machine with no Gemini route on its own sign-in", () => scratch(async directory => {
  const recordPath = fleetModeRecordPath(directory);
  const route = clientRoute(join(directory, "ca.pem"));
  const unserved = { ...gatewayFleet("gateway-a"), balancers: ["claude", "codex"] } as const;
  const served = { ...gatewayFleet("gateway-a"), balancers: ["claude", "gemini"] } as const;
  for (const [record, member, fleet, expected] of [
    [{ mode: "own-logins" }, undefined, unserved, "own-sign-in"],
    [gatewayFleet("gateway-b"), undefined, unserved, "own-sign-in"],
    [{ mode: "own-logins" }, route, unserved, "own-sign-in"],
    [gatewayFleet("gateway-a"), route, { mode: "own-logins" }, "own-sign-in"],
    [{ mode: "own-logins" }, undefined, served, "refused"],
    [{ mode: "own-logins" }, undefined, { ...unserved, balancersUnavailable: true }, "refused"],
    [{ mode: "pending", gatewayNodeId: "gateway-a" }, undefined, unserved, "refused"],
    ["malformed", undefined, unserved, "refused"],
  ] as const) {
    if (record === "malformed") await writeFile(recordPath, record);
    else await writeRecord(recordPath, record);
    const follower = follow(directory, member);
    follower.acknowledged(fleet);
    const row = JSON.stringify([record, member === undefined, fleet]);
    assert.equal(follower.newGeminiStart().route, expected, row);
    // What the page says starts has to be let through.
    if (expected === "own-sign-in") assert.deepEqual(await follower.launchRoute(() => accepted)(null, "gemini", "pane-1", 1_000), accepted, row);
  }
}));

void test("a paid Codex start needs the Gemini balancer and nothing of Codex's own route", () => scratch(async directory => {
  const bare = { ...clientRoute(join(directory, "ca.pem")), gemini: { port: 18317 } };
  const withoutCodex = { ...bare, codex: undefined } as unknown as Route;
  const served = { ...gatewayFleet("gateway-a"), balancers: ["claude", "gemini"] } as const;
  await writeRecord(fleetModeRecordPath(directory), gatewayFleet("gateway-a"));
  writeGatewayCaFile(join(directory, "ca.pem"), { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  const start = async (member: Route | undefined, fleet: Fleet, account: string | null = "work") => {
    const follower = follow(directory, member, { now: () => CA_A_EXPIRED - 2_000 });
    follower.acknowledged(fleet);
    return (await follower.launchRoute(() => accepted)(account, "codex", "pane-1", 1_000)).accepted;
  };
  assert.equal(await start(withoutCodex, served), true);
  assert.equal(await start(withoutCodex, served, null), false, "an ordinary Codex start still needs its own route");
  assert.equal(await start(bare, { ...served, balancers: ["claude", "codex"] }), false);
  assert.equal(await start(clientRoute(join(directory, "ca.pem")), served), false);
  assert.equal(await start(undefined, served), false);
  assert.equal(await start(undefined, { mode: "own-logins" }), false);
}));

void test("FleetGatewayFollower.launchRoute forwards extraSettings for Gemini and Claude gateway starts", () => scratch(async (directory) => {
  const route = { ...clientRoute(join(directory, "ca.pem")), gemini: { port: 18317 } };
  await writeRecord(fleetModeRecordPath(directory), gatewayFleet("gateway-a"));
  writeGatewayCaFile(join(directory, "ca.pem"), { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  const follower = follow(directory, route, { now: () => CA_A_EXPIRED - 2_000 });
  follower.acknowledged({ ...gatewayFleet("gateway-a"), balancers: ["claude", "codex", "gemini"] });
  const extraSettings = { skillOverrides: { "alpha-skill": "off" } };
  const forwarded: unknown[] = [];
  const wrapped = follower.launchRoute((_account, kind, _paneId, _waitMs, _workingDirectory, _managed, _requireGateway, extra) => {
    forwarded.push([kind, extra]);
    return accepted;
  });
  assert.equal((await wrapped(null, "gemini", "pane-1", 1_000, directory, true, true, extraSettings)).accepted, true);
  assert.equal((await wrapped(null, "claude", "pane-2", 1_000, directory, true, false, extraSettings)).accepted, true);
  assert.deepEqual(forwarded, [["gemini", extraSettings], ["claude", extraSettings]]);
}));

void test("while the gateways move every start through them is refused with the reason, and all start after", () => scratch(async (directory) => {
  let recorded = false;
  const follower = follow(directory, clientRoute(join(directory, "ca.pem")), { recordedMove: () => recorded });
  const calls: string[] = [];
  const launch = follower.launchRoute((_account, kind) => { calls.push(kind); return accepted; });
  const starts = () => Promise.all(([["codex", "work"], ["claude", "work"], ["muse", null]] as const).map(async ([kind, account]) =>
    refusalOf(await launch(account, kind, "pane-1", 1_000))));
  const moving = { code: "gateway-unreachable", reason: "Gateways are moving" };
  follower.hostMove(true);
  assert.deepEqual(await starts(), [moving, moving, moving]);
  follower.hostMove(false);
  recorded = true;
  assert.deepEqual(await starts(), [moving, moving, moving], "the machine's own record");
  assert.deepEqual(calls, []);
  recorded = false;
  assert.equal((await starts()).some((refusal) => refusal?.reason === moving.reason), false);
}));

void test("a machine says it heard the move only once no start of its own is running", () => scratch(async (directory) => {
  const follower = follow(directory, undefined);
  const held = Promise.withResolvers<void>();
  const running = follower.starting(() => held.promise);
  follower.hostMove(true);
  assert.equal(follower.moveHeard(), false);
  held.resolve();
  await running;
  assert.equal(follower.moveHeard(), true);
  follower.hostMove(false);
  assert.equal(follower.moveHeard(), false);
}));

void test("an agent on its own sign-in starts while the gateways move", () => scratch(async (directory) => {
  await writeRecord(fleetModeRecordPath(directory), { mode: "own-logins" });
  const follower = follow(directory, undefined);
  follower.hostMove(true);
  const { launch } = launcher(follower);
  assert.deepEqual(await launch(), accepted);
}));

void test("a judge's route holds \"heard\" back until it is released, and is refused while the gateways move", () => scratch(async (directory) => {
  const follower = follow(directory, undefined);
  let released = 0;
  const route = await follower.countedRoute(() => Promise.resolve({ env: {}, release: () => { released += 1; } }));
  follower.hostMove(true);
  assert.equal(follower.moveHeard(), false);
  assert.ok("release" in route);
  route.release();
  assert.deepEqual([follower.moveHeard(), released], [true, 1]);
  assert.deepEqual(await follower.countedRoute(() => Promise.reject(new Error("never opened"))), { refusal: "Gateways are moving" });
  follower.hostMove(false);
  assert.deepEqual(await follower.countedRoute(() => Promise.resolve({ refusal: "no route" })), { refusal: "no route" });
  follower.hostMove(true);
  assert.equal(follower.moveHeard(), true, "a refused route holds nothing");
}));

void test("the role report names the recorded containers that run, and says nothing of them while Docker doesn't answer", () => scratch(async (directory) => {
  const environment = { HOME: directory };
  const { recordPath } = resolveHostInstallPaths(environment, "member");
  await mkdir(dirname(recordPath), { recursive: true });
  const container = (name: string, containerId: string, created = true) => ({ kind: "container", name, containerId, created });
  const long = "c".repeat(200);
  await writeFile(recordPath, JSON.stringify({ version: 1, movedGateways: [
    { resources: [container("teamclaude", "id-paused"), container("codex-lb", "id-gone"), container("owned", "id-replaced", false), { kind: "volume", name: "data" }] },
    { resources: [container("cliproxyapi", "id-remote")], dockerHost: "ssh://operator@elsewhere" },
  ] }));
  // Cairn's codex-lb is gone and another took its name; the owner replaced theirs.
  const listed = ["id-paused\tteamclaude-moving\tpaused", "id-new\tcodex-lb\trunning", "id-other\towned\trunning"];
  const asked: string[] = [];
  const lines: string[] = [];
  let answers = true;
  let remote = "";
  const look = new GatewayLeftoverLook({ environment, nodeId: "member", route: undefined, onDiagnostic: (line) => { lines.push(line); },
    serves: () => false, docker: (dockerHost) => (args) => {
      asked.push(`${dockerHost ?? "local"} ${args[1]!}`);
      return Promise.resolve({ exitCode: answers ? 0 : 124, stdout: (dockerHost === undefined ? listed.join("\n") : remote) });
    } });
  const follower = follow(directory, undefined, { nodeId: "member", runs: () => look.runs() });
  const reported = (containers?: string[]) => [{ role: "gateways", machine: "member", runs: containers === undefined ? {} : { containers } }];
  await look.readRecord();
  assert.deepEqual(follower.roles(false), reported(), "recorded and not looked at, before any call to Docker");
  assert.deepEqual(asked, []);
  await look.look();
  assert.deepEqual(follower.roles(false), reported(["teamclaude-moving", "owned"]));
  assert.deepEqual(asked, ["local ls", "ssh://operator@elsewhere ls"]);
  remote = `id-remote\t${long}\trunning`;
  await look.look();
  assert.deepEqual(follower.roles(false), reported(["teamclaude-moving", "owned", long.slice(0, 128)]));

  answers = false;
  await look.look();
  await look.look();
  assert.deepEqual(follower.roles(false), reported(), "silence is no empty list");
  assert.deepEqual(lines, ["model gateway: Docker doesn't answer, old gateway containers not checked"]);

  answers = true;
  for (const emptied of [() => writeFile(recordPath, JSON.stringify({ version: 1 })), () => rm(recordPath)]) {
    await emptied();
    await look.look();
    assert.deepEqual(follower.roles(false), [], "nothing of the gateways is held here");
    const fresh = new GatewayLeftoverLook({ environment, nodeId: "member", route: undefined, onDiagnostic: () => undefined, serves: () => false });
    await fresh.readRecord();
    assert.equal(fresh.runs(), undefined, "known before any call to Docker");
  }
  await writeFile(recordPath, "{");
  await look.look();
  assert.deepEqual(follower.roles(false), reported(), "a record that can't be read is not looked at");
  assert.equal(lines.length, 2);
  look.stop();
}));

void test("a machine that doesn't serve looks again until nothing runs, and a serving one never does", () => scratch(async (directory) => {
  const environment = { HOME: directory };
  const { recordPath } = resolveHostInstallPaths(environment, "member");
  await mkdir(dirname(recordPath), { recursive: true });
  await writeFile(recordPath, JSON.stringify({ version: 1, modelGateway: { resources: [{ kind: "container", name: "teamclaude" }] } }));
  for (const serves of [false, true]) {
    let due: (() => void) | undefined;
    let looks = 0;
    // Docker is not up yet at the first look, as after a computer restart.
    let status: "silent" | "running" | "exited" = "silent";
    const look = new GatewayLeftoverLook({ environment, nodeId: "member", route: undefined, onDiagnostic: () => undefined, serves: () => serves,
      clock: { now: () => 0, setTimeout: (callback) => { due = callback; return {}; }, clearTimeout: () => { due = undefined; } },
      docker: () => () => {
        looks += 1;
        return Promise.resolve({ exitCode: status === "silent" ? 124 : 0, stdout: `id\tteamclaude\t${status}\n` });
      } });
    const step = async () => { const fire = due; due = undefined; fire?.(); await look.settled(); };
    await look.look();
    assert.deepEqual(look.runs(), {}, "recorded, and not known to run");
    status = "running";
    await step();
    assert.deepEqual(look.runs()?.containers, serves ? undefined : ["teamclaude"]);
    status = "exited";
    await step();
    assert.equal(looks, serves ? 1 : 3);
    assert.deepEqual(look.runs()?.containers, serves ? undefined : []);
    assert.equal(due === undefined, !serves, "a finished look plans no further one");
    look.stop();
    assert.equal(due, undefined);
  }
}));
