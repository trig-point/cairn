import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { LANE_CANARY_FOLDER, LANE_CANARY_NAME, requestSpawnRelay, startOnlyFailure, type StartOnlyReply } from "@cairn/connector";
import { resolveSpawnRelaySocketPath, type CairnConfig } from "@cairn/contract/config";
import { parseSpawnRelayRequest, SPAWN_RELAY_TIMEOUT_MS } from "@cairn/contract/fleet";
import { installProgressClock, installWait, type ProgressContext } from "./install-progress.ts";

export const LANE_CANARY_USAGE = "  cairn lane canary --kind claude|codex --json [--request-id <id>] [--timeout-ms <ms>]";

type CanaryOptions = Readonly<{
  print(line: string): void;
  readConfig(): Promise<CairnConfig>;
  loadRelayIdentity(): Promise<{ credential: { nodeId: string }; key: Buffer }>;
}> & ProgressContext;

function canaryArguments(args: readonly string[]) {
  const { values } = parseArgs({ args: [...args], options: { kind: { type: "string" }, json: { type: "boolean" },
    "request-id": { type: "string" }, "timeout-ms": { type: "string" } } });
  const requestId = values["request-id"] ?? randomUUID();
  const timeoutMs = Number(values["timeout-ms"] ?? SPAWN_RELAY_TIMEOUT_MS);
  const identity = parseSpawnRelayRequest.startOnlyArguments.safeParse({ kind: values.kind, requestId });
  if (!identity.success || values.json !== true || requestId.trim().length === 0
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > SPAWN_RELAY_TIMEOUT_MS) throw new Error("invalid-canary-arguments");
  return { ...identity.data, timeoutMs };
}

export async function runLaneCanaryCommand(args: readonly string[], options: CanaryOptions): Promise<number> {
  let command: ReturnType<typeof canaryArguments>;
  try { command = canaryArguments(args); }
  catch {
    options.print(JSON.stringify(startOnlyFailure("arguments", "invalid-canary-arguments")));
    return 2;
  }
  const { kind, requestId, timeoutMs } = command;
  const name = LANE_CANARY_NAME;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  let workingDirectory: string | undefined;
  let nodeId: string | undefined;
  let stage = "config";
  let result: StartOnlyReply;
  try {
    const { connector } = await options.readConfig();
    if (connector?.paths.spawnRoot === undefined) throw new Error("spawn-root-unavailable");
    workingDirectory = resolve(connector.paths.spawnRoot, LANE_CANARY_FOLDER);
    stage = "relay";
    const { credential, key } = await options.loadRelayIdentity();
    nodeId = credential.nodeId;
    const payload = { relay: 1, startOnly: true, requestId, kind, name, nodeId, workingDirectory, keepOpen: false } as const;
    const reply = await installWait({ ...options, elapsed: true }, "Running canary", installProgressClock,
      () => requestSpawnRelay(resolveSpawnRelaySocketPath(connector.paths.stateRoot), key, payload, () => signal));
    result = reply.outcome !== "start-only" ? startOnlyFailure(stage, "unexpected-canary-reply", "dispatch unconfirmed")
      : timeout.aborted && reply.code === "cancelled" ? { ...reply, code: "canary-timeout" } : reply;
  } catch {
    result = startOnlyFailure(stage, timeout.aborted ? "canary-timeout" : signal.aborted ? "cancelled" : stage === "config" ? "config-unavailable" : "relay-unavailable");
  }
  options.print(JSON.stringify({ name, kind, requestId, workingDirectory, nodeId, ...result }));
  return result.ok && result.closed ? 0 : 1;
}
