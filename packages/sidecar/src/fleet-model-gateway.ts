import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gatewayCaFingerprint, readGatewayCaFile, validatedGatewayCa, writeGatewayCaFile, type DurableWrite, type StoredGatewayCa } from "@cairn/connector";
import type { ModelBalancerId } from "@cairn/contract/config";
import type { ConnectorHelloAckFrame, RoleNumber, RoleReport } from "@cairn/contract/fleet";
import type { AnnouncedRole } from "@cairn/contract/host-record";
import { securePrivateDirectory, type PrivateDirectoryOptions } from "@cairn/host-service";

type FleetModelGateway = NonNullable<ConnectorHelloAckFrame["modelGateway"]>;
export type FleetModelGatewayMode = FleetModelGateway["mode"];

/** Where the host keeps the gateway machine's latest CA; the host's own connector trusts the same file. */
export function fleetGatewayCaPath(cairnState: string): string {
  return join(cairnState, "model-gateway", "fleet-claude-ca.pem");
}

/**
 * Runs at each start before the CA store can write, on a host that names a gateway machine: the CA's folder also holds
 * this machine's client key, which the connector stores only in a private folder. False when the folder could not be
 * made private; the store then saves no CA, so no write creates the folder with an inherited access list.
 */
export async function secureFleetGatewayCaDirectory(cairnState: string, gatewayNodeId: string | undefined, onDiagnostic: (message: string) => void,
  options: PrivateDirectoryOptions = {}): Promise<boolean> {
  if (gatewayNodeId === undefined) return true;
  const directory = dirname(fleetGatewayCaPath(cairnState));
  try {
    await securePrivateDirectory(directory, options);
    return true;
  } catch (error) {
    onDiagnostic(`model gateway: ${directory} could not be made private (${error instanceof Error ? error.message : String(error)}); `
      + "make this user its owner and remove every other account's access, then restart Cairn");
    return false;
  }
}

function hostInstallRecordPath(cairnState: string): string {
  return join(cairnState, "install-record.json");
}

/**
 * The fleet choice the host install recorded. Undefined when the record does not say (an install
 * that predates the choice) or cannot be read; neither is ever read as own logins.
 */
export function readFleetModelGatewayMode(recordPath: string, read: (path: string) => string = (path) => readFileSync(path, "utf8")): FleetModelGatewayMode | undefined {
  const mode = readRecordField(recordPath, read, "fleetModelGateway");
  return mode === "gateway" || mode === "own-logins" ? mode : undefined;
}

/** On a host that runs the balancers itself: the CA its own gateway install wrote, read fresh. */
export function readLocalGatewayCa(recordPath: string, read: (path: string) => string = (path) => readFileSync(path, "utf8")): string | undefined {
  const gateway = readRecordField(recordPath, read, "modelGateway");
  const caPath = typeof gateway === "object" && gateway !== null ? (gateway as Record<string, unknown>).publicCaPath : undefined;
  if (typeof caPath !== "string") return undefined;
  let text: string;
  try { text = read(caPath); }
  catch { return undefined; }
  const reading = validatedGatewayCa(text);
  return reading.kind === "ok" ? reading.bundle : undefined;
}

function readRecordField(recordPath: string, read: (path: string) => string, field: string): unknown {
  let raw: unknown;
  try { raw = JSON.parse(read(recordPath)); }
  catch { return undefined; }
  return typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>)[field] : undefined;
}

export type FleetModelGatewayInputs = Readonly<{
  mode: FleetModelGatewayMode | undefined;
  relayHostname: string | undefined;
  gatewayNodeId: string | undefined;
  claudeCa: string | undefined;
  balancers?: readonly ModelBalancerId[];
  recorded?: RoleNumber | undefined;
}>;

/** What every hello acknowledgment says about the fleet's gateway; undefined says nothing. */
export function fleetModelGatewayAck(inputs: FleetModelGatewayInputs): FleetModelGateway | undefined {
  if (inputs.mode === undefined) return undefined;
  if (inputs.mode === "own-logins") return { mode: "own-logins" };
  if (inputs.relayHostname === undefined || inputs.gatewayNodeId === undefined) return undefined;
  // The uplink filters this list for each peer before sending it.
  const balancers = inputs.balancers;
  return {
    mode: "gateway",
    relayUrl: `wss://${inputs.relayHostname}`,
    gatewayNodeId: inputs.gatewayNodeId,
    ...(balancers === undefined ? {} : balancers.length === 0 ? { balancersUnavailable: true } : { balancers }),
    ...(inputs.claudeCa === undefined ? {} : { claudeCa: inputs.claudeCa }),
    ...(inputs.recorded === undefined ? {} : { recorded: inputs.recorded }),
  };
}

export type FleetModelGatewayComposition = Readonly<{
  cairnState: string;
  localNodeId: string;
  gatewayNodeId: string | undefined;
  relayHostname: string | undefined;
  onDiagnostic: (message: string) => void;
  balancers?: readonly ModelBalancerId[] | undefined;
  /** False when the CA's folder could not be made private, so no CA is saved into it. */
  caDirectoryPrivate?: boolean;
  /** The gateways' machine as host-record.json had it at start; undefined while it has no such entry. */
  announced?: AnnouncedRole | undefined;
}>;

