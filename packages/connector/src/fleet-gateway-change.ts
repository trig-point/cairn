import { readFile } from "node:fs/promises";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { nodeConfigWriteOperations, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { isFleetRelayUrl, isGatewayKeyNodeId, roleNumbersOf } from "@cairn/contract/fleet";
import { errorText, writeFileDurably, type DurableWrite } from "./durable-write.ts";
import { readFleetModeRecord, writeFleetModeRecord, type FleetModeRecord } from "./fleet-mode-record.ts";
import { writeGatewayCaFile } from "./gateway-ca.ts";
import type { WindowsPrivacy } from "./model-gateway/windows-privacy.ts";

type GatewayRecord = Extract<FleetModeRecord, { mode: "gateway" }>;

/** The whole state a member moves to: its next fleet mode record, and the new machine's CA when its Claude route needs one. */
export type FleetGatewayChange = Readonly<{ record: GatewayRecord; claudeCa?: string }>;

export type FleetGatewayPlaces = Readonly<{
  recordPath: string;
  /** Where this machine's Claude route reads the gateway CA; undefined without a Claude route. */
  caPath: string | undefined;
  /** The answers `cairn setup` saved; undefined where nothing may write them. */
  answersPath: string | undefined;
  onDiagnostic: (message: string) => void;
  windowsPrivacy?: Pick<WindowsPrivacy, "writePrivateFile"> | undefined;
}>;

const changePath = (recordPath: string): string => join(dirname(recordPath), "fleet-gateway-change.json");

/**
 * The writes of one change, in order. The change file is first and holds everything, so a stop
 * after any of them is finished by finishFleetGatewayChange. The record is last: it is what counts.
 */
export function fleetGatewayChangeSteps(change: FleetGatewayChange, places: FleetGatewayPlaces): ReadonlyArray<() => void | Promise<void>> {
  const { record, claudeCa } = change;
  const { recordPath, caPath, answersPath } = places;
  return [
    () => { saved(writeFileDurably(changePath(recordPath), `${JSON.stringify(change)}\n`, 0o600)); },
    () => answersPath === undefined ? undefined : saveAnswers(answersPath, record.gatewayNodeId, places),
    () => { if (caPath !== undefined && claudeCa !== undefined) saved(writeGatewayCaFile(caPath, { bundle: claudeCa, gatewayNodeId: record.gatewayNodeId })); },
    () => { saved(writeFleetModeRecord(recordPath, record)); },
    () => { rmSync(changePath(recordPath), { force: true }); },
  ];
}

export async function applyFleetGatewayChange(change: FleetGatewayChange, places: FleetGatewayPlaces): Promise<void> {
  for (const step of fleetGatewayChangeSteps(change, places)) await step();
}

/** Runs before the connector reads its record: finishes a change that stopped halfway, unless an install has since taken over. */
export async function finishFleetGatewayChange(places: FleetGatewayPlaces): Promise<void> {
  const { onDiagnostic } = places;
  const path = changePath(places.recordPath);
  try {
    let text: string;
    try { text = readFileSync(path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const change = changeOf(text, onDiagnostic);
    const reading = readFleetModeRecord(places.recordPath);
    if (change === undefined || reading.kind !== "record" || reading.record.mode !== "gateway" || gatewaysNumber(reading.record) > gatewaysNumber(change.record)) {
      onDiagnostic("model gateway: dropped an unfinished change of the gateway machine");
      rmSync(path, { force: true });
      return;
    }
    await applyFleetGatewayChange(change, places);
    onDiagnostic(`model gateway: finished the change to ${change.record.gatewayNodeId}`);
  } catch (error) {
    onDiagnostic(`model gateway: the change of the gateway machine could not be finished (${errorText(error)})`);
  }
}

function gatewaysNumber(record: FleetModeRecord): number {
  return record.recorded?.find(({ role }) => role === "gateways")?.number ?? 0;
}

function changeOf(text: string, onDiagnostic: (message: string) => void): FleetGatewayChange | undefined {
  let value: { record?: Partial<GatewayRecord>; claudeCa?: unknown } | null;
  try { value = JSON.parse(text) as typeof value; }
  catch (error) {
    onDiagnostic(`model gateway: the saved change of the gateway machine is damaged (${errorText(error)})`);
    return undefined;
  }
  const { mode, gatewayNodeId, relayUrl, recorded: numbers } = value?.record ?? {};
  const recorded = roleNumbersOf(numbers);
  if (mode !== "gateway" || typeof gatewayNodeId !== "string" || !isGatewayKeyNodeId(gatewayNodeId)
    || typeof relayUrl !== "string" || !isFleetRelayUrl(relayUrl) || recorded === undefined) return undefined;
  const claudeCa = value?.claudeCa;
  return { record: { mode, gatewayNodeId, relayUrl, recorded }, ...(typeof claudeCa === "string" ? { claudeCa } : {}) };
}

/** Changes only the gateway machine's name. A machine installed without setup has no answers to change. */
async function saveAnswers(path: string, gatewayNodeId: string, { onDiagnostic, windowsPrivacy }: FleetGatewayPlaces): Promise<void> {
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  let answers: { destination?: { modelGatewayMachine?: unknown } } | null;
  // Setup refuses a damaged answers file by itself, so it must not keep this machine from its models.
  try { answers = JSON.parse(text) as typeof answers; }
  catch (error) {
    onDiagnostic(`model gateway: ${path} is damaged and keeps the old gateway machine (${errorText(error)})`);
    return;
  }
  const named = answers?.destination?.modelGatewayMachine;
  if (typeof named !== "string" || named === gatewayNodeId) return;
  const next = { ...answers, destination: { ...answers?.destination, modelGatewayMachine: gatewayNodeId } };
  await writeConfigFileAtomically(path, `${JSON.stringify(next, null, 2)}\n`, { replaceExisting: true },
    windowsPrivacy === undefined ? undefined : { ...nodeConfigWriteOperations, writeNewFile: async (target, contents) => {
      if (!await windowsPrivacy.writePrivateFile(target, contents)) throw new Error(`${target} could not be made private`);
    } });
}

function saved(write: DurableWrite): void {
  if (!write.written) throw new Error(write.error);
}
