import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { resolveConfigFilePath, resolveFleetStatePath, withSystemHome, resolveMachineReportsPath, type ConfigEnvironment } from "./config.ts";
import { CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN } from "./config-values.ts";
import { confirmConfigFileSurvives, writeConfigFileAtomically, type ConfigWriteOperations } from "./config-writer.ts";
import { readOwnerOnlyText } from "./fleet-revocation-file.ts";
import { compareRoleNumber, endedMoveOf, machineRoleSchema, recordedRolesSchema, recordNumberSchema, type EndedMove, type RoleNumber } from "./fleet/role-number.ts";

/** Every yes from the operator for a machine taking a role. Only a yes adds an entry; a fault goes in its own file. */
export const HOST_RECORD_FILE_NAME = "host-record.json";
export const HOST_FAULT_FILE_NAME = "host-fault.json";
/** The last fault of this machine that a host took a report of, and which host. */
export const HOST_FAULT_REPORTED_FILE_NAME = "host-fault-reported.json";
export const GATEWAY_FAULT_FILE_NAME = "gateway-fault.json";
/** Where a person reads how to correct this record by hand. */
export const recordGuide = (role: RoleNumber["role"]) => `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}/blob/main/docs/wiki/install/troubleshooting.md#${role === "host" ? "this-machine-stopped-as-host" : "no-move-can-start"}`;

const machineSchema = z.string().min(1);
/** SHA-256 of a public key. */
export const keyFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/u);
export const MOVE_END_REASON_MAX_LENGTH = 1_000;
const entrySchema = z.strictObject({
  role: machineRoleSchema,
  number: recordNumberSchema,
  machine: machineSchema,
  previousMachine: machineSchema.nullable(),
  at: z.iso.datetime(),
  by: z.string().min(1),
  how: z.enum(["button", "terminal", "setup"]),
  /** Open: neither machine starts. Started: the new machine may start, and the move can no longer go back. */
  outcome: z.enum(["open", "started", "done", "went-back"]),
  /** Why the move went back, as reported to the standby. */
  reason: z.string().trim().min(1).max(MOVE_END_REASON_MAX_LENGTH).optional(),
  /** The key the new machine made for the current transfer. Each attempt has its own, so this names the attempt too. Only an open entry has one. */
  receiverKey: keyFingerprintSchema.optional(),
}).refine((entry) => entry.how !== "setup" || entry.outcome === "done", "a setup entry is done at once")
  .refine((entry) => entry.reason === undefined || entry.outcome === "went-back", "a rollback reason needs a rolled-back move");
export const hostRecordEntrySchema = entrySchema;
const recordSchema = z.strictObject({ version: z.literal(1), entries: z.array(entrySchema) })
  .refine(({ entries }) => entries.every((entry, index) => {
    const later = entries.slice(index + 1).filter(({ role }) => role === entry.role);
    return later.every(({ number }) => number > entry.number) && (entry.outcome !== "open" || later.length === 0);
  }), "each role's numbers rise, and only its last entry may be open");
/** What each admitted machine knows about the roles. A row the host's own reader would call damaged is damaged here too. */
const knownRolesSchema = z.object({ machines: z.array(z.object({ nodeId: machineSchema, credentialGeneration: z.number(), build: z.string(), roles: recordedRolesSchema.optional(),
  reportedStart: z.string().optional() })) });
const faultSchema = z.strictObject({ version: z.literal(1), machine: machineSchema, number: recordNumberSchema, at: z.iso.datetime() });
const reportedSchema = faultSchema.extend({ takenBy: machineSchema });

export type HostRecordEntry = z.infer<typeof entrySchema>;
type HostRecord = z.infer<typeof recordSchema>;
type HostFault = Readonly<z.infer<typeof faultSchema>>;

export type HostStanding =
  | Readonly<{ kind: "host"; number: number; at: string }>
  | Readonly<{ kind: "no-entry" }>
  | Readonly<{ kind: "went-back" }>
  | Readonly<{ kind: "moving" | "other-machine"; machine: string; number: number }>
  | Readonly<{ kind: "fault"; machine: string; number: number; at: string; path: string }>
  | Readonly<{ kind: "unreadable"; path: string; cause: string }>;

export function resolveHostRecordPaths(environment: ConfigEnvironment = process.env):
  Readonly<{ recordPath: string; faultPath: string; reportedPath: string; gatewayFaultPath: string }> {
  const folder = dirname(resolveFleetStatePath(undefined, withSystemHome(environment)));
  return { recordPath: join(folder, HOST_RECORD_FILE_NAME), faultPath: join(folder, HOST_FAULT_FILE_NAME), reportedPath: join(folder, HOST_FAULT_REPORTED_FILE_NAME),
    gatewayFaultPath: join(folder, GATEWAY_FAULT_FILE_NAME) };
}

