import assert from "node:assert/strict";
import test from "node:test";
import { configSchema } from "@cairn/contract/config";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createLaunchdServiceManager, serviceName, type ServiceManager } from "@cairn/host-service";
import { memberGatewayBlock } from "../src/fleet-model-gateway.ts";
import { requiredHostServices } from "../src/host-install-services.ts";
import { planService } from "../src/host-install-record.ts";
import { planMemberServices } from "../src/member-install-services.ts";
import { fixtureCliResolver, fixtureNodeProgram } from "./host-install-fixture.mts";
import { memberFixture, memberRequest } from "./member-install-fixture.mts";

for (const mode of [undefined, "client", "gateway"] as const) {
  void test(`host and member service plans require docker only for gateway mode (${String(mode)})`, async () => {
    const member = await memberFixture("darwin");
    try {
      const domain = ["example", "test"].join(".");
      const input = buildHostInstallConfig({
        nodeId: memberRequest.nodeId!, browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
        tunnelName: "cairn", reviewResearchHostNodeId: "research-node", environment: member.context.environment,
        repositoryRoot: member.context.repositoryRoot, nodeProgram: fixtureNodeProgram, connectorLabel: "cairn.connector",
      });
      if (mode !== undefined) input.connector!.modelGateway = memberGatewayBlock(mode === "gateway"
        ? { kind: "gateway-machine", balancers: ["claude", "codex"], relayUrl: `wss://relay.${domain}` }
        : { kind: "client", balancers: ["claude", "codex"], relayUrl: `wss://relay.${domain}`, gatewayNodeId: "other-node", claudeCa: "" }, member.paths.cairnState)!;
      const config = configSchema.parse(input);
      const text = JSON.stringify(input);
      const problems: string[] = [];
      const hostPaths = resolveHostInstallPaths(member.context.environment, memberRequest.nodeId!);
      const hostServices = await requiredHostServices(config, text, undefined, hostPaths,
        { ...member.context, nodeProgram: fixtureNodeProgram, resolveCli: fixtureCliResolver, servicePrefix: "cairn.", releaseDigest: () => "fixture-release" }, "cloudflared", "herdr", problems, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null });
      const memberPlans = await planMemberServices(input, member.paths,
        { ...member.context, nodeProgram: fixtureNodeProgram, resolveCli: fixtureCliResolver, servicePrefix: "cairn.", manager: member.launchctl.manager }, member.launchctl.manager,
        { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null }, "/opt/herdr/herdr", false, problems);
      assert.deepEqual(problems, []);
      assert.equal(memberPlans.length, 2);
      for (const spec of [...hostServices.map((entry) => entry.spec), ...memberPlans.map((plan) => plan.spec)]) {
        assert.equal(spec.agentCommands.includes("docker"), mode === "gateway" && serviceName(spec.target) === "cairn.connector", serviceName(spec.target));
      }
    } finally {
      await member.close();
    }
  });
}

void test("service planning preserves the missing-docker refusal for the installer", async () => {
  const rendering = createLaunchdServiceManager({ platform: "darwin", resolveAgentCli: (command) => Promise.resolve({ found: false, command, detail: "not found" }) });
  const manager: ServiceManager = { ...rendering, inspect: () => Promise.reject(new Error("unresolved docker must refuse before inspection")) };
  const problems: string[] = [];
  const plan = await planService(manager, {
    target: { kind: "launchd", label: "cairn.connector" }, program: fixtureNodeProgram, arguments: [], workingDirectory: "/tmp",
    environment: {}, agentCommands: ["docker"], run: { kind: "always" },
  }, "fixture-digest", { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null }, false, problems);
  assert.equal(plan, undefined);
  assert.deepEqual(problems, ["Could not resolve docker"]);
});
