import { randomUUID } from "node:crypto";
import { removeThrowaway, type GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { answersOnLoopback, isSshDocker, PROBE_PORT, probeArguments } from "./gateway-port-probe.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import type { AdmissionClock } from "./admission-probe.ts";

/** The whole check: the container's start, its port and the provider's answer. */
export const NETWORK_CHECK_MILLISECONDS = 20_000;
const PROVIDER = "api.anthropic.com";
// The timer ends the probe of a run that was killed.
const SERVE_SCRIPT = `require("node:net").createServer((socket) => socket.on("error", () => {}).end(process.argv[1])).listen(${PROBE_PORT});
setTimeout(() => process.exit(0), ${2 * NETWORK_CHECK_MILLISECONDS});`;
/** Exit code of the request script, which tells the container's own report from a failed Docker call. */
const UNREACHED = 2;
// Any HTTP answer will do: no key. Half the check's time, so a dead connection reports itself.
const REACH_SCRIPT = `fetch("https://${PROVIDER}", { redirect: "manual", signal: AbortSignal.timeout(${NETWORK_CHECK_MILLISECONDS / 2}) }).then(() => process.exit(0), (error) => { process.stderr.write(String(error.cause?.code ?? error.message)); process.exit(${UNREACHED}); });`;

type NetworkCheck = Readonly<{
  adapter: ModelGatewayDockerAdapter;
  /** Removes the probe; unlike `adapter`, it goes on after the operator stopped the run. */
  cleanup: ModelGatewayDockerAdapter;
  /** Must hold node. */
  image: string;
  clock: AdmissionClock;
  /** Throws once the operator stopped the run. */
  stopped: () => void;
}>;

const refused = (what: string, detail: string | undefined, next: string) =>
  `${what}${detail ? ` (${detail})` : ""}; nothing changed.\n${next}, then run: cairn model-gateway update`;

/** Starts one more container on the gateways' network and answers why it has none, or nothing. */
export async function newContainerNetworkProblem({ adapter, cleanup, image, clock, stopped }: NetworkCheck, leftovers: GatewayMoveRefusal[]): Promise<string | undefined> {
  const name = `cairn-network-probe-${randomUUID()}`;
  const nonce = randomUUID();
  const limit = new AbortController();
  const end = clock.now() + NETWORK_CHECK_MILLISECONDS;
  const cancel = clock.schedule(() => limit.abort(), NETWORK_CHECK_MILLISECONDS);
  const late = `no answer in ${NETWORK_CHECK_MILLISECONDS / 1000} seconds`;
  let detail: string | undefined;
  let exitCode: number | undefined;
  let tried = false;
  const run = async (argumentsList: readonly string[]) => {
    let failure: string;
    try {
      const result = await adapter.run(argumentsList, "capture", limit.signal);
      stopped();
      exitCode = result.exitCode;
      if (result.exitCode === 0) return result.stdout;
      failure = result.stderr ?? "";
    } catch (error) {
      stopped();
      failure = error instanceof Error ? error.message : String(error);
    }
    detail = limit.signal.aborted ? late : failure.split("\n").map((line) => line.trim()).find((line) => line !== "");
    return undefined;
  };
  const silentPort = () => refused("A new container's port gave nothing", detail ?? (limit.signal.aborted ? late : undefined), "Restart Docker");
  try {
    if (await run(["info", "--format", "{{.ID}}"]) === undefined) return refused("Docker doesn't answer", detail, "Start Docker");
    tried = true;
    if (await run(probeArguments(name, `127.0.0.1::${PROBE_PORT}`, "node", image, ["-e", SERVE_SCRIPT, nonce], ["--network", "bridge"])) === undefined) {
      return refused("Docker couldn't start a new container", detail, "Restart Docker");
    }
    if (!isSshDocker(adapter)) {
      const port = Number(/^127\.0\.0\.1:(\d+)$/mu.exec(await run(["port", name, `${PROBE_PORT}/tcp`]) ?? "")?.[1]);
      // A Ctrl+C during a wait must not let the next read go on to the request.
      const polling = { now: () => clock.now(), wait: async (milliseconds: number) => { await clock.wait(milliseconds, limit.signal); stopped(); } };
      if (!port || !await answersOnLoopback(port, nonce, polling, end, stopped)) return silentPort();
    }
    if (await run(["exec", name, "node", "-e", REACH_SCRIPT]) === undefined) {
      if (exitCode === UNREACHED && !limit.signal.aborted) return refused(`A new container can't reach ${PROVIDER}`, detail, "Check the Docker machine's internet connection");
      return refused(limit.signal.aborted ? "Docker stopped answering" : "Docker couldn't run the check in the new container", detail, "Restart Docker");
    }
    return undefined;
  } finally {
    cancel();
    if (tried) await removeThrowaway(cleanup, ["rm", "--force", "--volumes", name], `container ${name}`, leftovers, clock, NETWORK_CHECK_MILLISECONDS);
  }
}
