#!/usr/bin/env node
/**
 * Live check of the connector's gateway route (CAI-2410): one Claude Code request and one Codex
 * request over WebSocket, each launched exactly as a spawn would be, through this machine's client
 * ports and the relay to the gateway machine's balancers. Run it on a fleet machine other than the
 * gateway machine, while that machine's connector holds its pool:
 *
 *   node packages/connector/smoke/model-gateway.mts --relay-url wss://<relay hostname> \
 *     --credential <this machine's credential file> --client-key <gateway client key file> \
 *     --teamclaude-ca <TeamClaude CA pem> [--claude-bin <real claude binary>] [--pnpm-install <project dir>]
 *
 * Or on one machine against its own balancers, with an in-process relay and pool standing in for
 * the host and the gateway machine's connector:
 *
 *   ... --local-relay claude=<TeamClaude port>,codex=<codex-lb port> --client-key <file> --teamclaude-ca <pem>
 *
 * `--local-relay echo` serves both balancers from in-process echo servers instead. With the stand-in
 * agent (`--claude-bin smoke/fake-agent.mts --codex-bin smoke/fake-agent.mts`) that proves the smoke
 * itself end to end with no account: the agent builds its request from the launch line alone.
 *
 * Every proxy and CA variable is removed from the agents' environment, so the route alone carries
 * them. On the Mac, pass --claude-bin with the real binary, because the claude shim exports its own.
 * Expected output, then exit 0 (stream counts vary):
 *   claude: GATEWAY-SMOKE-OK through the relay (3 streams)
 *   codex: GATEWAY-SMOKE-OK through the relay (2 streams, 1 WebSocket upgrade)
 *   pnpm install: 41 relay streams          (only with --pnpm-install)
 *   PASS
 * Then confirm in the TeamClaude and codex-lb dashboards that both requests are attributed to this
 * machine's client key. No key, header value or environment value is printed.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMachineCredential } from "@cairn/contract/fleet";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { RegistryFollower, startModelRelay, systemClock } from "@cairn/model-relay";
import { GatewayClientPorts } from "../src/model-gateway/client-ports.ts";
import { GatewayStreamPool } from "../src/model-gateway/gateway-pool.ts";
import { GatewayLaunchRoute } from "../src/model-gateway/launch-route.ts";
import { answering } from "../test/support/answering-balancer.mts";


const REPLY = "GATEWAY-SMOKE-OK";
const PROMPT = `Reply exactly ${REPLY}`;
const SCRUBBED = [
  "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy", "NO_PROXY", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY", "OPENAI_BASE_URL", "TC_ACCT",
];

function argumentAfter(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

function required(flag: string): string {
  const value = argumentAfter(flag);
  if (value === undefined) throw new Error(`missing ${flag}`);
  return value;
}

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("listener has no port");
  return address.port;
}

type Tap = { port: number; streams: number; upgrades: number; server: Server };

/** Counts connections in front of a client port and notes which open with a WebSocket upgrade. */
async function tap(targetPort: number): Promise<Tap> {
  const record: Tap = { port: 0, streams: 0, upgrades: 0, server: createServer({ allowHalfOpen: true }) };
  record.server.on("connection", (inbound: Socket) => {
    record.streams += 1;
    const outbound = connect({ host: "127.0.0.1", port: targetPort, allowHalfOpen: true });
    inbound.once("data", (first: Buffer) => {
      const head = first.subarray(0, first.indexOf("\r\n\r\n") === -1 ? first.byteLength : first.indexOf("\r\n\r\n")).toString("latin1");
      if (head.startsWith("GET ") && /\r\nupgrade:\s*websocket/iu.test(head)) record.upgrades += 1;
    });
    inbound.pipe(outbound);
    outbound.pipe(inbound);
    inbound.on("error", () => outbound.destroy());
    outbound.on("error", () => inbound.destroy());
  });
  record.port = await listen(record.server);
  return record;
}

async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

type Relay = Readonly<{ relayUrl: string; secret: string; stop(): Promise<void> }>;

/** The host's relay and the gateway machine's pool, in this process, serving this machine's balancers. */
async function localRelay(spec: string): Promise<Relay> {
  const echoes = spec === "echo" ? [await echoBalancer(), await echoBalancer()] : [];
  const [claudeEcho, codexEcho] = echoes;
  const balancerPorts = claudeEcho !== undefined && codexEcho !== undefined ? { claude: claudeEcho.port, codex: codexEcho.port } : Object.fromEntries(spec.split(",").map((pair) => {
    const [name, port] = pair.split("=");
    if ((name !== "claude" && name !== "codex") || !Number.isInteger(Number(port))) throw new Error(`bad --local-relay entry ${pair}`);
    return [name, Number(port)];
  })) as Partial<Record<"claude" | "codex", number>>;
  const gatewaySecret = `gateway-${crypto.randomUUID()}`;
  const memberSecret = `member-${crypto.randomUUID()}`;
  const snapshot = {
    generation: 1,
    admitted: [
      { nodeId: "smoke-gateway", secretHash: machineSecretHash(gatewaySecret), credentialGeneration: 1 },
      { nodeId: "smoke-member", secretHash: machineSecretHash(memberSecret), credentialGeneration: 1 },
    ],
    revokedHashes: [],
  };
  const follower = new RegistryFollower({ statePath: "/unused", clock: systemClock, read: () => Promise.resolve({ kind: "present", snapshot }) });
  await follower.start();
  const relay = await startModelRelay({
    settings: {
      bindHost: "127.0.0.1", port: 0, gatewayNodeId: "smoke-gateway", balancers: ["claude", "codex"],
      poolTarget: 4, maxPoolSockets: 16, maxStreamsPerMachine: 32, maxStreams: 128,
    },
    authority: follower,
  });
  const relayUrl = `ws://127.0.0.1:${relay.port}`;
  const pool = new GatewayStreamPool({ relayUrl, secret: gatewaySecret, ports: balancerPorts, clock: systemClock });
  pool.start();
  while (relay.counts().idlePool < 4) await new Promise((resolve) => setImmediate(resolve));
  return {
    relayUrl,
    secret: memberSecret,
    stop: async () => {
      await pool.stop();
      follower.stop();
      await relay.close();
      for (const echo of echoes) echo.server.close();
    },
  };
}

