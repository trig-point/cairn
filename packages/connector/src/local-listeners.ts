import { resolveCorpusRelaySocketPath, resolveSelfRevokeSocketPath, resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import { join } from "node:path";
import type { FleetConnector } from "./connector.ts";
import { startCorpusRelayListener } from "./corpus-relay/listener.ts";
import { startSelfRevokeListener } from "./self-revoke.ts";
import { loadSpawnRelayKey, startSpawnRelayListener } from "./spawn-relay.ts";
import { readGitHubTokenViaRelay } from "./spawn-relay-client.ts";
import { gitRelayAccess, startGitHubGitRelay, type GitRelayPolicy } from "./github-git-relay.ts";
import { writeGitRelayConfig } from "./github-lane-environment.ts";

export async function startConnectorGitHubRelay(stateRoot: string, pipe: Readonly<{
  access: GitRelayPolicy; readToken: Parameters<typeof startGitHubGitRelay>[1]; failureSignal: AbortSignal;
}> | undefined, onDiagnostic: (message: string, error?: unknown) => void, send?: Parameters<typeof startGitHubGitRelay>[3]) {
  const laneBin = join(stateRoot, "lane-bin");
  let relay: Awaited<ReturnType<typeof startGitHubGitRelay>> | undefined;
  let refusing = false;
  let retirement: Promise<boolean> | undefined;
  const retire = () => {
    refusing = true;
    return retirement ??= writeGitRelayConfig(laneBin, "retired").then(async () => {
      await relay?.close().catch(error => onDiagnostic("GitHub Git relay cleanup failed", error));
      return true;
    }, (error: unknown) => {
      onDiagnostic("GitHub Git config retirement failed", error);
      retirement = undefined;
      return false;
    });
  };
  const onPipeFailure = () => { void retire(); };
  const close = async () => {
    pipe?.failureSignal.removeEventListener("abort", onPipeFailure);
    if (!await retire()) throw new Error("GitHub Git config retirement failed");
  };
  try {
    if (pipe !== undefined && !pipe.failureSignal.aborted) {
      relay = await startGitHubGitRelay(0, pipe.readToken, pipe.access, send, () => refusing);
      await writeGitRelayConfig(laneBin, relay.port);
      if (!pipe.failureSignal.aborted) {
        pipe.failureSignal.addEventListener("abort", onPipeFailure, { once: true });
        return { port: relay.port, close, ready: true };
      }
    }
  } catch (error) {
    onDiagnostic("GitHub Git relay unavailable", error);
  }
  if (await retire()) return undefined;
  return { port: relay?.port, close, ready: false };
}

export async function prepareConnectorLocalListeners(options: Readonly<{
  stateRoot: string;
  credentialPath: string;
  secret: string;
  reviewRuntimeRepository?: string | undefined;
  connector: Pick<FleetConnector, "relayCorpusWrite" | "relayCorpusRead" | "revokeSelf" | "relaySpawn" | "resumeInPane" | "resumeReady" | "gatewaysMoving" | "hostSaysMoving" | "requestGitHubToken" | "readLaneAttempts">
    & Partial<Pick<FleetConnector, "startOnlyReady" | "agentRestarts">>;
  checkSpawnReadiness?: FleetConnector["checkSpawnReadiness"];
  onDiagnostic(message: string, error?: unknown): void;
  onWindowsGitHubFailure?(): void;
}>) {
  const { stateRoot, connector, onDiagnostic } = options;
  // Other listeners narrow the root permissions, so inspect the original root first.
  const spawnKey = await loadSpawnRelayKey(options.credentialPath, stateRoot).catch((error: unknown) => {
    onDiagnostic("Spawn relay unavailable", error);
    return undefined;
  });
  return async () => {
    const corpusRelaySocketPath = resolveCorpusRelaySocketPath(stateRoot);
    const corpusRelayListener = await startCorpusRelayListener({
      socketPath: corpusRelaySocketPath,
      relay: request => connector.relayCorpusWrite(request),
      readRelay: request => connector.relayCorpusRead(request),
      onDiagnostic,
    }).catch((error: unknown) => {
      onDiagnostic(`the corpus relay socket at ${corpusRelaySocketPath} did not start; corpus writes from this machine will be refused`, error);
      return undefined;
    });
    const selfRevokeListener = await startSelfRevokeListener(
      resolveSelfRevokeSocketPath(stateRoot), options.secret, request => connector.revokeSelf(request),
    ).catch((error: unknown) => {
      onDiagnostic("Self-revocation socket unavailable", error);
      return undefined;
    });
    const socketPath = resolveSpawnRelaySocketPath(stateRoot);
    const windows = process.platform === "win32";
    const pipeStopped = new AbortController();
    const spawnRelayListener = spawnKey === undefined ? undefined : await startSpawnRelayListener({
      socketPath, key: spawnKey, relay: request => connector.relaySpawn(request),
      resumeInPane: target => connector.resumeInPane(target),
      resumeReady: () => connector.resumeReady(),
      gatewaysMoving: () => connector.gatewaysMoving(),
      hostSaysMoving: () => connector.hostSaysMoving(),
      agentRestarts: async () => await connector.agentRestarts?.() ?? { state: "off" },
      startOnlyReady: () => connector.startOnlyReady?.() ?? "start-only-unsupported",
      ...(options.checkSpawnReadiness === undefined ? {} : { checkSpawnReadiness: options.checkSpawnReadiness }),
      readGitHubToken: (owner, signal, reportLinkDown) => connector.requestGitHubToken(owner, signal, reportLinkDown),
      readLaneAttempts: (after, signal) => connector.readLaneAttempts(after, signal),
      ...(windows ? { privateWindowsPipe: { onFailure: () => {
        pipeStopped.abort();
        options.onWindowsGitHubFailure?.();
        onDiagnostic("Spawn relay pipe stopped");
      } } } : {}),
    }).catch((error: unknown) => { onDiagnostic("Spawn relay unavailable", error); return undefined; });
    const githubGit = spawnRelayListener === undefined || spawnKey === undefined ? undefined : {
      failureSignal: pipeStopped.signal,
      access: { ...gitRelayAccess(spawnKey), ...(options.reviewRuntimeRepository === undefined ? {}
        : { reviewRuntimeRepository: options.reviewRuntimeRepository }) },
      readToken: (owner: string, signal: AbortSignal) => readGitHubTokenViaRelay(socketPath, spawnKey, owner, signal),
    };
    return { corpusRelayListener, selfRevokeListener, spawnRelayListener, githubGit };
  };
}
