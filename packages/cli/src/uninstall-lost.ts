import { readdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { resolveFleetStatePath, type ConfigEnvironment } from "@cairn/contract/config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { HOST_STATE } from "@cairn/contract/host-state-list";
import type { ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import { dockerAvailable } from "./model-gateway-install.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { readOptionalText } from "./optional-text.ts";
import { resolveReviewStorePath } from "@cairn/review-store";
import { contains, entryAt, pathErrorReason, plainRealpath, resolvedPath } from "./uninstall-files.ts";
import { BALANCER_SIGN_OUT, previewGateway } from "./uninstall-gateway.ts";
import { cacheFolder } from "./uninstall-layout.ts";
import { removalCommand, type KeptPath, type StateEntry, type StatePlan } from "./uninstall-state.ts";
import { appKeysGo, savedKeys, type SavedKey } from "./uninstall-vaults.ts";

type Places = Readonly<{ histories: readonly string[]; fleetStates: readonly string[] }>;
type Store = Readonly<{ name: string; path: string; files: readonly string[]; guarded: readonly string[]; /** Why it could not be looked at. */ unread?: string }>;
type Fleet = Readonly<{ path: string; stores: readonly Store[] }>;

/**
 * What a person entered, worked out once before anything is planned. The plan, both lists and the delete command use it,
 * and no removal touches a `guarded` path.
 */
export type PersonalData = Readonly<{
  histories: readonly Store[]; fleets: readonly Fleet[]; keys: readonly SavedKey[]; guarded: readonly string[];
  /** Tells a later run, which may find no config, where the `custom` files are. */
  note: Readonly<{ path: string; custom: readonly string[]; places: Places }>;
}>;

const suffixOf = (name: string): string => HOST_STATE.find((entry) => entry.name === name)!.path;
const FLEET_NAMES = new Map([["operator-asks", "asks"], ["operator-rulings", "rulings"], ["tracked-work", "tracked work"], ["ask-output", "asks"]]);
const OTHER_RECORDS = "other agent records";
const FLEET_STORES = HOST_STATE.filter(({ root, kind }) => root === "fleet" && kind === "sqlite");
const sqliteFiles = (path: string) => [path, `${path}-wal`, `${path}-shm`, `${path}-journal`];
const realPath = (path: string) => resolvedPath(path, plainRealpath).catch(() => path);
const absolute = (paths: readonly (string | undefined)[]) => [...new Set(paths.filter((path): path is string => path !== undefined && isAbsolute(path)))];

async function readNote(path: string): Promise<Places> {
  const text = await readOptionalText(path);
  if (text === undefined) return { histories: [], fleetStates: [] };
  const isPaths = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
  let cause: unknown;
  try {
    const { histories, fleetStates } = JSON.parse(text) as Record<string, unknown>;
    if (isPaths(histories) && isPaths(fleetStates)) return { histories, fleetStates };
  } catch (error) { cause = error; }
  throw new Error(`cannot read ${path}, which names data to keep`, { cause });
}

/** A store is a file: a path that names a folder would keep all that is in it. */
async function isFolder(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory(); }
  catch (error) { if (["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return false; throw error; }
}

async function storeAt(name: string, path: string): Promise<Store> {
  try {
    const files: string[] = [], guarded: string[] = [];
    for (const file of sqliteFiles(path)) {
      const there = await entryAt(file) !== undefined;
      if (there && await isFolder(file)) continue;
      guarded.push(file);
      if (there) files.push(file);
    }
    return { name, path, files, guarded };
  } catch (error) { return { name, path, files: [], guarded: [], unread: pathErrorReason(error) }; }
}

/** One spelling for each real place, so a linked folder is not listed twice. */
async function distinct<T extends Readonly<{ path: string }>>(items: readonly T[]): Promise<T[]> {
  const found = new Map<string, T>();
  for (const item of items) {
    const real = await realPath(item.path);
    if (!found.has(real)) found.set(real, item);
  }
  return [...found.values()];
}

export async function personalData(environment: ConfigEnvironment & NodeJS.ProcessEnv, home: string, cairnState: string,
  configured: Readonly<{ history?: string | undefined; fleetState?: string | undefined }>): Promise<PersonalData> {
  const notePath = join(cacheFolder(home), "kept-by-uninstall.json");
  const noted = await readNote(notePath);
  const usual = [resolveReviewStorePath({}, home), resolveFleetStatePath(undefined, environment)];
  const places: Places = { histories: absolute([configured.history, resolveReviewStorePath(environment, home), usual[0], ...noted.histories]),
    fleetStates: absolute([configured.fleetState, usual[1], ...noted.fleetStates]) };
  const histories = await Promise.all(places.histories.map((path) => storeAt("review history", path)));
  const fleets = await Promise.all(places.fleetStates.map(async (path) => ({ path,
    stores: await Promise.all(FLEET_STORES.map((entry) => storeAt(FLEET_NAMES.get(entry.name) ?? OTHER_RECORDS, `${path}${entry.path}`))) })));
  const keys = await savedKeys(cairnState);
  return { histories: await distinct(histories), fleets: await distinct(fleets), keys,
    // Side files that appear after this are the person's too. An unread place inside a removed folder stops the plan's walk.
    guarded: [...[...histories, ...fleets.flatMap(({ stores }) => stores)].flatMap((store) => store.guarded), ...keys.map(({ path }) => path)],
    note: { path: notePath, places, custom: [...histories, ...fleets.filter(({ path }) => !usual.includes(path)).flatMap(({ stores }) => stores)]
      .filter(({ path }) => !usual.includes(path)).flatMap(({ files }) => files) } };
}

/** Needed only for data inside a folder uninstall empties: without its config, the next run would delete it there. */
export async function keptNote({ note }: PersonalData, removed: readonly StateEntry[]): Promise<KeptPath[]> {
  const files = await Promise.all(note.custom.map(realPath));
  for (const { path } of removed) {
    const folder = await realPath(path);
    if (files.some((file) => contains(folder, file))) return [{ path: note.path, reason: "it names your data", listed: true, arriving: true }];
  }
  return [];
}

const noteStays = (state: StatePlan) => state.kept.some(({ arriving }) => arriving === true);

/** Written before the first change, so a run that stops anywhere after it leaves the places for the next one. */
export async function writeNote(personal: PersonalData | undefined, state: StatePlan): Promise<void> {
  if (personal === undefined || !noteStays(state)) return;
  const { path, places } = personal.note;
  try { await writeConfigFileAtomically(path, `${JSON.stringify(places)}\n`, { replaceExisting: true }); }
  catch (cause) { throw new Error(`cannot write ${path}, which the next run needs to keep your data: ${pathErrorReason(cause)}`, { cause }); }
}

/** Whether a removal reaches the folder's real place; removing a link leaves what it points to. */
async function goes(folder: string, removing: readonly string[]): Promise<boolean> {
  for (const path of removing) {
    const entry = await entryAt(path);
    if (entry === undefined || entry.isSymbolicLink()) continue;
    const from = await realPath(path);
    if (contains(from, folder) || contains(folder, from)) return true;
  }
  return false;
}

const uncheckedLine = (what: string, path: string, reason: string) => `Could not check ${what} at ${path}: ${reason}.`;

type Gateways = readonly Readonly<{ gateway: ModelGatewayInstallRecord | undefined; docker: ModelGatewayDockerAdapter }>[];
type Lists = Readonly<{ kept: string[]; files: string[]; unchecked: string[]; lost: string[] }>;

function listFleet({ path, stores }: Fleet, { kept, files, unchecked }: Lists): void {
  for (const store of stores) if (store.unread !== undefined) unchecked.push(uncheckedLine(`your ${store.name}`, store.path, store.unread));
  const found = stores.filter((store) => store.files.length > 0);
  files.push(...found.flatMap((store) => store.files));
  const names = [...new Set([...FLEET_NAMES.values(), OTHER_RECORDS])].filter((name) => found.some((store) => store.name === name)).join(", ");
  if (names !== "") kept.push(`  ${names[0]!.toUpperCase()}${names.slice(1)}: ${dirname(path)}`);
}

async function listImages(folder: string, removing: readonly string[], { kept, files, unchecked, lost }: Lists): Promise<void> {
  try { if ((await readdir(folder)).length === 0) return; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") unchecked.push(uncheckedLine("chat and answer images", folder, pathErrorReason(error)));
    return;
  }
  const real = await realPath(folder);
  if (await goes(real, removing)) { lost.push(`  Chat and answer images: ${folder}`); return; }
  kept.push(`  Chat and answer images: ${real}`);
  files.push(real);
}

async function listGateways(gateways: Gateways, { unchecked, lost }: Lists): Promise<void> {
  const answers = new Set<boolean>();
  for (const { gateway, docker } of gateways) if ((await previewGateway(gateway, docker)).includes(BALANCER_SIGN_OUT)) answers.add(await dockerAvailable(docker));
  if (answers.has(true)) lost.push("  Model gateway sign-ins");
  // Uninstall leaves the volumes of a Docker that does not answer.
  if (answers.has(false)) unchecked.push("Could not check the model gateway sign-ins: Docker did not answer.");
}

/** What stays of the person's, what could not be checked, then what is deleted for good: that list goes last, next to the question. */
export async function keptAndLostLines(personal: PersonalData, state: StatePlan, replayed: readonly string[], gateways: Gateways,
  cairnState: string, platform: NodeJS.Platform): Promise<string[]> {
  const lists: Lists = { kept: [], files: [], unchecked: [], lost: [] };
  const { kept, files, unchecked, lost } = lists;
  for (const store of personal.histories) {
    if (store.unread !== undefined) unchecked.push(uncheckedLine(`your ${store.name}`, store.path, store.unread));
    else if (store.files.length > 0) kept.push(`  Review history: ${store.path}`);
    files.push(...store.files);
  }
  for (const fleet of personal.fleets) listFleet(fleet, lists);
  for (const { path } of personal.fleets) await listImages(`${path}${suffixOf("images")}`, [...state.remove, ...replayed], lists);
  if (noteStays(state)) files.push(personal.note.path);
  if (files.length > 0) kept.push(`  To delete them for good: ${removalCommand([...new Set(files)], platform)}`);
  for (const key of personal.keys) kept.push(`  ${key.name}: ${key.path}`);
  if (personal.keys.length > 0) {
    const entries = platform === "darwin" ? personal.keys.map(({ keychain: { host, account } }) => `security delete-internet-password -s ${host} -a ${account}; `) : [];
    kept.push(`  To delete the saved keys: ${entries.join("")}${removalCommand(personal.keys.map(({ path }) => path), platform)}`);
  }
  if (await appKeysGo(state, cairnState)) lost.push("  GitHub app keys");
  await listGateways(gateways, lists);
  return [...kept.length === 0 ? [] : ["Kept:", ...kept], ...unchecked, ...lost.length === 0 ? [] : ["Deleted for good:", ...lost]];
}
