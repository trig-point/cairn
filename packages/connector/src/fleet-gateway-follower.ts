import { GATEWAYS_MOVING } from "@cairn/contract/fleet";
import { missingGatewayBalancer } from "./model-gateway/index.ts";
import { readFileSync } from "node:fs";
import type { CairnConfig } from "@cairn/contract/config";
import { MODEL_BALANCER_IDS, compareRoleNumber, type RoleHolder, type RoleReport, type LaunchRoutes, type ConnectorHelloAckFrame, type GeminiGatewayRefusalReason, type ModelBalancerId } from "@cairn/contract/fleet";
import type { LaunchRoute } from "@cairn/contract";
import type { LaunchRouteOutcome } from "./actions/launch-flags.ts";
import { geminiRefusal } from "./gemini-refusal.ts";
import { errorText, type DurableWrite } from "./durable-write.ts";
import type { LaunchAccount } from "./paid-conversations.ts";
import { applyFleetGatewayChange, followedCaPath, type FleetGatewayChange, type FleetGatewayPlaces } from "./fleet-gateway-change.ts";
import { keepingRecorded, knownGateways, readFleetModeRecord, type FleetModeReading, type FleetModeRecord, type FleetRoute } from "./fleet-mode-record.ts";
import {
  gatewayCaFingerprint, inspectGatewayCaFile, validatedGatewayCa, writeGatewayCaFile,
  type GatewayCaFileProblem, type GatewayCaFileReading, type StoredGatewayCa,
} from "./gateway-ca.ts";

type ConfiguredRoutes = Partial<Record<ModelBalancerId, Readonly<{ port: number }> | undefined>>;
type ModelGatewayConfig = NonNullable<NonNullable<CairnConfig["connector"]>["modelGateway"]> & ConfiguredRoutes;
type FleetModelGateway = NonNullable<ConnectorHelloAckFrame["modelGateway"]>;
export type NewGeminiStart =
  | Readonly<{ route: "gateway" }>
  | Readonly<{ route: "own-sign-in" }>
  | Readonly<{ route: "refused"; reason: GeminiGatewayRefusalReason }>;
type GatewayChoice = Extract<FleetModelGateway, { mode: "gateway" }>;
type RoleRefusal = NonNullable<RoleReport["refused"]>["reason"];
type LaunchRouteFunction = (account: LaunchAccount, kind: string, paneId: string, waitMs: number, workingDirectory?: string, managed?: boolean, requireGateway?: boolean, extraSettings?: Readonly<Record<string, unknown>>) => LaunchRouteOutcome | Promise<LaunchRouteOutcome>;

export type FleetGatewayFollowerOptions = Readonly<{
  /** This machine's configured route, or undefined when its install wrote none. */
  route: ModelGatewayConfig | undefined;
  nodeId?: string;
  /** This machine's fleet mode record, read at every spawn decision; see fleetModeRecordPath. */
  recordPath: string;
  onDiagnostic: (message: string) => void;
  answersPath?: FleetGatewayPlaces["answersPath"];
  windowsPrivacy?: FleetGatewayPlaces["windowsPrivacy"];
  now?: () => number;
  readRecord?: (path: string) => FleetModeReading;
  inspectCa?: (path: string, nowMilliseconds: number) => GatewayCaFileReading;
  readText?: (path: string) => string;
  writeCa?: (path: string, stored: StoredGatewayCa) => DurableWrite;
  /** This machine's own record says the gateways move; absent where it reads none. */
  recordedMove?: () => boolean;
  /** What of the gateways this machine holds itself, from its last look. */
  runs?: () => RoleReport["runs"];
}>;


const NO_ROUTE = "no gateway route on this machine; rerun its install";
const ROUTE_MISMATCH = "this machine's route does not match its fleet mode; rerun its install";

function missingMemberRoute(kind: ModelBalancerId, routes: ConfiguredRoutes | undefined): string | undefined {
  return routes?.[kind] === undefined ? `This machine has no ${kind} route; rerun this machine's install.` : undefined;
}

export function gatewayRouteRequired(kind: "claude" | "codex"): string {
  return `${kind === "claude" ? "Claude" : "Codex"} requires a configured gateway route.`;
}