/** The uplink's two gateway hooks: keep the gateway machine's CA, and say the fleet's choice on every ack. */
export function composeFleetModelGateway(options: FleetModelGatewayComposition): Readonly<{
  onGatewayCa: (nodeId: string, bundle: string) => void;
  modelGatewayFor: () => FleetModelGateway | undefined;
  onRoleReports: (nodeId: string, reports: readonly RoleReport[]) => void;
}> {
  const { gatewayNodeId, announced } = options;
  // The relay sends to the config's machine, so the record's number goes out only once both name the same one.
  const recorded = announced === undefined || announced.machine !== gatewayNodeId ? undefined : { role: announced.role, number: announced.number };
  if (announced !== undefined && recorded === undefined && gatewayNodeId !== undefined) {
    options.onDiagnostic(`model gateway: the config names ${gatewayNodeId}, the record names ${announced.machine} (number ${String(announced.number)}); announcing ${gatewayNodeId} without a number`);
  }
  const refusals = new Map<string, string>();
  const recordPath = hostInstallRecordPath(options.cairnState);
  const store = gatewayNodeId === undefined ? undefined
    : new FleetGatewayCa({ gatewayNodeId, path: fleetGatewayCaPath(options.cairnState), onDiagnostic: options.onDiagnostic,
      ...(options.caDirectoryPrivate === false ? { write: () => ({ written: false, error: "its folder is not private" }) } : {}) });
  const claudeCa = (): string | undefined => gatewayNodeId === options.localNodeId
    ? readLocalGatewayCa(recordPath) ?? store?.current()
    : store?.current();
  return {
    onGatewayCa: (nodeId, bundle) => store?.report(nodeId, bundle),
    modelGatewayFor: () => fleetModelGatewayAck({ mode: readFleetModelGatewayMode(recordPath), relayHostname: options.relayHostname,
      gatewayNodeId, claudeCa: claudeCa(), recorded, ...(options.balancers === undefined ? {} : { balancers: options.balancers }) }),
    onRoleReports: (nodeId, reports) => {
      const report = reports.find(({ role }) => role === "gateways");
      if (report?.refused === undefined) return;
      const { number, refused } = report;
      const said = `${nodeId} did not follow ${refused.machine} (${refused.number === undefined ? "no number" : `number ${String(refused.number)}`}): ${refused.reason}`;
      // A hello carries no refusal, so its silence must not make the next heartbeat's refusal new again.
      const standing = `${String(number)} ${said}`;
      if (refusals.get(nodeId) === standing) return;
      refusals.set(nodeId, standing);
      options.onDiagnostic(`model gateway: ${said}`);
    },
  };
}

export type FleetGatewayCaOptions = Readonly<{
  gatewayNodeId: string;
  path: string;
  onDiagnostic: (message: string) => void;
  read?: (path: string) => StoredGatewayCa | undefined;
  write?: (path: string, stored: StoredGatewayCa) => DurableWrite;
}>;

/**
 * The latest TeamClaude public CA the configured gateway machine reported, kept on disk with that
 * machine's node id so a restart serves it before the machine reconnects. A CA stored for another
 * node, or reported by one, is never served.
 */
export class FleetGatewayCa {
  readonly #options: FleetGatewayCaOptions;
  readonly #refusalsLogged = new Set<string>();
  #bundle: string | undefined;

  public constructor(options: FleetGatewayCaOptions) {
    this.#options = options;
    const stored = (options.read ?? readGatewayCaFile)(options.path);
    this.#bundle = stored?.gatewayNodeId === options.gatewayNodeId ? stored.bundle : undefined;
  }

  public current(): string | undefined {
    return this.#bundle;
  }

  private reconcileStoredBundle(): void {
    this.#bundle = undefined;
    try {
      const stored = (this.#options.read ?? readGatewayCaFile)(this.#options.path);
      if (stored?.gatewayNodeId === this.#options.gatewayNodeId) this.#bundle = stored.bundle;
    } catch (error: unknown) {
      this.#options.onDiagnostic(`model gateway: the saved CA could not be read (${String(error)})`);
    }
  }

  public report(nodeId: string, value: string): void {
    if (nodeId !== this.#options.gatewayNodeId) return;
    const reading = validatedGatewayCa(value);
    if (reading.kind === "refused") {
      const fingerprint = gatewayCaFingerprint(value);
      if (this.#refusalsLogged.has(fingerprint)) return;
      this.#refusalsLogged.add(fingerprint);
      this.#options.onDiagnostic(`model gateway: refused the CA from ${nodeId} (sha256 ${fingerprint}, ${reading.reason})`);
      return;
    }
    if (reading.bundle === this.#bundle) return;
    // Served only once saved, so the ack never names a CA the host's own route does not trust.
    const written = (this.#options.write ?? writeGatewayCaFile)(this.#options.path, { bundle: reading.bundle, gatewayNodeId: nodeId });
    if (!written.written) {
      this.reconcileStoredBundle();
      this.#options.onDiagnostic(`model gateway: the CA from ${nodeId} (sha256 ${gatewayCaFingerprint(reading.bundle)}) could not be saved to ${this.#options.path} (${written.error})`);
      return;
    }
    this.#bundle = reading.bundle;
    this.#options.onDiagnostic(`model gateway: stored the CA from ${nodeId} (sha256 ${gatewayCaFingerprint(reading.bundle)})`);
  }
}
