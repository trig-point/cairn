import { readdir, readlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { resolveFleetStatePath, type ConfigEnvironment } from "@cairn/contract/config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { VAULT_DIRECTORIES } from "@cairn/contract";
import { HOST_STATE, LEFT_BY_A_RESTORE } from "@cairn/contract/host-state-list";
import type { ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import { dockerAvailable } from "./model-gateway-install.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { readOptionalText } from "./optional-text.ts";
import { resolveReviewStorePath } from "@cairn/review-store";
import { contains, directoryNames, entryAt, entryPlace, pathErrorReason } from "./uninstall-files.ts";
import { BALANCER_SIGN_OUT, previewGateway } from "./uninstall-gateway.ts";
import { cacheFolder, KEPT_PICTURES, SENT_IMAGES_SUFFIX, withJournals } from "./uninstall-layout.ts";
import { removalCommand, type KeptPath, type PersonalPaths, type StateEntry, type StatePlan } from "./uninstall-state.ts";
import type { ReplayPlan } from "./uninstall-receipt.ts";
import { holdsKeys, lostKeys } from "./uninstall-vaults.ts";

/**
 * One of the person's places, looked at once: the path as named, where each link on the way lies, and where the way ends.
 * `lost`: a link leads to nothing. `behind`: a link other than those above the home folder is on the way.
 */
type Place = Readonly<{ path: string; links: readonly string[]; behind: boolean; real: string; state: "file" | "folder" | "absent" | "lost" | "unread"; reason?: string }>;

type Places = Readonly<{ histories: readonly string[]; fleetStates: readonly string[] }>;
type Store = Readonly<{ name: string; places: readonly Place[] }>;
type Fleet = Readonly<{ path: string; stores: readonly Store[]; /** The folder itself, then what a restore kept of it with a changed store. */ images: readonly Place[] }>;

/**
 * What a person entered, worked out once before anything is planned. The plan, both lists and the delete command use it,
 * and no removal touches a `guarded` path.
 */
export type PersonalData = PersonalPaths & Readonly<{
  histories: readonly Store[]; fleets: readonly Fleet[];
  /** Tells a later run, which may find no config, where the places are that only the config or a variable names; `custom` holds their links and files. */
  note: Readonly<{ place: Place; custom: readonly string[]; places: Places }>;
}>;

const FLEET_NAMES = new Map([["operator-asks", "asks"], ["operator-rulings", "rulings"], ["tracked-work", "tracked work"], ["ask-output", "asks"]]);
const OTHER_RECORDS = "other agent records";
const FLEET_STORES = HOST_STATE.filter(({ root, kind }) => root === "fleet" && kind === "sqlite");
const MOST_LINKS = 40;

const namesOf = (path: string) => path.slice(parse(path).root.length).split(sep).filter((name) => name !== "");

async function placeAt(path: string, aboveHome: readonly string[] = []): Promise<Place> {
  const links: string[] = [];
  let at = parse(path).root, ahead = namesOf(path), named = ahead.length;
  const end = (real: string, state: Place["state"], reason?: string): Place =>
    ({ path, links, behind: links.some((link) => !aboveHome.includes(link)), real, state, ...reason === undefined ? {} : { reason } });
  try {
    for (let hops = 0, folder = true; ; ) {
      const [name, ...rest] = ahead;
      if (name === undefined) return end(at, folder ? "folder" : "file");
      const next = join(at, name), entry = await entryAt(next);
      // More names ahead than the path has left: the missing one is a link's.
      if (entry === undefined) return end(join(next, ...rest), ahead.length > named ? "lost" : "absent");
      named = Math.min(named, rest.length);
      if (!entry.isSymbolicLink()) { at = next; ahead = rest; folder = entry.isDirectory(); continue; }
      links.push(next);
      if (++hops > MOST_LINKS) return end(next, "lost");
      const target = resolve(at, await readlink(next));
      at = parse(target).root;
      ahead = [...namesOf(target), ...rest];
    }
  } catch (error) { return end(join(at, ...ahead), "unread", pathErrorReason(error)); }
}

const RESTORED = new RegExp(`^(?:-wal|-shm|-journal)?${LEFT_BY_A_RESTORE}$`, "u");

/** The files beside `path` whose name goes on with `end`. A folder that can't be read is an unread place. */
async function beside(path: string, end: RegExp, aboveHome: readonly string[]): Promise<Place[]> {
  const folder = dirname(path), name = basename(path);
  try {
    const names = (await directoryNames(folder)).filter((each) => each.startsWith(name) && end.test(each.slice(name.length)));
    return await Promise.all(names.map((each) => placeAt(join(folder, each), aboveHome)));
  } catch (error) { return [{ path: folder, links: [], behind: false, real: folder, state: "unread", reason: pathErrorReason(error) }]; }
}

/** Whether something of the person's is there, or may be behind a link that leads nowhere now. A store is a file, never a folder. */
const holds = (place: Place) => place.state !== "absent" && place.state !== "folder";
const isThere = (place: Place) => place.state === "file";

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

/** One entry for each real place, so a linked folder is not listed twice. */
function distinct<T>(items: readonly T[], real: (item: T) => string): T[] {
  return items.filter((item, index) => items.findIndex((other) => real(other) === real(item)) === index);
}

/** What the config names, read before its schema: an invalid config is still the person's word on where their data is. */
export function configuredPlaces(text: string | undefined): Readonly<{ history?: unknown; fleetState?: unknown }> {
  type Loose = { reviewHistory?: { databasePath?: unknown }; sidecar?: { fleet?: { statePath?: unknown } } } | null;
  if (text === undefined) return {};
  let config: Loose;
  try { config = JSON.parse(text) as Loose; } catch (error) { if (error instanceof SyntaxError) return {}; throw error; }
  return { history: config?.reviewHistory?.databasePath, fleetState: config?.sidecar?.fleet?.statePath };
}

/** A relative path means another file in each program's folder, so uninstall stops instead of guessing. */
function fullPath(name: string, value: unknown): string[] {
  if (typeof value !== "string") return [];
  if (!isAbsolute(value)) throw new Error(`${name} is not a full path: "${value}". Set a full path, or remove it, and run uninstall again`);
  return [value];
}

export async function personalData(environment: ConfigEnvironment & NodeJS.ProcessEnv, home: string,
  configured: ReturnType<typeof configuredPlaces>): Promise<PersonalData> {
  const notePath = join(cacheFolder(home), "kept-by-uninstall.json");
  const usual = [resolveReviewStorePath({}, home), resolveFleetStatePath(undefined, environment)] as const;
  const named = { histories: [...fullPath("reviewHistory.databasePath", configured.history), ...fullPath("CAIRN_REVIEW_DB", environment.CAIRN_REVIEW_DB)],
    fleetStates: fullPath("sidecar.fleet.statePath", configured.fleetState) };
  const noted = await readNote(notePath);
  const places: Places = { histories: [...new Set([...named.histories, usual[0], ...noted.histories.filter(isAbsolute)])],
    fleetStates: [...new Set([...named.fleetStates, usual[1], ...noted.fleetStates.filter(isAbsolute)])] };
  const aboveHome = (await placeAt(home)).links;
  const storeAt = async (name: string, path: string): Promise<Store> => ({ name, places: [...await Promise.all(withJournals(path).map((file) => placeAt(file, aboveHome))), ...await beside(path, RESTORED, aboveHome)] });
  const histories = await Promise.all(places.histories.map((path) => storeAt("review history", path)));
  const fleets = await Promise.all(places.fleetStates.map(async (path) => ({ path, images: [await placeAt(`${path}${SENT_IMAGES_SUFFIX}`, aboveHome), ...await beside(path, KEPT_PICTURES, aboveHome)],
    stores: await Promise.all(FLEET_STORES.map((entry) => storeAt(FLEET_NAMES.get(entry.name) ?? OTHER_RECORDS, `${path}${entry.path}`))) })));
  const linked = ({ images }: Fleet) => images.filter(({ links, state }) => links.length > 0 && state !== "absent");
  const kept = (stores: readonly Store[]) => stores.flatMap((store) => store.places).filter(holds);
  const files = [...histories, ...fleets.flatMap(({ stores }) => stores)].flatMap((store) => store.places);
  const custom = [...kept(histories.filter(({ places: [main] }) => main!.path !== usual[0])),
    ...fleets.filter(({ path }) => path !== usual[1]).flatMap((fleet) => [...kept(fleet.stores), ...linked(fleet).filter(({ behind }) => behind)])];
  return { histories: distinct(histories, ({ places: [main] }) => main!.real), fleets: distinct(fleets, ({ images: [main] }) => main!.real),
    // Side files that appear after this are the person's too. What can't be read is kept by the links that lead there.
    guarded: files.filter(({ state }) => state !== "folder" && state !== "unread").flatMap(({ path, real }) => [path, real]),
    links: [...new Set([...files.filter(holds), ...fleets.flatMap(linked)].flatMap(({ links }) => links))],
    note: { place: await placeAt(notePath, aboveHome), places, custom: custom.flatMap(({ links, real }) => [...links, real]) } };
}

/** Needed only for data or a link inside a folder uninstall empties: without its config, the next run would delete it there. */
export async function keptNote({ note }: PersonalData, removed: readonly StateEntry[]): Promise<KeptPath[]> {
  for (const { path } of removed) {
    const folder = await entryPlace(path);
    if (note.custom.some((file) => contains(folder, file))) return [{ path: note.place.path, reason: "it names your data", listed: true, arriving: true }];
  }
  return [];
}

const noteArrives = (kept: readonly KeptPath[]) => kept.some(({ arriving }) => arriving === true);

/** What no removal may reach; the small file counts, with the links on its way, when this run writes it. */
export function personalPaths({ guarded, links, note }: PersonalData, kept: readonly KeptPath[]): PersonalPaths {
  return { guarded, links: noteArrives(kept) ? [...links, ...note.place.links] : links };
}

/** Written before the first change, so a run that stops anywhere after it leaves the places for the next one. */
export async function writeNote(personal: PersonalData | undefined, state: StatePlan): Promise<void> {
  if (personal === undefined || !noteArrives(state.kept)) return;
  const { place: { path }, places } = personal.note;
  try { await writeConfigFileAtomically(path, `${JSON.stringify(places)}\n`, { replaceExisting: true }); }
  catch (cause) { throw new Error(`cannot write ${path}, which the next run needs to keep your data: ${pathErrorReason(cause)}`, { cause }); }
}

const uncheckedLine = (what: string, { path, reason }: Place) => `Could not check ${what} at ${path}: ${reason ?? "unknown"}.`;

type Gateways = readonly Readonly<{ gateway: ModelGatewayInstallRecord | undefined; docker: ModelGatewayDockerAdapter; named: (line: string) => string }>[];
type Lists = Readonly<{ kept: string[]; files: string[]; unchecked: string[]; lost: string[] }>;

/** Names what stays. Only what lies at the place itself gets into the delete command, never what a link leads to. */
function listKept(what: string, shown: string, found: readonly Place[], { kept, files }: Lists): void {
  const direct = found.filter(({ behind }) => !behind);
  if (direct.length > 0) kept.push(`  ${what}: ${shown}`);
  if (direct.length < found.length) kept.push(`  ${what}, behind a link: ${shown}`);
  files.push(...direct.map(({ path }) => path));
}

function listUnread({ name, places }: Store, { unchecked }: Lists): void {
  const unread = places.find(({ state }) => state === "unread");
  if (unread !== undefined) unchecked.push(uncheckedLine(`your ${name}`, unread));
}

function listFleet({ path, stores }: Fleet, lists: Lists): void {
  for (const store of stores) listUnread(store, lists);
  for (const behind of [false, true]) {
    const found = stores.map(({ name, places }) => ({ name, there: places.filter((place) => isThere(place) && place.behind === behind) })).filter(({ there }) => there.length > 0);
    const names = [...new Set([...FLEET_NAMES.values(), OTHER_RECORDS])].filter((name) => found.some((store) => store.name === name)).join(", ");
    if (names !== "") listKept(`${names[0]!.toUpperCase()}${names.slice(1)}`, dirname(path), found.flatMap(({ there }) => there), lists);
  }
}

async function listImages(images: Place, removing: readonly string[], lists: Lists): Promise<void> {
  const what = "Chat and answer images";
  if (images.state === "absent" || images.state === "lost") return;
  if (images.state === "unread") { lists.unchecked.push(uncheckedLine("chat and answer images", images)); return; }
  try { if ((await readdir(images.real)).length === 0) return; }
  catch (error) { lists.unchecked.push(uncheckedLine("chat and answer images", { ...images, reason: pathErrorReason(error) })); return; }
  const removed = await Promise.all(removing.map(entryPlace));
  if (removed.some((path) => contains(path, images.real))) lists.lost.push(`  ${what}: ${images.path}`);
  else listKept(what, images.path, [images], lists);
}

/** What stays of the gateways, and whether the person can still choose to keep them. */
export type KeepChoice = Readonly<{ stays: readonly string[]; option: boolean }>;

/** `replayed`: a volume that only the install receipt still names. */
async function listGateways(gateways: Gateways, replayed: ReplayPlan["docker"], { unchecked, lost }: Lists, option: boolean): Promise<string[]> {
  const signIns = "  Model gateway sign-ins";
  const going: string[] = [];
  let unanswered = false, here = false;
  for (const [index, { gateway, docker, named }] of gateways.entries()) {
    if (!(await previewGateway(gateway, docker)).includes(BALANCER_SIGN_OUT)) continue;
    if (!await dockerAvailable(docker)) { unanswered = true; continue; }
    if (!going.includes(named(signIns))) going.push(named(signIns));
    here ||= index === 0;
  }
  if (going.length === 0 && replayed.some(({ object }) => object === "volume")) { going.push(signIns); here = true; }
  lost.push(...going);
  const wsl = gateways.some(({ docker }) => docker.commandPrefix?.startsWith("wsl.exe") === true);
  // The option keeps the present gateway only.
  const moved = gateways.slice(1).some(({ gateway }) => gateway !== undefined);
  const hint = !here || !option || wsl ? [] : [moved ? "To keep this machine's, add --keep-gateways." : "To keep them, add --keep-gateways."];
  // Uninstall leaves the volumes of a Docker that does not answer.
  if (unanswered) unchecked.push("Could not check the model gateway sign-ins: Docker did not answer.");
  return hint;
}

/** What stays of the person's, what could not be checked, then what is deleted for good: that list goes last, next to the question. */
export async function keptAndLostLines(personal: PersonalData, state: StatePlan, replay: Pick<ReplayPlan, "docker" | "state">, gateways: Gateways,
  cairnState: string, platform: NodeJS.Platform, keep: KeepChoice): Promise<string[]> {
  const lists: Lists = { kept: [], files: [], unchecked: [], lost: [] };
  const { kept, files, unchecked, lost } = lists;
  for (const history of personal.histories) {
    listUnread(history, lists);
    listKept("Review history", history.places[0]!.path, history.places.filter(isThere), lists);
  }
  for (const fleet of personal.fleets) listFleet(fleet, lists);
  for (const place of personal.fleets.flatMap(({ images }) => images)) await listImages(place, [...state.remove, ...replay.state.remove], lists);
  if (files.length > 0 && noteArrives(state.kept) && !personal.note.place.behind) files.push(personal.note.place.path);
  // Above the delete command, so that they do not read as part of it.
  kept.push(...keep.stays);
  if (files.length > 0) kept.push(`  To delete them for good: ${removalCommand([...new Set(files)], platform)}`);
  for (const keys of await lostKeys(state, cairnState)) lost.push(`  ${keys}`);
  const unplanned = VAULT_DIRECTORIES.map((directory) => join(cairnState, directory)).filter((folder) => !state.remove.includes(folder));
  for (const folder of unplanned) if (await holdsKeys(folder)) unchecked.push(`Could not check for saved keys at ${folder}.`);
  const hint = await listGateways(gateways, replay.docker, lists, keep.option);
  return [...kept.length === 0 ? [] : ["Kept:", ...kept], ...unchecked, ...hint, ...lost.length === 0 ? [] : ["Deleted for good:", ...lost]];
}
