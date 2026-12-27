import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isFleetRelayUrl, isGatewayKeyNodeId, recordedRolesOf, type RecordedRole } from "@cairn/contract/fleet";
import { errorText, writeFileDurably, type DurableWrite, type DurableWriteOperations } from "./durable-write.ts";

/**
 * How this machine reaches models, as its install last applied it. `pending` means the install has
 * not applied a route yet: either the fleet uses the gateway and this machine has no route
 * (gatewayNodeId names the gateway machine), or a first install has not yet heard the fleet's choice.
 * `recorded` keeps, for each role, the highest number this machine has taken and the machine it was
 * given to. That can differ from the route's machine, so neither is ever read from the other.
 */
export type FleetModeRecord = FleetRoute & Readonly<{ recorded?: readonly RecordedRole[] }>;

export type FleetRoute =
  | Readonly<{ mode: "own-logins" }>
  | Readonly<{ mode: "gateway"; gatewayNodeId: string; relayUrl: string }>
  | Readonly<{ mode: "pending"; gatewayNodeId?: string }>;

export type FleetModeReading =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "invalid"; problem: "unreadable" | "malformed" }>
  | Readonly<{ kind: "record"; record: FleetModeRecord }>;

/** One file per machine, in its connector's state directory, which the install creates and the connector reads. */
export function fleetModeRecordPath(connectorStateRoot: string): string {
  return join(connectorStateRoot, "fleet-mode.json");
}

/** Read fresh at every call. Only a file that is certainly absent reads as absent. */
export function readFleetModeRecord(path: string, read: (target: string) => string = (target) => readFileSync(target, "utf8")): FleetModeReading {
  let text: string;
  try { text = read(path); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "invalid", problem: "unreadable" }; }
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { return { kind: "invalid", problem: "malformed" }; }
  const record = fleetModeRecordOf(value);
  return record === undefined ? { kind: "invalid", problem: "malformed" } : { kind: "record", record };
}

/** The record parsed with the same validators the wire uses; undefined for anything else. */
function fleetModeRecordOf(value: unknown): FleetModeRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { recorded: numbers, ...fields } = value as Record<string, unknown>;
  const recorded = numbers === undefined ? undefined : recordedRolesOf(numbers);
  if (numbers !== undefined && recorded === undefined) return undefined;
  const route = fleetRouteOf(fields);
  return route === undefined || recorded === undefined ? route : { ...route, recorded };
}

function fleetRouteOf(fields: Record<string, unknown>): FleetRoute | undefined {
  const keys = Object.keys(fields).sort().join(",");
  if (fields.mode === "own-logins") return keys === "mode" ? { mode: "own-logins" } : undefined;
  if (fields.mode === "gateway") {
    if (keys !== "gatewayNodeId,mode,relayUrl" || !nodeId(fields.gatewayNodeId) || typeof fields.relayUrl !== "string" || !isFleetRelayUrl(fields.relayUrl)) return undefined;
    return { mode: "gateway", gatewayNodeId: fields.gatewayNodeId, relayUrl: fields.relayUrl };
  }
  if (fields.mode !== "pending") return undefined;
  if (keys === "mode") return { mode: "pending" };
  return keys === "gatewayNodeId,mode" && nodeId(fields.gatewayNodeId) ? { mode: "pending", gatewayNodeId: fields.gatewayNodeId } : undefined;
}

function nodeId(value: unknown): value is string {
  return typeof value === "string" && isGatewayKeyNodeId(value);
}

/** Every writer goes through this, so no written record ever holds a smaller number than the one before. */
export function keepingRecorded<Next extends FleetModeRecord>(record: Next, before: FleetModeReading): Next {
  const taken = record.recorded ?? [];
  const known = before.kind === "record" ? before.record.recorded ?? [] : [];
  const kept = known.filter((one) => !taken.some((next) => next.role === one.role && next.number > one.number));
  const recorded = [...kept, ...taken.filter((next) => !kept.some(({ role }) => role === next.role))];
  return recorded.length === 0 ? record : { ...record, recorded };
}

/** The number this machine has taken for the gateways, with its machine, whatever route it uses now. */
export function knownGateways(reading: FleetModeReading): RecordedRole | undefined {
  return reading.kind === "record" ? reading.record.recorded?.find(({ role }) => role === "gateways") : undefined;
}

/** Refuses a record that would not read back, so an invalid choice never reaches the file. */
export function writeFleetModeRecord(path: string, record: FleetModeRecord, operations?: DurableWriteOperations): DurableWrite {
  if (fleetModeRecordOf(record) === undefined) return { written: false, error: "not a valid fleet mode record" };
  return writeFileDurably(path, `${JSON.stringify(record)}\n`, 0o600, operations);
}

/** Removes the record, so the machine keeps today's behaviour; for a fleet whose host never stated a choice. */
export function removeFleetModeRecord(path: string, remove: (target: string) => void = (target) => { rmSync(target, { force: true }); }): DurableWrite {
  try { remove(path); return { written: true }; }
  catch (error) { return { written: false, error: errorText(error) }; }
}