function refusal(problem: string, reason = `model gateway unreachable: ${problem}`): LaunchRouteOutcome {
  const startCause = problem === NO_ROUTE ? "Gateway route missing."
    : problem === ROUTE_MISMATCH ? "Gateway route does not match fleet mode." : undefined;
  return {
    accepted: false,
    code: "gateway-unreachable",
    reason,
    gatewayFailure: "configuration",
    ...(startCause === undefined ? {} : { startCause }),
  };
}

/** Passing, never "configuration": a restore that meets it tries again. */
function movingRefusal(): LaunchRouteOutcome {
  return { accepted: false, code: "gateway-unreachable", reason: GATEWAYS_MOVING, gatewayFailure: "unavailable", startCause: GATEWAYS_MOVING };
}

export class FleetGatewayFollower {
  readonly #options: FleetGatewayFollowerOptions;
  readonly #logged = new Set<string>();
  #acknowledgedGateway: FleetModelGateway | undefined;
  #refused: RoleReport["refused"];
  #following: Promise<void> = Promise.resolve();
  /** The host's word, from its last answer. Never saved: a restart hears it again. */
  #hostMove = false;
  #starting = 0;

  public constructor(options: FleetGatewayFollowerOptions) {
    this.#options = options;
  }

  public hostMove(moving: boolean): void {
    this.#hostMove = moving;
  }

  /** No start that needs a gateway while this is true. */
  public gatewaysMoving(): boolean {
    return this.#hostMove || this.#options.recordedMove?.() === true;
  }

  /** The host's word alone. The caller knows whether the host is connected. */
  public hostSaysMoving(): boolean {
    return this.#hostMove;
  }

  /** The host's flag has arrived and no start of this machine's own is still running. */
  public moveHeard(): boolean {
    return this.#hostMove && this.#starting === 0;
  }

