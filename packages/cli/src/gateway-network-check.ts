import { randomUUID } from "node:crypto";
import { removeThrowaway, type GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { answersOnLoopback, PROBE_PORT, probeArguments } from "./gateway-port-probe.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import type { AdmissionClock } from "./admission-probe.ts";

/** The whole check: the container's start, its port and the provider's answer. */
export const NETWORK_CHECK_MILLISECONDS = 20_000;
const PROVIDER = "api.anthropic.com";
// The timer ends the probe of a run that was killed.
const SERVE_SCRIPT = `require("node:net").createServer((socket) => socket.on("error", () => {}).end(process.argv[1])).listen(${PROBE_PORT});
setTimeout(() => process.exit(0), ${2 * NETWORK_CHECK_MILLISECONDS});`;
// Any HTTP answer will do: the request carries no key.
const REACH_SCRIPT = `fetch("https://${PROVIDER}", { redirect: "manual", signal: AbortSignal.timeout(${NETWORK_CHECK_MILLISECONDS}) }).then(() => process.exit(0), () => process.exit(2));`;

type NetworkCheck = Readonly<{
  adapter: ModelGatewayDockerAdapter;
  /** Must hold node. */
  image: string;
  clock: AdmissionClock;
  /** Throws once the operator stopped the run. */
  stopped: () => void;
}>;

/** Starts one more container on the gateways' network and answers why it has none, or nothing. */
export async function newContainerNetworkProblem({ adapter, image, clock, stopped }: NetworkCheck, leftovers: GatewayMoveRefusal[]): Promise<string | undefined> {
  const noNetwork = "Docker can't give a new container a network; nothing changed.";
  const name = `cairn-network-probe-${randomUUID()}`;
  const nonce = randomUUID();
  const limit = new AbortController();
  const end = clock.now() + NETWORK_CHECK_MILLISECONDS;
  const cancel = clock.schedule(() => limit.abort(), NETWORK_CHECK_MILLISECONDS);
  const run = async (argumentsList: readonly string[]) => {
    const result = await adapter.run(argumentsList, "capture", limit.signal).catch(() => undefined);
    stopped();
    return result?.exitCode === 0 ? result.stdout : undefined;
  };
  try {
    if (await run(probeArguments(name, `127.0.0.1::${PROBE_PORT}`, "node", image, ["-e", SERVE_SCRIPT, nonce], ["--network", "bridge"])) === undefined) return noNetwork;
    const port = Number(/^127\.0\.0\.1:(\d+)$/mu.exec(await run(["port", name, `${PROBE_PORT}/tcp`]) ?? "")?.[1]);
    const polling = { now: () => clock.now(), wait: (milliseconds: number) => clock.wait(milliseconds, limit.signal) };
    if (!port || !await answersOnLoopback(port, nonce, polling, end, stopped)) return noNetwork;
    if (await run(["exec", name, "node", "-e", REACH_SCRIPT]) === undefined) return `A new container can't reach ${PROVIDER}; nothing changed.`;
    return undefined;
  } finally {
    cancel();
    await removeThrowaway(adapter, ["rm", "--force", "--volumes", name], `container ${name}`, leftovers);
  }
}
