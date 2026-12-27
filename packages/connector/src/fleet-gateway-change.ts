import { readFile } from "node:fs/promises";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { nodeConfigWriteOperations, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { isFleetRelayUrl, isGatewayKeyNodeId, recordedRolesOf } from "@cairn/contract/fleet";
import { errorText, writeFileDurably, type DurableWrite } from "./durable-write.ts";
import { keepingRecorded, knownGateways, readFleetModeRecord, writeFleetModeRecord, type FleetModeReading, type FleetModeRecord } from "./fleet-mode-record.ts";
import { readGatewayCaFile, writeGatewayCaFile } from "./gateway-ca.ts";
import type { WindowsPrivacy } from "./model-gateway/windows-privacy.ts";

type GatewayRecord = Extract<FleetModeRecord, { mode: "gateway" }>;

/** The whole state a member has accepted: its fleet mode record, and the gateway machine's CA when its Claude route needs one. */
export type FleetGatewayChange = Readonly<{ record: GatewayRecord; claudeCa?: string }>;

export type FleetGatewayPlaces = Readonly<{
  recordPath: string;
  /** This machine's configured route; undefined when its install wrote none. */
  route: Readonly<{ mode: string; claude?: Readonly<{ caCertPath: string }> | undefined }> | undefined;
  /** The answers `cairn setup` saved; undefined where nothing may write them. */
  answersPath: string | undefined;
  onDiagnostic: (message: string) => void;
  windowsPrivacy?: Pick<WindowsPrivacy, "writePrivateFile"> | undefined;
}>;

/** The gateway CA file this machine may write. The gateway machine's own file is TeamClaude's, which nothing here may write. */
export function followedCaPath(route: FleetGatewayPlaces["route"]): string | undefined {
  return route?.mode === "client" ? route.claude?.caCertPath : undefined;
}

type Step = () => void | Promise<void>;

/** Holds a change while its files are being written; an install that writes the record removes it. */
export function fleetGatewayChangePath(recordPath: string): string {
  return join(dirname(recordPath), "fleet-gateway-change.json");
}

/**
 * The writes that bring this machine to the accepted state, only for the parts that differ from it.
 * The change file is first and holds everything, so a stop after any write is finished by
 * finishFleetGatewayChange. The record is last: it is what counts. Empty when no part differs.
 */
export async function fleetGatewayChangeSteps(change: FleetGatewayChange, places: FleetGatewayPlaces): Promise<readonly Step[]> {
  const { record, claudeCa } = change;
  const { recordPath } = places;
  const caPath = followedCaPath(places.route);
  const differing: Step[] = [];
  const answers = await changedAnswers(record.gatewayNodeId, places);
  if (answers !== undefined) differing.push(answers);
  if (caPath !== undefined && claudeCa !== undefined) {
    const stored = { bundle: claudeCa, gatewayNodeId: record.gatewayNodeId };
    if (!isDeepStrictEqual(readGatewayCaFile(caPath), stored)) differing.push(() => { saved(writeGatewayCaFile(caPath, stored)); });
  }
  const reading = readFleetModeRecord(recordPath);
  if (reading.kind !== "record" || !isDeepStrictEqual(reading.record, record)) differing.push(() => { saved(writeFleetModeRecord(recordPath, record)); });
  if (differing.length === 0) return [];
  return [() => { saved(writeFileDurably(fleetGatewayChangePath(recordPath), `${JSON.stringify(change)}\n`, 0o600)); }, ...differing];
}

/** Whether anything had to be written. Throws when a part could not be saved; the change file then stays for the next start. */
export async function applyFleetGatewayChange(change: FleetGatewayChange, places: FleetGatewayPlaces): Promise<boolean> {
  const steps = await fleetGatewayChangeSteps(change, places);
  for (const step of steps) await step();
  // Every part is in place by now, so a file that stays behind only makes the next start compare again.
  try { rmSync(fleetGatewayChangePath(places.recordPath), { force: true }); }
  catch (error) { places.onDiagnostic(`model gateway: the finished change of the gateway machine could not be removed (${errorText(error)})`); }
  return steps.length > 0;
}

/**
 * Runs before the connector reads its record: finishes a change that stopped halfway, unless an
 * install has since taken over, and otherwise brings the answers back to the record's machine. A
 * wrong certificate without a change file waits for the host's next greeting, which carries it.
 */
export async function finishFleetGatewayChange(places: FleetGatewayPlaces): Promise<void> {
  const { onDiagnostic, recordPath } = places;
  try {
    const reading = readFleetModeRecord(recordPath);
    const unfinished = unfinishedChange(places);
    if (unfinished !== undefined && !installTookOver(reading, unfinished.record)) {
      await applyFleetGatewayChange(unfinished, places);
      onDiagnostic(`model gateway: finished the change to ${unfinished.record.gatewayNodeId}`);
      return;
    }
    if (unfinished !== undefined) onDiagnostic("model gateway: dropped an unfinished change of the gateway machine");
    rmSync(fleetGatewayChangePath(recordPath), { force: true });
    if (reading.kind !== "record" || reading.record.mode !== "gateway" || knownGateways(reading)?.machine !== reading.record.gatewayNodeId) return;
    if (await applyFleetGatewayChange({ record: reading.record }, places)) onDiagnostic(`model gateway: the setup answers name ${reading.record.gatewayNodeId} again`);
  } catch (error) {
    onDiagnostic(`model gateway: the change of the gateway machine could not be finished (${errorText(error)})`);
  }
}

/**
 * How an install or a handoff writes its record. Its route wins over a change this machine was still
 * following, so that change goes first: a stop in between leaves the old record, never the old change.
 */
export function installFleetModeRecord(recordPath: string, record: FleetModeRecord): DurableWrite {
  try { rmSync(fleetGatewayChangePath(recordPath), { force: true }); }
  catch (error) { return { written: false, error: errorText(error) }; }
  const current = readFleetModeRecord(recordPath);
  const next = keepingRecorded(record, current);
  return current.kind === "record" && isDeepStrictEqual(current.record, next) ? { written: true } : writeFleetModeRecord(recordPath, next);
}

/** An equal number with another route is an install's too: a follower only ever writes the change's own route. */
function installTookOver(reading: FleetModeReading, next: GatewayRecord): boolean {
  if (reading.kind !== "record" || reading.record.mode !== "gateway") return true;
  const { record } = reading;
  const known = knownGateways(reading)?.number ?? 0;
  const changed = knownGateways({ kind: "record", record: next })?.number ?? 0;
  return known > changed || known === changed && (record.gatewayNodeId !== next.gatewayNodeId || record.relayUrl !== next.relayUrl);
}

function unfinishedChange({ recordPath, onDiagnostic }: FleetGatewayPlaces): FleetGatewayChange | undefined {
  let text: string;
  try { text = readFileSync(fleetGatewayChangePath(recordPath), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const change = changeOf(text);
  if (change === undefined) onDiagnostic("model gateway: the saved change of the gateway machine is damaged and was dropped");
  return change;
}

function changeOf(text: string): FleetGatewayChange | undefined {
  let value: { record?: Partial<GatewayRecord>; claudeCa?: unknown } | null;
  try { value = JSON.parse(text) as typeof value; }
  catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const { mode, gatewayNodeId, relayUrl, recorded: numbers } = value?.record ?? {};
  const recorded = recordedRolesOf(numbers);
  if (mode !== "gateway" || typeof gatewayNodeId !== "string" || !isGatewayKeyNodeId(gatewayNodeId)
    || typeof relayUrl !== "string" || !isFleetRelayUrl(relayUrl) || recorded === undefined) return undefined;
  const claudeCa = value?.claudeCa;
  return { record: { mode, gatewayNodeId, relayUrl, recorded }, ...(typeof claudeCa === "string" ? { claudeCa } : {}) };
}

/** The write that names the gateway machine in the saved answers; undefined when they already do, or a machine has none. */
async function changedAnswers(gatewayNodeId: string, { answersPath: path, onDiagnostic, windowsPrivacy }: FleetGatewayPlaces): Promise<Step | undefined> {
  if (path === undefined) return undefined;
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let answers: { destination?: { modelGatewayMachine?: unknown } } | null;
  // Setup refuses a damaged answers file by itself, so it must not keep this machine from its models.
  try { answers = JSON.parse(text) as typeof answers; }
  catch (error) {
    onDiagnostic(`model gateway: ${path} is damaged and keeps the old gateway machine (${errorText(error)})`);
    return undefined;
  }
  const named = answers?.destination?.modelGatewayMachine;
  if (typeof named !== "string" || named === gatewayNodeId) return undefined;
  const next = { ...answers, destination: { ...answers?.destination, modelGatewayMachine: gatewayNodeId } };
  return () => writeConfigFileAtomically(path, `${JSON.stringify(next, null, 2)}\n`, { replaceExisting: true },
    windowsPrivacy === undefined ? undefined : { ...nodeConfigWriteOperations, writeNewFile: async (target, contents) => {
      if (!await windowsPrivacy.writePrivateFile(target, contents)) throw new Error(`${target} could not be made private`);
    } });
}

function saved(write: DurableWrite): void {
  if (!write.written) throw new Error(write.error);
}