export class UnreadableHostFile extends Error {
  public readonly path: string;
  public readonly reason: string;
  public constructor(path: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`Can't read ${path}: ${reason}`, { cause });
    this.path = path;
    this.reason = reason;
  }
}

/** Whether the file was there. */
export async function removeHostFile(path: string): Promise<boolean> {
  try { await rm(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

async function absent(path: string): Promise<boolean> {
  try { await lstat(path); return false; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw new UnreadableHostFile(path, error);
  }
}

export async function readHostFile<Value>(path: string, schema: z.ZodType<Value>): Promise<Value | undefined> {
  if (await absent(path)) return undefined;
  let cause: unknown = "not a private file";
  const folder = dirname(path);
  // A home folder may sit behind a link; the state folder itself and the file may not be one.
  const parent = await realpath(dirname(folder)).catch((error: unknown) => { throw new UnreadableHostFile(path, error); });
  const read = await readOwnerOnlyText(join(parent, basename(folder), basename(path)), process.platform, (error) => { cause = error; });
  if (read.kind !== "present") throw new UnreadableHostFile(path, cause);
  try {
    const parsed = schema.safeParse(JSON.parse(read.text));
    if (parsed.success) return parsed.data;
    cause = parsed.error.issues[0]?.message;
  } catch (error) { cause = error; }
  throw new UnreadableHostFile(path, cause);
}

export async function configuredNodeId(environment: ConfigEnvironment): Promise<string> {
  return (await readRecordConfig(environment, z.object({ daemon: z.object({ nodeId: machineSchema }) }))).daemon.nodeId;
}

export async function gatewayMoveSourceMachine(entries: readonly HostRecordEntry[], environment: ConfigEnvironment): Promise<string> {
  const gateways = entries.filter(entry => entry.role === "gateways");
  if (gateways.length > 0) {
    const machine = recordedGatewayMachine(gateways);
    if (machine === undefined) throw new Error("The gateway record names no source machine.");
    return machine;
  }
  const config = await readRecordConfig(environment, z.object({ modelRelay: z.object({ gatewayNodeId: machineSchema }).optional() }));
  if (config.modelRelay === undefined) throw new Error("The host config names no gateway machine.");
  return config.modelRelay.gatewayNodeId;
}

async function readRecordConfig<Value>(environment: ConfigEnvironment, schema: z.ZodType<Value>): Promise<Value> {
  const path = resolveConfigFilePath(environment);
  try {
    return schema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) { throw new UnreadableHostFile(path, error); }
}

/** Whether this machine may act as host. Without `nodeId`, the Cairn config names this machine. */
export async function readHostStanding(environment: ConfigEnvironment = process.env, nodeId?: string): Promise<HostStanding> {
  const { recordPath, faultPath } = resolveHostRecordPaths(environment);
  try {
    const entries = (await readHostFile(recordPath, recordSchema))?.entries.filter(({ role }) => role === "host") ?? [];
    const fault = await readHostFile(faultPath, faultSchema);
    if (fault === undefined && entries.length === 0) return { kind: "no-entry" };
    const deciding = entries.findLast(({ outcome }) => outcome !== "went-back");
    const stopped = fault === undefined ? undefined : { kind: "fault", machine: fault.machine, number: fault.number, at: fault.at, path: faultPath } as const;
    // Only a newer yes for this machine ends a fault. The config is read last, so a damaged one can't hide the fault.
    if (stopped !== undefined && (deciding === undefined || deciding.outcome === "open" || deciding.number <= stopped.number)) return stopped;
    if (deciding === undefined) return { kind: "went-back" };
    const { machine, number } = deciding;
    if (deciding.outcome === "open") return { kind: "moving", machine, number };
    const own = machine === (nodeId ?? await configuredNodeId(environment));
    if (!own && stopped !== undefined) return stopped;
    return own ? { kind: "host", number, at: deciding.at } : { kind: "other-machine", machine, number };
  } catch (error) {
    if (!(error instanceof UnreadableHostFile)) throw error;
    return { kind: "unreadable", path: error.path, cause: error.reason };
  }
}

/** What this machine may do with the gateways it is configured to carry. "relay-check" opens the relay and passes nothing on. */
export type GatewayStanding =
  | Readonly<{ kind: "no-entry" | "serves" }>
  | Readonly<{ kind: "relay-check" | "closed"; machine: string; number: number }>
  | Readonly<{ kind: "unreadable"; path: string; cause: string }>;

function recordedGatewayMachine(entries: readonly HostRecordEntry[]): string | undefined {
  return entries.findLast(entry => entry.outcome !== "went-back")?.machine ?? entries.at(-1)?.previousMachine ?? undefined;
}

function recordedGatewayStanding(entries: readonly HostRecordEntry[], nodeId: string): GatewayStanding {
  const last = entries.at(-1);
  if (last === undefined) return { kind: "no-entry" };
  const { outcome, previousMachine, number } = last;
  // Until a move is done the old machine's copy may stay at "open" or "started", and stopping its containers ends its serving.
  if ((outcome === "open" || outcome === "started") && previousMachine === nodeId) return { kind: "serves" };
  const machine = recordedGatewayMachine(entries) ?? last.machine;
  if (machine !== nodeId) return { kind: "closed", machine: outcome === "open" ? previousMachine ?? machine : machine, number };
  return outcome === "open" ? { kind: "relay-check", machine, number } : { kind: "serves" };
}

/** The machine whose entry closes `nodeId`'s gateways, by the record alone and no saved stop. Throws for a record that can't be read. */
export async function readClosingGatewayMachine(nodeId: string, environment: ConfigEnvironment = process.env): Promise<string | undefined> {
  const standing = recordedGatewayStanding((await readRecordEntries(environment)).filter(({ role }) => role === "gateways"), nodeId);
  return standing.kind === "closed" ? standing.machine : undefined;
}

/** The host's numbered statement of which machine carries the gateways. */
export type GatewayWord = Readonly<{ machine: string; number: number }>;

/**
 * How the record answers a word for another machine, or undefined while the word still stops this one. The host names a
 * machine only from "started" on, so an older copy at "open" or "started" answers nothing: only this move at "done", or a
 * newer number, does.
 */
function settlement({ machine, number }: GatewayWord, entries: readonly HostRecordEntry[]): "agrees" | "lower" | undefined {
  if (entries.some((entry) => entry.number > number)) return "lower";
  return entries.some((entry) => entry.number === number && entry.machine === machine && entry.outcome === "done") ? "agrees" : undefined;
}

/** The one place that weighs the record, the saved stop and a word held in memory. */
function decideGatewayStanding(record: readonly HostRecordEntry[] | UnreadableHostFile, saved: GatewayWord | UnreadableHostFile | undefined,
  heard: GatewayWord | undefined, nodeId: string): GatewayStanding {
  const entries = record instanceof UnreadableHostFile ? [] : record;
  const [stop] = [heard, saved instanceof UnreadableHostFile ? undefined : saved]
    .filter((word) => word !== undefined && word.machine !== nodeId && settlement(word, entries) === undefined)
    .sort((left, right) => right!.number - left!.number);
  if (stop !== undefined) return { kind: "closed", machine: stop.machine, number: stop.number };
  const unread = (file: UnreadableHostFile) => ({ kind: "unreadable", path: file.path, cause: file.reason }) as const;
  if (record instanceof UnreadableHostFile) return unread(record);
  const recorded = recordedGatewayStanding(record, nodeId);
  // The stop file can only add a stop, so it never hides one the record holds.
  return saved instanceof UnreadableHostFile && recorded.kind !== "closed" ? unread(saved) : recorded;
}

function asUnreadable(error: unknown): UnreadableHostFile {
  if (error instanceof UnreadableHostFile) return error;
  throw error;
}

async function readGatewayEntries(environment: ConfigEnvironment): Promise<readonly HostRecordEntry[] | UnreadableHostFile> {
  try {
    return (await readRecordEntries(environment)).filter(({ role }) => role === "gateways");
  } catch (error) {
    return asUnreadable(error);
  }
}

/** Without `nodeId`, the Cairn config names this machine; it is read only when the record holds a gateways entry. */
export async function readGatewayStanding(environment: ConfigEnvironment = process.env, nodeId?: string,
  heard?: GatewayWord): Promise<GatewayStanding> {
  const entries = await readGatewayEntries(environment);
  const saved = await readHostFile(resolveHostRecordPaths(environment).gatewayFaultPath, faultSchema).catch(asUnreadable);
  try {
    const own = nodeId ?? (entries instanceof UnreadableHostFile || entries.length === 0 ? "" : await configuredNodeId(environment));
    return decideGatewayStanding(entries, saved, heard, own);
  } catch (error) {
    const file = asUnreadable(error);
    return { kind: "unreadable", path: file.path, cause: file.reason };
  }
}

/**
 * Saves the host's word for another machine, so the stop holds after a restart. A damaged stop file is replaced. A lower
 * number than the record's is normal until the host's next restart.
 */
export async function noteAnnouncedGateways(announced: GatewayWord, nodeId: string,
  environment: ConfigEnvironment = process.env): Promise<"agrees" | "lower" | "stops"> {
  const { machine, number } = announced;
  if (machine === nodeId) return "agrees";
  const entries = await readGatewayEntries(environment);
  const settled = entries instanceof UnreadableHostFile ? undefined : settlement(announced, entries);
  if (settled !== undefined) return settled;
  const { gatewayFaultPath } = resolveHostRecordPaths(environment);
  const saved = await readHostFile(gatewayFaultPath, faultSchema).catch(asUnreadable);
  if (saved === undefined || saved instanceof UnreadableHostFile || saved.number <= number && (saved.machine !== machine || saved.number !== number)) {
    const fault: HostFault = { version: 1, machine, number, at: new Date().toISOString() };
    await writeConfigFileAtomically(gatewayFaultPath, `${JSON.stringify(fault, null, 2)}\n`, { replaceExisting: true });
  }
  return "stops";
}

/**
 * Deletes a saved stop the record has settled, so a later unread record can't weigh it against no entries. Only the gate
 * calls this, in its own turn; "unread" means it couldn't be judged.
 */
export async function dropSettledGatewayStop(environment: ConfigEnvironment = process.env): Promise<"done" | "unread"> {
  const entries = await readGatewayEntries(environment);
  if (entries instanceof UnreadableHostFile) return "unread";
  const { gatewayFaultPath } = resolveHostRecordPaths(environment);
  const read = () => readHostFile(gatewayFaultPath, faultSchema).catch(asUnreadable);
  const saved = await read();
  if (saved === undefined) return "done";
  if (saved instanceof UnreadableHostFile) return "unread";
  // Read again right before the delete: a newer stop must not go with the settled one.
  if (settlement(saved, entries) !== undefined && isDeepStrictEqual(await read(), saved)) await removeHostFile(gatewayFaultPath);
  return "done";
}

/**
 * Whether a move of the gateways is open here, worked out from the record each time. It doesn't ask who the old machine
 * is, so the new one pauses too. A record that can't be read pauses writes: a move may be open behind it.
 */
export async function readGatewayWritesPaused(environment: ConfigEnvironment = process.env,
  onUnreadable: (error: Error) => void = () => undefined): Promise<boolean | "unread"> {
  try {
    return (await readRunningMove(environment))?.role === "gateways";
  } catch (error) {
    if (!(error instanceof UnreadableHostFile)) throw error;
    onUnreadable(error);
    return "unread";
  }
}

export const gatewaysRunOn = (machine: string) => `${machine} runs the gateways.`;

const SEE_STATUS = "See: cairn role-move status";
/** The one line for whatever a running move refuses. */
export const movingLine = ({ role, machine }: Pick<HostRecordEntry, "role" | "machine">, next = SEE_STATUS): string =>
  `${role === "host" ? "Host is" : "Gateways are"} moving to ${machine}. ${next}`;

/** Why a command that changes a gateway must not run here, in one line, or undefined. An unreadable record refuses too. */
export async function readGatewayMoveRefusal(environment: ConfigEnvironment = process.env, nodeId?: string): Promise<string | undefined> {
  try {
    const move = await readRunningMove(environment);
    if (move?.role === "gateways") return movingLine(move);
  } catch (error) {
    if (!(error instanceof UnreadableHostFile)) throw error;
    return error.message;
  }
  const standing = await readGatewayStanding(environment, nodeId);
  if (standing.kind === "unreadable") return `Can't read ${standing.path}: ${standing.cause}`;
  return standing.kind === "closed" ? gatewaysRunOn(standing.machine) : undefined;
}

/** The first of the record, the stop file and the config that can't be read, with its cause. No answer may hide another. */
export async function readGatewayUnreadable(environment: ConfigEnvironment = process.env): Promise<string | undefined> {
  const entries = await readGatewayEntries(environment);
  if (entries instanceof UnreadableHostFile) return entries.message;
  const saved = await readHostFile(resolveHostRecordPaths(environment).gatewayFaultPath, faultSchema).catch(asUnreadable);
  if (saved instanceof UnreadableHostFile) return saved.message;
  if (entries.length === 0) return undefined;
  try { await configuredNodeId(environment); } catch (error) { return asUnreadable(error).message; }
  return undefined;
}

/**
 * For a start gate, which can't wait: true only when an open gateways move was read. A record that can't be read stops
 * no start, the host's word still does.
 */
export function readGatewaysMovingSync(environment: ConfigEnvironment = process.env, onUnreadable: (error: Error) => void = () => undefined): boolean {
  const move = readRunningMoveSync(environment, onUnreadable);
  return move !== "unread" && move?.role === "gateways";
}

/** The move of either role that is open or started here, for a caller that can't wait. */
export function readRunningMoveSync(environment: ConfigEnvironment = process.env, onUnreadable: (error: Error) => void = () => undefined): HostRecordEntry | "unread" | undefined {
  const entries = readEntriesSync(environment, onUnreadable);
  return entries === "unread" ? entries : runningMove(entries);
}

function readEntriesSync(environment: ConfigEnvironment, onUnreadable: (error: Error) => void): readonly HostRecordEntry[] | "unread" {
  const { recordPath } = resolveHostRecordPaths(environment);
  try {
    return recordSchema.parse(JSON.parse(readFileSync(recordPath, "utf8"))).entries;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    onUnreadable(new UnreadableHostFile(recordPath, error));
    return "unread";
  }
}

/** The host's answer to a machine whose record still has this move running; undefined while it runs, or for one the host doesn't know. */
export function readEndedMoveSync({ role, number }: RoleNumber, environment: ConfigEnvironment = process.env, onUnreadable: (error: Error) => void = () => undefined): EndedMove | undefined {
  const entries = readEntriesSync(environment, onUnreadable);
  const entry = entries === "unread" ? undefined : entries.find((one) => one.role === role && one.number === number);
  return entry === undefined ? undefined : endedMoveOf({ role, number, machine: entry.machine, at: entry.at, outcome: entry.outcome });
}

export type AnnouncedRole = RoleNumber & Readonly<{ machine: string }>;

/** The machine to announce for a role: the newest yes whose move started. Undefined when the record names none. */
export async function readAnnouncedRole(role: RoleNumber["role"], environment: ConfigEnvironment = process.env): Promise<AnnouncedRole | undefined> {
  const record = await readHostFile(resolveHostRecordPaths(environment).recordPath, recordSchema);
  const newest = record?.entries.findLast((entry) => entry.role === role && (entry.outcome === "started" || entry.outcome === "done"));
  return newest === undefined ? undefined : { role, number: newest.number, machine: newest.machine };
}

/** What the host saved of each machine; `reportedStart` is the server start in which it last reported its roles. */
export async function readKnownRoles(statePath: string) {
  return (await readHostFile(resolveMachineReportsPath(statePath), knownRolesSchema))?.machines ?? [];
}

/**
 * Why no move of a role may start on this host, in one sentence, or undefined. A machine that knows a newer yes than the
 * host's own record means that the host was restored from an old copy. `statePath` is the fleet state file, whose place
 * the Cairn config can set.
 */
export async function readMoveRefusal(role: RoleNumber["role"], statePath: string | undefined, environment: ConfigEnvironment = process.env): Promise<string | undefined> {
  try {
    if (statePath === undefined) {
      const config = await readRecordConfig(environment, z.object({ sidecar: z.object({ fleet: z.object({ statePath: z.string().optional() }).optional() }).optional() }));
      statePath = resolveFleetStatePath(config.sidecar?.fleet?.statePath, withSystemHome(environment));
    }
    const own = await readAnnouncedRole(role, environment);
    const known = (await readKnownRoles(statePath)).flatMap(({ nodeId, roles = [] }) => roles.filter((one) => one.role === role).map((one) => ({ ...one, nodeId })));
    const ahead = known.sort((one, other) => other.number - one.number).find((one) => ["newer", "same-number"].includes(compareRoleNumber(own, one)));
    if (ahead === undefined) return undefined;
    const here = own === undefined ? "has no entry" : `has ${own.machine} (number ${own.number})`;
    return `${ahead.nodeId} knows ${ahead.machine} for ${role} (number ${ahead.number}); this host's record ${here}.`;
  } catch (error) {
    if (!(error instanceof UnreadableHostFile)) throw error;
    return error.message;
  }
}

/** Why this machine may not act as host, in one sentence. */
export function hostStandingProblem(standing: Exclude<HostStanding, { kind: "host" }>): string {
  switch (standing.kind) {
    case "no-entry": return "No record names this machine as host; run cairn setup install.";
    case "went-back": return "The move to this machine was undone.";
    case "moving": return `Moving host to ${standing.machine} (number ${standing.number}).`;
    case "other-machine": return `${standing.machine} is host (number ${standing.number}).`;
    case "fault": return `Stopped: ${standing.machine} answers as host (number ${standing.number}). Fault file: ${standing.path}. See ${recordGuide("host")}`;
    case "unreadable": return `Can't read ${standing.path}: ${standing.cause}`;
  }
}

/** Why a write or install must not proceed here, or undefined. No entry means no refusal: setup and an update write the first one. */
export async function readHostRefusal(environment: ConfigEnvironment = process.env, nodeId?: string): Promise<string | undefined> {
  const standing = await readHostStanding(environment, nodeId);
  return standing.kind === "host" || standing.kind === "no-entry" ? undefined : hostStandingProblem(standing);
}

/** Checks the entries, saves them and reads them back, so a caller goes on only from what the next start will find. */
async function saveEntries(recordPath: string, previous: HostRecord | undefined, entries: readonly HostRecordEntry[],
  options: Readonly<{ flushFolder?: true }>, operations?: ConfigWriteOperations): Promise<void> {
  const { data: next, error } = recordSchema.safeParse({ version: 1, entries });
  if (error !== undefined) throw new Error(`This entry can't be recorded: ${error.issues[0]?.path.at(-1)?.toString() ?? "entries"}: ${error.issues[0]?.message ?? ""}`, { cause: error });
  await writeConfigFileAtomically(recordPath, `${JSON.stringify(next, null, 2)}\n`, { replaceExisting: previous !== undefined, ...options }, operations);
  if (!isDeepStrictEqual(await readHostFile(recordPath, recordSchema), next)) throw new Error(`${recordPath} did not read back as written.`);
}

/** The first yes of a host, given by running setup or an update. A machine with any host entry keeps its record. */
export async function recordFirstHost(nodeId: string, environment: ConfigEnvironment, operations?: ConfigWriteOperations): Promise<void> {
  const { recordPath } = resolveHostRecordPaths(environment);
  const record = await readHostFile(recordPath, recordSchema);
  if (record?.entries.some(({ role }) => role === "host") !== true) {
    const entry: HostRecordEntry = { role: "host", number: 1, machine: nodeId, previousMachine: null, at: new Date().toISOString(),
      by: userInfo().username, how: "setup", outcome: "done" };
    await saveEntries(recordPath, record, [...record?.entries ?? [], entry], {}, operations);
  }
  // Read back as the host will read it, so a record it would refuse stops the install, not the host.
  const standing = await readHostStanding(environment, nodeId);
  if (standing.kind !== "host") throw new Error(hostStandingProblem(standing));
}

/** The entry with its new outcome. The transfer's key goes with "open": a release without that field can't read a record that has it. */
export function withOutcome(entry: HostRecordEntry, outcome: HostRecordEntry["outcome"]): HostRecordEntry {
  const { receiverKey, ...kept } = entry;
  return { ...kept, outcome, ...outcome === "open" && receiverKey !== undefined && { receiverKey } };
}

const runningMove = (entries: readonly HostRecordEntry[]) => entries.find(({ outcome }) => outcome === "open" || outcome === "started");

/** Every entry of this machine's record, oldest first. A damaged record throws. */
export async function readRecordEntries(environment: ConfigEnvironment = process.env): Promise<readonly HostRecordEntry[]> {
  return (await readRecordEntriesIfPresent(environment)) ?? [];
}

/** Undefined means the file is absent. A present record may contain zero entries. */
export async function readRecordEntriesIfPresent(environment: ConfigEnvironment = process.env): Promise<readonly HostRecordEntry[] | undefined> {
  return (await readHostFile(resolveHostRecordPaths(environment).recordPath, recordSchema))?.entries;
}

/** The move of either role that is open or started on this machine. A damaged record throws. */
export async function readRunningMove(environment: ConfigEnvironment = process.env): Promise<HostRecordEntry | undefined> {
  return runningMove(await readRecordEntries(environment));
}

export type OpenMove = Pick<HostRecordEntry, "role" | "machine" | "by"> & Partial<Pick<HostRecordEntry, "number" | "at">>
  & Readonly<{ previousMachine: string; how: "button" | "terminal" }>;

/**
 * The operator's yes to one move, as an open entry. Without `number` it takes the role's next one; another machine's
 * copy passes `number` and `at`. Repeating a move changes nothing and returns its entry as it is now: by its number at any
 * time, without one only while it is running. After "done" or "went-back" the same call without a number is a new move.
 */
export async function recordOpenMove(move: OpenMove, environment: ConfigEnvironment = process.env, operations?: ConfigWriteOperations): Promise<HostRecordEntry> {
  const { recordPath } = resolveHostRecordPaths(environment);
  const record = await readHostFile(recordPath, recordSchema);
  const entries = record?.entries ?? [];
  const last = entries.findLast(({ role }) => role === move.role)?.number ?? 0;
  const running = runningMove(entries);
  const recorded = move.number === undefined ? running : entries.find(({ role, number }) => role === move.role && number === move.number);
  if (recorded !== undefined && isDeepStrictEqual({ ...recorded, ...move }, recorded)) {
    // The earlier write may have ended "unconfirmed".
    await confirmConfigFileSurvives(recordPath, operations);
    return recorded;
  }
  const entry: HostRecordEntry = { number: last + 1, at: new Date().toISOString(), ...move, outcome: "open" };
  if (running !== undefined) throw new Error(`Moving ${running.role} to ${running.machine} (number ${running.number}).`);
  if (entry.number <= last) throw new Error(`The last ${entry.role} entry is number ${last}, so number ${entry.number} can't be added.`);
  await saveEntries(recordPath, record, [...entries, entry], { flushFolder: true }, operations);
  return entry;
}

/** Each outcome and the only one it may follow. From "started" on the new machine may hold newer data, so nothing goes back. */
const OUTCOME_BEFORE = { started: "open", done: "started", "went-back": "open" } as const;

/** Changes what became of a move. Repeating an outcome changes nothing. */
export async function recordMoveOutcome({ role, number, expectedAt }: MoveReference & { expectedAt?: string }, outcome: keyof typeof OUTCOME_BEFORE,
  environment: ConfigEnvironment = process.env, operations?: ConfigWriteOperations): Promise<void> {
  const { recordPath } = resolveHostRecordPaths(environment);
  const record = await readHostFile(recordPath, recordSchema);
  const entry = record?.entries.find((candidate) => candidate.role === role && candidate.number === number);
  if (record === undefined || entry === undefined) throw new Error(`No ${role} entry has number ${number}.`);
  if (expectedAt !== undefined && (entry.at !== expectedAt || record.entries.findLast(candidate => candidate.role === role) !== entry)) {
    throw new Error(`The host record changed. Check the current ${role} move.`);
  }
  if (entry.outcome === outcome) return confirmConfigFileSurvives(recordPath, operations);
  if (entry.outcome !== OUTCOME_BEFORE[outcome]) throw new Error(`The ${role} move ${number} is ${entry.outcome}, so it can't become ${outcome}.`);
  await saveEntries(recordPath, record, record.entries.map((candidate) => candidate === entry ? withOutcome(entry, outcome) : candidate), { flushFolder: true }, operations);
}

type Outcome = HostRecordEntry["outcome"];
export type MoveReference = Pick<HostRecordEntry, "role" | "number">;
const mayBecome = (from: Outcome, to: Outcome): boolean => from === to || (to !== "open" && mayBecome(from, OUTCOME_BEFORE[to]));

/** After a restore a number can be given twice, so a number alone doesn't name a move. */
export const isSameMove = (one: Omit<HostRecordEntry, "outcome">, other: Omit<HostRecordEntry, "outcome">) =>
  one.role === other.role && one.number === other.number && one.machine === other.machine && one.previousMachine === other.previousMachine && one.at === other.at;

export function moveRecordHolder(move: HostRecordEntry, entries: readonly HostRecordEntry[]): string | null {
  if (move.role === "host") return move.previousMachine;
  const host = entries.findLast(({ role, outcome }) => role === "host" && outcome !== "went-back");
  return host?.outcome === "done" ? host.machine : null;
}

/** A confirmed loss requires a higher number because the destination may already hold the started entry. */
export async function recordLostMove(expected: HostRecordEntry, environment: ConfigEnvironment, operations?: ConfigWriteOperations): Promise<HostRecordEntry> {
  const nodeId = await configuredNodeId(environment);
  const { recordPath } = resolveHostRecordPaths(environment);
  const record = await readHostFile(recordPath, recordSchema);
  const entry = record?.entries.findLast(({ role }) => role === expected.role);
  if (record === undefined || entry === undefined || entry.outcome !== "started" || !isSameMove(entry, expected)) {
    throw new Error("The started move changed. Check cairn role-move status again.");
  }
  if (entry.previousMachine === null || entry.previousMachine === entry.machine || moveRecordHolder(entry, record.entries) !== nodeId) {
    throw new Error("The machine that holds the record must recover this move.");
  }
  const restored: HostRecordEntry = { role: entry.role, number: entry.number + 1, machine: entry.previousMachine, previousMachine: entry.machine,
    at: new Date().toISOString(), by: userInfo().username, how: "terminal", outcome: "done" };
  const entries = record.entries.map(candidate => candidate === entry ? withOutcome(entry, "done") : candidate);
  await saveEntries(recordPath, record, [...entries, restored], { flushFolder: true }, operations);
  return restored;
}

/** Ends this machine's running move as the host says it ended. Returns whether the record changed: only the same move, and never backwards. */
export async function endRunningMove({ role, number, machine, at, outcome }: EndedMove, environment: ConfigEnvironment = process.env, operations?: ConfigWriteOperations): Promise<boolean> {
  const { recordPath } = resolveHostRecordPaths(environment);
  const record = await readHostFile(recordPath, recordSchema);
  const running = runningMove(record?.entries ?? []);
  if (record === undefined || running === undefined || !isSameMove(running, { ...running, role, number, machine, at }) || !mayBecome(running.outcome, outcome)) return false;
  await saveEntries(recordPath, record, record.entries.map((entry) => entry === running ? withOutcome(entry, outcome) : entry), { flushFolder: true }, operations);
  return true;
}

/** A copy says something that the host's record doesn't, so it is never written over. */
export class RecordMisfit extends Error {
  public readonly role: RoleNumber["role"];
  public readonly number: number;
  /** The machine that runs the role by that copy's word. */
  public readonly runsOn: string | null;
  public constructor({ role, number, machine, outcome }: HostRecordEntry, entries: readonly HostRecordEntry[]) {
    super(`its record says ${role} ${number} to ${machine} is ${outcome}, which doesn't fit the host's.`);
    this.role = role;
    this.number = number;
    this.runsOn = entries.findLast((entry) => entry.role === role && (entry.outcome === "started" || entry.outcome === "done"))?.machine ?? null;
  }
}

/**
 * A copy's entries once it follows `target`, the host's entries as they are to be; throws RecordMisfit if one doesn't fit.
 * An entry fits if it can still become the host's, or if the host has a higher "done" one: the guide has a person write
 * that after a restore. `move` is the running one, and its own entry never counts for that.
 */
export function followRecord(entries: readonly HostRecordEntry[], target: readonly HostRecordEntry[], move: MoveReference): HostRecordEntry[] {
  const fits = (entry: HostRecordEntry) => target.some((decided) => decided.role === entry.role && (isSameMove(decided, entry) ? mayBecome(entry.outcome, decided.outcome)
    : decided.outcome === "done" && decided.number > entry.number && (decided.role !== move.role || decided.number !== move.number)));
  // The highest number: the guide has a person record one above the number they are told.
  const misfit = entries.findLast((entry) => !fits(entry));
  if (misfit !== undefined) throw new RecordMisfit(misfit, entries);
  // A move of the gateways tells a copy without a host entry nothing about the host. The next host needs both roles.
  return target.filter(({ role }) => role === move.role || move.role === "host" || entries.some((entry) => entry.role === role));
}

/** Makes this machine's record follow the host's in one write, so that it never has an old word without the newer entry. */
export async function saveRecordCopy(target: readonly HostRecordEntry[], move: MoveReference, environment: ConfigEnvironment = process.env,
  operations?: ConfigWriteOperations): Promise<void> {
  const { recordPath } = resolveHostRecordPaths(environment);
  const record = await readHostFile(recordPath, recordSchema);
  const entries = followRecord(record?.entries ?? [], target, move);
  if (isDeepStrictEqual(entries, record?.entries ?? [])) return record === undefined ? undefined : confirmConfigFileSurvives(recordPath, operations);
  await saveEntries(recordPath, record, entries, { flushFolder: true }, operations);
}

export async function writeHostFault(machine: string, number: number, environment: ConfigEnvironment = process.env): Promise<HostStanding & { kind: "fault" }> {
  const { faultPath } = resolveHostRecordPaths(environment);
  const fault: HostFault = { version: 1, machine, number, at: new Date().toISOString() };
  await writeConfigFileAtomically(faultPath, `${JSON.stringify(fault, null, 2)}\n`, { replaceExisting: true });
  return { kind: "fault", machine, number, at: fault.at, path: faultPath };
}

/** The host that took the report of this fault, or undefined. Throws for a file that exists and can't be read. */
export async function readFaultTaker({ number, at }: Pick<HostFault, "number" | "at">, environment: ConfigEnvironment = process.env): Promise<string | undefined> {
  const reported = await readHostFile(resolveHostRecordPaths(environment).reportedPath, reportedSchema);
  return reported?.at === at && reported.number === number ? reported.takenBy : undefined;
}

export async function saveFaultTaker({ machine, number, at }: Omit<HostFault, "version">, takenBy: string, environment: ConfigEnvironment = process.env): Promise<void> {
  const reported: z.infer<typeof reportedSchema> = { version: 1, machine, number, at, takenBy };
  await writeConfigFileAtomically(resolveHostRecordPaths(environment).reportedPath, `${JSON.stringify(reported, null, 2)}\n`, { replaceExisting: true });
}