  /** Every start on this machine, whoever ordered it: "heard" waits until none is left. */
  public async starting<Result>(start: () => Promise<Result>): Promise<Result> {
    this.#starting += 1;
    try { return await start(); }
    finally { this.#starting -= 1; }
  }

  /** A judge's route, counted from opening it until it is released. */
  public async countedRoute<Route extends object>(open: () => Promise<Route>): Promise<Route | Readonly<{ refusal: string }>> {
    if (this.gatewaysMoving()) return { refusal: GATEWAYS_MOVING };
    let over = false;
    const end = (): void => { if (!over) this.#starting -= 1; over = true; };
    this.#starting += 1;
    try {
      const route = await open();
      if (!("release" in route) || typeof route.release !== "function") { end(); return route; }
      const release = route.release as () => void;
      return { ...route, release: () => { try { release(); } finally { end(); } } };
    } catch (error: unknown) {
      end();
      throw error;
    }
  }

  /** The one answer for a new Gemini start: the start itself and what the page is told both take it. */
  public newGeminiStart(): NewGeminiStart {
    if (this.usesOwnSignIn()) return { route: "own-sign-in" };
    const served = this.servesGemini();
    if (served === false) return { route: "own-sign-in" };
    const reason = this.#geminiStateRefusal(served);
    return reason === undefined ? { route: "gateway" } : { route: "refused", reason };
  }

  #geminiStateRefusal(served: true | undefined): GeminiGatewayRefusalReason | undefined {
    const fleet = this.#acknowledgedGateway;
    const unreadKinds = fleet?.mode === "gateway" && fleet.balancersUnavailable === true;
    if (served === true) return this.#geminiRefusalReason();
    if (fleet !== undefined && !unreadKinds) return this.#geminiRefusalReason() ?? "choice-unknown";
    const reading = this.#readRecord();
    if (reading.kind === "invalid") return "record-unreadable";
    if (reading.kind === "record" && reading.record.mode === "pending") return "record-pending";
    return unreadKinds ? "kinds-unreadable" : "choice-unknown";
  }

  /** The Gemini entry says what a new start does now. */
  public launchRoutes(routes: LaunchRoutes, gatewayReading: () => LaunchRoute | undefined): LaunchRoutes {
    const museReason = this.#geminiRefusalReason();
    if (museReason !== undefined) routes = { ...routes, muse: { route: "unusable", reason: museReason } };
    const start = this.newGeminiStart();
    if (start.route === "own-sign-in") return { ...routes, gemini: { route: "none" } };
    // The wire takes the table's key; who shows it looks the sentence up.
    const gemini = start.route === "refused" ? { route: "unusable" as const, reason: start.reason }
      : gatewayReading() ?? { route: "unusable" as const, reason: "route-missing" as const };
    return { ...routes, gemini };
  }

  public acknowledged(fleet: FleetModelGateway | undefined): void {
    try { this.#acknowledge(fleet); }
    catch (error) { this.#options.onDiagnostic(`model gateway: the acknowledgment's gateway choice was not applied (${error instanceof Error ? error.message : String(error)})`); }
  }

  /** What this machine tells the host about who runs the gateways; undefined when it can't read that, an empty list when it knows no number. A hello comes before this host announced anything, so it is no `answer` and names no refusal. */
  public roles(answer: boolean): readonly RoleReport[] | undefined {
    const reading = this.#readRecord();
    if (reading.kind === "invalid") return undefined;
    const known = this.#gatewaysHere(reading);
    const refused = answer ? this.#refused : undefined;
    const runs = this.#options.runs?.();
    // A report names a machine; one that knows none and holds something of the gateways names itself.
    const machine = known?.machine ?? this.#options.nodeId;
    if (machine === undefined || runs === undefined && (known?.number === undefined && refused === undefined)) return [];
    return [{ role: "gateways", machine, ...(known?.number === undefined ? {} : { number: known.number }),
      ...(refused === undefined ? {} : { refused }), ...(runs === undefined ? {} : { runs }) }];
  }

  /** The machine and number this one has taken; without a number yet, the machine its route names. */
  #gatewaysHere(reading: FleetModeReading = this.#readRecord()): RoleHolder | undefined {
    const known = knownGateways(reading);
    if (known !== undefined || reading.kind !== "record" || reading.record.mode === "own-logins" || reading.record.gatewayNodeId === undefined) return known;
    return { machine: reading.record.gatewayNodeId };
  }

  /** Resolves once every change an acknowledgment started is saved or refused. */
  public async settled(): Promise<void> { await this.#following; }

  /** Wraps a launch route so a gateway fleet never falls back to own logins and never launches Claude on an untrusted CA. */
  public launchRoute(inner: LaunchRouteFunction): LaunchRouteFunction {
    return (account, kind, paneId, waitMs, workingDirectory, managed, requireGateway, extraSettings) => {
      const model = kind === "claude" || kind === "codex";
      if (kind === "muse" || kind === "gemini" && requireGateway === true) {
        if (this.gatewaysMoving()) return movingRefusal();
        const reason = this.#geminiRefusalReason();
        if (reason === undefined) return inner(account, kind, paneId, waitMs, workingDirectory, managed, requireGateway, extraSettings);
        this.#options.onDiagnostic(`${kind === "muse" ? "Muse" : "Gemini"} gateway start refused: ${reason}`);
        return geminiRefusal(reason, kind);
      }
      // A paid Codex key needs the Gemini balancer and nothing of Codex's own route.
      const paidCodex = account !== null && kind === "codex";
      if (model && this.#gatewayRouteMissing(requireGateway === true || paidCodex)) return refusal(NO_ROUTE, gatewayRouteRequired(kind));
      const throughGateway = requireGateway === true || (model && (account !== null || !this.usesOwnSignIn()));
      if (throughGateway && this.gatewaysMoving()) return movingRefusal();
      const problem = paidCodex ? this.#paidCodexProblem() : this.#spawnProblem(kind, requireGateway === true);
      return problem === undefined
        ? inner(account, kind, paneId, waitMs, workingDirectory, model && this.#options.route !== undefined ? true : managed, requireGateway, extraSettings)
        : refusal(problem);
    };
  }

  #paidCodexProblem(): string | undefined {
    const fleet = this.#acknowledgedGateway;
    if (this.#options.route?.gemini === undefined || fleet?.mode === "gateway" && fleet.balancers !== undefined && !fleet.balancers.includes("gemini")) {
      return missingGatewayBalancer("gemini");
    }
    return this.#spawnProblem("gemini", true);
  }

  #geminiRefusalReason(): GeminiGatewayRefusalReason | undefined {
    if (this.#options.route?.gemini === undefined) return "route-missing";
    const reading = this.#readRecord();
    if (reading.kind === "invalid") return "record-unreadable";
    if (reading.kind === "record" && reading.record.mode === "pending") return "record-pending";
    const fleet = this.#acknowledgedGateway;
    if (fleet?.mode === "gateway" && fleet.balancers !== undefined && !fleet.balancers.includes("gemini")) return "model-not-served";
    const problem = this.#spawnProblem("gemini", true);
    if (problem === undefined) return undefined;
    return problem === ROUTE_MISMATCH ? "route-mismatch" : "route-missing";
  }

  /** True only on a machine known to use its own logins; pending, gateway or unread state never is. */
  public usesOwnSignIn(): boolean {
    const reading = this.#readRecord();
    if (this.#options.route !== undefined || reading.kind === "invalid") return false;
    if (this.#acknowledgedGateway?.mode === "gateway") return false;
    if (reading.kind === "record") return reading.record.mode === "own-logins";
    return this.#acknowledgedGateway?.mode === "own-logins";
  }

  public laneQualification(kind: ModelBalancerId): "allowed" | "unavailable" | "unknown" {
    if (this.#acknowledgedGateway === undefined) return "unknown";
    return this.#spawnProblem(kind, kind === "gemini") === undefined ? "allowed" : "unavailable";
  }

  public servesGemini(): boolean | undefined {
    const reading = this.#readRecord();
    const fleet = this.#acknowledgedGateway;
    if (fleet === undefined || reading.kind === "invalid" || fleet.mode === "gateway" && fleet.balancersUnavailable) return undefined;
    if (reading.kind === "record" && reading.record.mode === "pending") return undefined;
    const route = this.#options.route;
    const listed = fleet.mode === "gateway" && fleet.balancers?.includes("gemini") === true;
    // A list read without Gemini, and no Gemini route here: no gateway could be used, whatever the record still says.
    if (!listed && route?.gemini === undefined) return false;
    if (reading.kind === "record" && !recordAgrees(reading.record, fleet)) return undefined;
    if (!listed) return false;
    return reading.kind === "record" && route?.gemini !== undefined && route.relayUrl === fleet.relayUrl ? true : undefined;
  }

  public healthRoutes(): ModelBalancerId[] {
    const fleet = this.#acknowledgedGateway;
    if (fleet?.mode !== "gateway" || this.#options.route === undefined) return [];
    return MODEL_BALANCER_IDS.filter(kind =>
      (kind !== "gemini" || fleet.balancers?.includes(kind) === true) && this.#spawnProblem(kind, kind === "gemini") === undefined);
  }

  #gatewayRouteMissing(requireGateway = false): boolean {
    return this.#options.route === undefined && (requireGateway || this.#acknowledgedGateway?.mode === "gateway");
  }

  #spawnProblem(kind: string, requireGateway = false): string | undefined {
    const fleet = this.#acknowledgedGateway;
    if (kind === "gemini" && requireGateway && fleet?.mode === "gateway" && fleet.balancers?.includes(kind)) {
      const problem = missingMemberRoute(kind, this.#options.route);
      if (problem !== undefined) return problem;
    }
    if ((kind === "claude" || kind === "codex") && this.#gatewayRouteMissing(requireGateway)) return NO_ROUTE;
    return this.#configuredRouteProblem(kind, this.#options.route, requireGateway);
  }

  #configuredRouteProblem(kind: string, route: ModelGatewayConfig | undefined, requireGateway: boolean): string | undefined {
    const reading = this.#readRecord();
    if (reading.kind === "invalid") return `this machine's fleet mode record is ${reading.problem}; rerun its install`;
    const record = reading.kind === "record" ? reading.record : undefined;
    // An own-sign-in Gemini start with no Gemini route is not held by what Claude's and Codex's routes need.
    if (kind === "gemini" && !requireGateway && route?.gemini === undefined) return record?.mode === "pending" ? NO_ROUTE : undefined;
    const routeProblem = record === undefined ? undefined : routeAgainstRecord(route, record);
    if (routeProblem !== undefined) return routeProblem;
    const balancerProblem = this.#balancerProblem(kind, route);
    if (balancerProblem !== undefined) return balancerProblem;
    if (route === undefined) return undefined;
    const expected = record?.mode === "gateway" ? record : this.#acknowledgedGateway;
    if (expected?.mode !== "gateway") return ROUTE_MISMATCH;
    const identityProblem = this.#gatewayIdentityProblem(kind, route, expected);
    if (identityProblem !== undefined) return identityProblem;
    if (kind !== "claude" || route.claude === undefined) return undefined;
    const caProblem = this.#claudeCaProblem(route, expected.gatewayNodeId);
    return caProblem === undefined ? undefined : `gateway certificate ${caProblem}; rerun this machine's install`;
  }

  #balancerProblem(kind: string, route: ModelGatewayConfig | undefined): string | undefined {
    if (kind === "claude" || kind === "codex") {
      const fleet = this.#acknowledgedGateway;
      if (fleet?.mode === "gateway" && fleet.balancersUnavailable) return "Gateway agent kinds are unreadable; rerun the gateway install.";
      if (route === undefined) return undefined;
      if (fleet?.mode === "gateway" && fleet.balancers !== undefined && !fleet.balancers.includes(kind)) return missingGatewayBalancer(kind);
      return missingMemberRoute(kind, route);
    }
    return undefined;
  }

  #gatewayIdentityProblem(kind: string, route: ModelGatewayConfig, expected: GatewayChoice | Extract<FleetModeRecord, { mode: "gateway" }>): string | undefined {
    if (route.relayUrl !== expected.relayUrl) return ROUTE_MISMATCH;
    if (this.#acknowledgedGateway !== undefined && !recordAgrees(expected, this.#acknowledgedGateway)) return ROUTE_MISMATCH;
    const routeNode = route.mode === "gateway" ? this.#options.nodeId : route.claude === undefined ? expected.gatewayNodeId : this.#inspect(route.claude.caCertPath).gatewayNodeId;
    if (routeNode !== expected.gatewayNodeId) {
      if (kind === "claude" && route.mode === "client" && route.claude !== undefined && routeNode === undefined) {
        const reading = this.#inspect(route.claude.caCertPath);
        if (reading.kind === "refused") return `gateway certificate ${reading.problem}; rerun this machine's install`;
      }
      return ROUTE_MISMATCH;
    }
    return undefined;
  }

  #claudeCaProblem(route: ModelGatewayConfig, recordedNode: string | undefined): GatewayCaFileProblem | "gateway-node-changed" | undefined {
    if (route.claude === undefined) return undefined;
    if (route.mode === "gateway") return this.#localCaProblem(route.claude.caCertPath);
    const reading = this.#inspect(route.claude.caCertPath);
    if (reading.kind === "refused") return reading.problem;
    return recordedNode === undefined || recordedNode !== reading.gatewayNodeId ? "gateway-node-changed" : undefined;
  }

  // The gateway machine trusts its own TeamClaude CA, which carries no node line.
  #localCaProblem(path: string): GatewayCaFileProblem | undefined {
    let text: string;
    try { text = (this.#options.readText ?? ((target: string) => readFileSync(target, "utf8")))(path); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable"; }
    const reading = validatedGatewayCa(text, this.#now());
    return reading.kind === "ok" ? undefined : reading.reason;
  }

  #acknowledge(fleet: FleetModelGateway | undefined): void {
    this.#acknowledgedGateway = fleet;
    this.#refused = undefined;
    if (fleet === undefined) return;
    const reading = this.#readRecord();
    if (fleet.mode === "gateway" && this.#settlesMove(fleet, reading)) return;
    this.#logMismatch(fleet, reading);
    const route = this.#options.route;
    if (fleet.mode !== "gateway" || fleet.claudeCa === undefined || route?.mode !== "client" || route.claude === undefined || reading.kind === "invalid") return;
    // A rotation comes only from the gateway machine the record names; with no record, the one the CA file names.
    if (reading.kind === "record" && (reading.record.mode !== "gateway" || reading.record.gatewayNodeId !== fleet.gatewayNodeId)) return;
    this.#followCa(route.claude.caCertPath, fleet, fleet.claudeCa);
  }

  /**
   * Compares every part of what this machine keeps with a numbered announcement it accepts, and has the
   * parts that differ written. True when that settles the acknowledgment: a move was followed or refused.
   */
  #settlesMove(fleet: GatewayChoice, reading: FleetModeReading): boolean {
    const standing = compareRoleNumber(knownGateways(reading), { machine: fleet.gatewayNodeId, number: fleet.recorded?.number });
    if (standing === "older" || standing === "same-number") {
      this.#refuse(fleet, standing);
      return true;
    }
    const route = this.#options.route;
    if (standing === "unnumbered" || fleet.recorded === undefined || route === undefined || reading.kind !== "record" || reading.record.mode !== "gateway") return false;
    const moving = reading.record.gatewayNodeId !== fleet.gatewayNodeId;
    // The old and the new gateway machine change what they run, which only their install does.
    if (moving && (route.mode !== "client" || fleet.gatewayNodeId === this.#options.nodeId)) return false;
    if (route.relayUrl !== fleet.relayUrl || reading.record.relayUrl !== fleet.relayUrl) {
      if (standing === "newer") this.#refuse(fleet, "relay-address");
      return standing === "newer";
    }
    const caPath = followedCaPath(route);
    const claudeCa = caPath === undefined ? undefined : this.#acceptedCa(caPath, fleet);
    if (caPath !== undefined && claudeCa === undefined && (moving || standing === "newer")) {
      this.#refuse(fleet, "no-certificate");
      return true;
    }
    const recorded = [{ ...fleet.recorded, machine: fleet.gatewayNodeId }];
    const record = keepingRecorded({ mode: "gateway" as const, gatewayNodeId: fleet.gatewayNodeId, relayUrl: fleet.relayUrl, recorded }, reading);
    this.#follow(fleet, { record, ...(claudeCa === undefined ? {} : { claudeCa }) });
    return moving;
  }

  /** The certificate the host sends with its choice, or the stored one when it already belongs to that machine. */
  #acceptedCa(path: string, fleet: GatewayChoice): string | undefined {
    const sent = validatedGatewayCa(fleet.claudeCa ?? "", this.#now());
    if (sent.kind === "ok") return sent.bundle;
    const stored = this.#inspect(path);
    return stored.kind === "ok" && stored.gatewayNodeId === fleet.gatewayNodeId ? stored.bundle : undefined;
  }

  #follow(fleet: GatewayChoice, change: FleetGatewayChange): void {
    const { recordPath, answersPath, windowsPrivacy, route, onDiagnostic } = this.#options;
    this.#following = this.#following.then(async () => {
      try {
        // An earlier greeting's change or an install may have written the record since this one was read.
        const now = this.#readRecord();
        if (now.kind !== "record" || now.record.mode !== "gateway") return;
        const standing = compareRoleNumber(knownGateways(now), { machine: fleet.gatewayNodeId, number: fleet.recorded?.number });
        if (standing === "older" || standing === "same-number") {
          if (this.#acknowledgedGateway === fleet) this.#refuse(fleet, standing);
          return;
        }
        const wrote = await applyFleetGatewayChange(change, { recordPath, answersPath, windowsPrivacy, route,
          onDiagnostic: (line) => { this.#logOnce(line, line); } });
        if (wrote) onDiagnostic(`model gateway: now using ${fleet.gatewayNodeId} (number ${String(fleet.recorded?.number)})`);
      } catch (error) {
        if (this.#acknowledgedGateway === fleet) this.#refuse(fleet, "not-saved", errorText(error));
      }
    });
  }

  #refuse(fleet: GatewayChoice, reason: RoleRefusal, detail: string = reason): void {
    const number = fleet.recorded?.number;
    this.#refused = { machine: fleet.gatewayNodeId, reason, ...(number === undefined ? {} : { number }) };
    const known = this.#gatewaysHere();
    const named = (machine: string | undefined, count: number | undefined) => `${String(machine)} (${count === undefined ? "no number" : `number ${String(count)}`})`;
    this.#logOnce(`refused-move:${reason}:${fleet.gatewayNodeId}:${String(number)}`,
      `model gateway: did not follow ${named(fleet.gatewayNodeId, number)}, stays with ${named(known?.machine, known?.number)}: ${detail}`);
  }

  #logMismatch(fleet: FleetModelGateway, reading: FleetModeReading): void {
    if (reading.kind === "invalid") {
      this.#logOnce(`record:${reading.problem}`, `model gateway: this machine's fleet mode record is ${reading.problem}; rerun its install`);
      return;
    }
    const said = fleet.mode === "gateway" ? `gateway ${fleet.gatewayNodeId}` : "own logins";
    const agrees = reading.kind === "record" ? recordAgrees(reading.record, fleet) : this.#routeAgrees(fleet);
    if (!agrees) this.#logOnce(`said:${said}`, `model gateway: the host says ${said}; rerun this machine's install to follow it`);
  }

  // A machine installed before the record existed agrees when its route, and the gateway its CA file names, match.
  #routeAgrees(fleet: FleetModelGateway): boolean {
    const route = this.#options.route;
    if (fleet.mode === "own-logins") return route === undefined;
    if (route?.relayUrl !== fleet.relayUrl) return false;
    return route.mode === "gateway" || route.claude === undefined || this.#inspect(route.claude.caCertPath).gatewayNodeId === fleet.gatewayNodeId;
  }

  #followCa(path: string, fleet: GatewayChoice, claudeCa: string): void {
    const stored = this.#inspect(path);
    if (stored.gatewayNodeId !== fleet.gatewayNodeId) return;
    const reading = validatedGatewayCa(claudeCa, this.#now());
    if (reading.kind === "refused") {
      this.#logOnce(`refused:${gatewayCaFingerprint(claudeCa)}`, `model gateway: refused the CA from ${fleet.gatewayNodeId} (sha256 ${gatewayCaFingerprint(claudeCa)}, ${reading.reason})`);
      return;
    }
    if (stored.kind === "ok" && stored.bundle === reading.bundle) return;
    const fingerprint = gatewayCaFingerprint(reading.bundle);
    const written = (this.#options.writeCa ?? writeGatewayCaFile)(path, { bundle: reading.bundle, gatewayNodeId: fleet.gatewayNodeId });
    this.#options.onDiagnostic(written.written
      ? `model gateway: now trusting the CA from ${fleet.gatewayNodeId} (sha256 ${fingerprint})`
      : `model gateway: the CA from ${fleet.gatewayNodeId} (sha256 ${fingerprint}) could not be saved; the previous one stays (${written.error})`);
  }

  #readRecord(): FleetModeReading {
    try { return (this.#options.readRecord ?? readFleetModeRecord)(this.#options.recordPath); }
    catch { return { kind: "invalid", problem: "unreadable" }; }
  }

  #inspect(path: string): GatewayCaFileReading {
    return (this.#options.inspectCa ?? inspectGatewayCaFile)(path, this.#now());
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  #logOnce(key: string, message: string): void {
    if (this.#logged.has(key)) return;
    this.#logged.add(key);
    this.#options.onDiagnostic(message);
  }
}

function routeAgainstRecord(route: ModelGatewayConfig | undefined, record: FleetModeRecord): string | undefined {
  if (record.mode === "pending") return NO_ROUTE;
  if (record.mode === "own-logins") return route === undefined ? undefined : ROUTE_MISMATCH;
  if (route === undefined) return NO_ROUTE;
  return route.relayUrl === record.relayUrl ? undefined : ROUTE_MISMATCH;
}

function recordAgrees(record: FleetRoute, fleet: FleetModelGateway): boolean {
  if (fleet.mode === "own-logins") return record.mode === "own-logins";
  if (record.mode === "gateway") return record.gatewayNodeId === fleet.gatewayNodeId && record.relayUrl === fleet.relayUrl;
  return record.mode === "pending" && record.gatewayNodeId === fleet.gatewayNodeId;
}

export function gatewayHealthBinding(gateway: GatewayChoice): string {
  return gatewayCaFingerprint(JSON.stringify([
    gateway.gatewayNodeId, gateway.relayUrl, gateway.claudeCa, gateway.balancers, gateway.balancersUnavailable,
  ]));
}