/** A balancer stand-in that answers admission like a real one, then echoes every byte and half-closes after its client does. */
async function echoBalancer(): Promise<Readonly<{ port: number; server: Server }>> {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => undefined);
    answering((admitted) => admitted.pipe(admitted))(socket);
  });
  return { port: await listen(server), server };
}

function agentEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  for (const name of SCRUBBED) delete environment[name];
  return environment;
}

/** Async, because this process serves the very listeners the child connects to. */
async function run(command: string, args: readonly string[], environment: NodeJS.ProcessEnv, cwd?: string): Promise<Readonly<{ status: number | null; stdout: string }>> {
  const child = spawn(command, args, { env: environment, stdio: ["ignore", "pipe", "pipe"], ...(cwd === undefined ? {} : { cwd }), windowsHide: true });
  const stdout: Buffer[] = [];
  child.stdout.on("data", (bytes: Buffer) => stdout.push(bytes));
  child.stderr.resume();
  const timer = setTimeout(() => child.kill(), Number(argumentAfter("--agent-timeout-seconds") ?? "300") * 1000);
  const [status] = (await new Promise<[number | null]>((settle) => {
    child.once("error", () => settle([null]));
    child.once("close", (code: number | null) => settle([code]));
  }));
  clearTimeout(timer);
  return { status, stdout: Buffer.concat(stdout).toString("utf8") };
}

const clientKey = required("--client-key");
const teamclaudeCa = required("--teamclaude-ca");
const localSpec = argumentAfter("--local-relay");
const relay: Relay = localSpec !== undefined
  ? await localRelay(localSpec)
  : {
      relayUrl: required("--relay-url"),
      secret: parseMachineCredential(JSON.parse(readFileSync(required("--credential"), "utf8")) as unknown).secret,
      stop: () => Promise.resolve(),
    };
const clientPorts = { claude: await freePort(), codex: await freePort() };
const client = new GatewayClientPorts({
  relayUrl: relay.relayUrl,
  secret: relay.secret,
  ports: clientPorts,
  clock: systemClock,
  onRefusal: (balancer, refusal) => console.log(`${balancer} stream refused: ${refusal.reason} (${refusal.status})`),
});
await client.start();
const taps = { claude: await tap(clientPorts.claude), codex: await tap(clientPorts.codex) };
const scratch = mkdtempSync(join(tmpdir(), "cairn-gateway-smoke-"));
const route = new GatewayLaunchRoute({
  ports: { claude: taps.claude.port, codex: taps.codex.port },
  clientKeyPath: clientKey,
  claudeCaCertPath: teamclaudeCa,
  routeDirectory: join(scratch, "gateway-routes"),
});
let failed = false;
try {
  const claudeRoute = await route.launchArgs(null, "claude", "smoke:claude");
  if (!claudeRoute.accepted) throw new Error(claudeRoute.reason);
  const claude = await run(argumentAfter("--claude-bin") ?? "claude", [...claudeRoute.flags, "-p", PROMPT], agentEnvironment());
  const claudeOk = claude.status === 0 && claude.stdout.includes(REPLY) && taps.claude.streams > 0;
  console.log(claudeOk
    ? `claude: ${REPLY} through the relay (${taps.claude.streams} streams)`
    : `claude: FAILED, exit ${String(claude.status)}, ${taps.claude.streams} streams`);
  failed ||= !claudeOk;

  const codexRoute = await route.launchArgs(null, "codex", "smoke:codex");
  if (!codexRoute.accepted) throw new Error(codexRoute.reason);
  const codex = await run(argumentAfter("--codex-bin") ?? "codex", ["exec", "--skip-git-repo-check", ...codexRoute.flags, PROMPT], agentEnvironment());
  const codexOk = codex.status === 0 && codex.stdout.includes(REPLY) && taps.codex.upgrades > 0;
  console.log(codexOk
    ? `codex: ${REPLY} through the relay (${taps.codex.streams} streams, ${taps.codex.upgrades} WebSocket upgrade)`
    : `codex: FAILED, exit ${String(codex.status)}, ${taps.codex.streams} streams, ${taps.codex.upgrades} WebSocket upgrades`);
  failed ||= !codexOk;

  const pnpmProject = argumentAfter("--pnpm-install");
  if (pnpmProject !== undefined) {
    const settings = JSON.parse(readFileSync(claudeRoute.flags[1] ?? "", "utf8")) as { env: Record<string, string> };
    const before = taps.claude.streams;
    const pnpm = await run("pnpm", ["install", "--force", "--store-dir", join(scratch, "pnpm-store")], { ...agentEnvironment(), ...settings.env }, pnpmProject);
    console.log(`pnpm install: ${taps.claude.streams - before} relay streams${pnpm.status === 0 ? "" : `, exit ${String(pnpm.status)}`}`);
  }
} finally {
  await client.stop();
  for (const record of Object.values(taps)) record.server.close();
  await relay.stop();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(failed ? "FAIL" : "PASS");
process.exitCode = failed ? 1 : 0;
