import { GEMINI_VOLUME, geminiVolumeEndpointLine } from "./uninstall-gateway-warnings.ts";
import type { ProgressContext } from "./install-progress.ts";
import type { AdmissionClock } from "./admission-probe.ts";
import { installWait } from "./install-progress.ts";
import { admissionClock } from "./admission-probe.ts";
import { legacyCorpusGithub, type GithubCall } from "./uninstall-legacy-corpus.ts";
import { reportUninstallCommandFailure, runUninstallTool } from "./uninstall-command.ts";
import { rm, rmdir } from "node:fs/promises";
import { dirname, posix, win32 } from "node:path";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { IMAGE_ID, readReceipt, receiptPath, type InstallReceipt, type ReceiptEntry } from "@cairn/contract/install-receipt";
import { enabledTaskDefinitions, legacyWindowsTaskDefinitions, type createWindowsTaskServiceManager, type ServiceManager, type ServiceSpec, type ServiceTarget } from "@cairn/host-service";
import { isDeepStrictEqual } from "node:util";
import { parseGithubRepository } from "./backup/git.ts";
import { CAIRN_CREATED_LABEL } from "./model-gateway-install.ts";
import { readOptionalText } from "./optional-text.ts";
import { launcherKey } from "./launcher-source.ts";
import type { GitGlobalConfig, UserPath } from "./uninstall-bootstrap.ts";
import { contains, directoryNames, entryAt, qualifyPath } from "./uninstall-files.ts";
import { removeLineInPlace, withoutLastCopy } from "./uninstall-lines.ts";
import { applyState, planState, removalGuard, type RetainedOwnership, type KeptPath, type StatePlan } from "./uninstall-state.ts";
import { planTrust, previewTrust, undoTrust, type TrustUndo } from "./uninstall-trust.ts";
import type { ModelGatewayResourceRecord } from "./model-gateway-record.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { dockerServerUnreachable, leftoverDockerLine, foreignVolumeLine } from "./uninstall-docker.ts";
import { WSL_HOLDER_TASK } from "./setup-readiness-runtime.ts";
import { sameUserValue, type UserEnvironment } from "./windows-user-environment.ts";

type Entry<Kind extends ReceiptEntry["kind"]> = Extract<ReceiptEntry, { kind: Kind }>;

/** Runs a recorded cloudflared; only the CLI entry passes the real one, so without it a recorded tunnel is named, never deleted. */
export type TunnelDelete = (cloudflared: string, argumentsList: readonly string[]) => Promise<Readonly<{ exitCode: number; output: string }>>;

/** cloudflared's answer for a tunnel that is already gone: deleted by an earlier run that then stopped, or by hand in the dashboard. */
const TUNNEL_GONE = /has already been deleted/iu;

/** What the replay needs from the uninstall around it. */
export type ReplayContext = ProgressContext & Readonly<{
  clock?: Pick<AdmissionClock, "now" | "schedule">;
  environment: Readonly<{ HOME?: string; LOCALAPPDATA?: string; USERPROFILE?: string; CLAUDE_CONFIG_DIR?: string }>; platform: NodeJS.Platform; print: (line: string) => void;
  launchd: ServiceManager | undefined; docker: ModelGatewayDockerAdapter; git: GitGlobalConfig | undefined; userPath: UserPath | undefined;
  userEnvironment?: UserEnvironment | undefined;
  windowsHolder?: () => Readonly<{ manager: Pick<ReturnType<typeof createWindowsTaskServiceManager>, "inspect" | "render" | "remove">; spec: ServiceSpec }>;
  reportedDockerLeftovers?: Set<string>;
  github: GithubCall | undefined; deleteTunnel: TunnelDelete | undefined;
  removeAgentClis: boolean; ask: ((question: string) => Promise<boolean>) | undefined;
  /** Ids of the recorded tunnels `deleteRecordedTunnels` deleted before today's uninstall ran. */
  deletedTunnels: ReadonlySet<string>;
}>;

/** What today's uninstall planned, which the replay must not undo or repeat. */
export type ReplayBase = Readonly<{
  receiptOnly?: true;
  protectedRoots: readonly string[]; retained?: RetainedOwnership | undefined; kept: readonly KeptPath[]; planned: readonly string[]; roots: readonly string[];
  deletedKeyIds: readonly number[]; corpusRemote: string | undefined; host: boolean;
  retainedDeployKeyIds?: readonly number[] | undefined;
  /** The install record's containers and volumes. Its owner and ID outrank the receipt and the label, which a copied container carries too. */
  recordedDocker?: readonly ModelGatewayResourceRecord[];
  /** The known_hosts line today's uninstall removes from its own record, which the replay leaves to it. */
  knownHostsLine: Readonly<{ path: string; line: string }> | undefined;
  /** Services the install record lists, which today's uninstall removes; `bootstrapRoot` holds the Path entries it removes. */
  knownServices: readonly string[]; bootstrapRoot: string | undefined;
  /** The bootstrap's launcher folder and the launchers in it still as it wrote them, which today's uninstall removes; it keeps the rest. */
  launchers: Readonly<{ folder: string; owned: readonly string[] }> | undefined;
}>;

/** The receipt loaded before anything is removed (CAI-3269); `problems` are printed at the end and make the run exit 1. */
export type LoadedReceipt = Readonly<{ path: string | undefined; receipt: InstallReceipt | undefined; problems: readonly string[]; notices: readonly string[] }>;

const NO_RECEIPT: LoadedReceipt = { path: undefined, receipt: undefined, problems: [], notices: [] };

/**
 * Uninstall's first step. With no receipt and no pointer to one, as on an install made before receipts, nothing is planned and
 * uninstall runs as before. A pointer to a receipt that is gone, a cut-off last line and any unreadable line are problems.
 */
export async function loadReceipt(environment: ReplayContext["environment"], platform: NodeJS.Platform, pointer: string | undefined, alreadyRemovedAllowed = false): Promise<LoadedReceipt> {
  const expected = receiptPath(environment, platform);
  const path = pointer ?? expected;
  if (path === undefined) return NO_RECEIPT;
  const same = (left: string, right: string) => platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  if (expected === undefined || !same(path, expected)) {
    return { ...NO_RECEIPT, problems: [`The install record names ${path} as its install receipt, not ${expected ?? "the bootstrap folder's receipt"}; uninstall did not use it.`] };
  }
  try { await qualifyPath(path, []); }
  catch { return { ...NO_RECEIPT, problems: [`The install receipt ${path} is reached through a link or sits in a Git checkout; uninstall did not use it.`] }; }
  const receipt = await readReceipt(path);
  const problems: string[] = [];
  if (receipt === undefined) {
    if (pointer !== undefined && !alreadyRemovedAllowed) problems.push(`The install receipt ${path} is missing; uninstall removed only what it finds by name.`);
    return { path, receipt, problems, notices: [] };
  }
  // Cairn writes a receipt only with its first entry, so an empty one was cut down after install.
  if (pointer !== undefined && receipt.entries.length + receipt.runs.length + receipt.unreadable.length === 0) problems.push(`The install receipt ${path} is empty; uninstall removed only what it finds by name.`);
  const lines = receipt.unreadable.length;
  if (receipt.torn) problems.push(`The install receipt ${path} ends in a cut-off line; what it named may be left.`);
  for (const number of receipt.torn ? receipt.unreadable.slice(0, lines - 1) : receipt.unreadable) problems.push(`Line ${String(number)} of ${path} could not be read; what it named may be left.`);
  const notices = receipt.runs.filter(({ ended }) => !ended).map(({ at, writer }) => `The ${writer} run that started at ${at} did not finish; uninstall removes what it recorded.`);
  return { path, receipt, problems, notices };
}

/** The receipt's work that is still there, by phase. */
export type ReplayPlan = Readonly<{
  loaded: LoadedReceipt;
  services: readonly (Entry<"launchd"> | Entry<"windows-task">)[];
  /** `target` is what the removal names: a container's ID as inspected, so a replacement under the same name is never it. */
  docker: readonly (Entry<"docker"> & Readonly<{ target: string }>)[];
  lines: readonly Entry<"line">[]; segments: readonly Entry<"path-segment">[]; settings: readonly Entry<"git-config">[]; trust: readonly TrustUndo[];
  /** User-level values that still hold what install recorded; the value is read again just before the delete. */
  environment: readonly Entry<"windows-user-env">[];
  /** Set when this plan, and not the install record, removes the Gemini volume. */
  endpointLine?: string;
  state: StatePlan; agentClis: readonly Entry<"agent-cli">[]; remotes: readonly Entry<"remote">[];
  /** Left by design and printed for the person to act on; they never keep the receipt. */
  named: readonly string[];
  /** What could not be checked; each keeps the receipt for a rerun and makes the run exit 1. */
  failures: readonly string[];
}>;

const created = <T extends ReceiptEntry>(entries: readonly ReceiptEntry[], kinds: readonly T["kind"][]): T[] =>
  entries.filter((entry): entry is T => kinds.includes(entry.kind) && entry.ownership === "created");

const shared = <T extends ReceiptEntry>(entries: readonly ReceiptEntry[], kind: T["kind"]): T[] =>
  entries.filter((entry): entry is T => entry.kind === kind && entry.ownership === "shared");

type Notes = Readonly<{ named: string[]; failures: string[] }>;
const isWindowsHolder = (entry: ReceiptEntry, platform: NodeJS.Platform) =>
  platform === "win32" && entry.kind === "windows-task" && entry.taskName === WSL_HOLDER_TASK && entry.ownership === "created";

/** Plans each phase from what is still on the machine; the receipt itself is left out, because it goes last. */
export async function planReplay(loaded: LoadedReceipt, base: ReplayBase, context: ReplayContext): Promise<ReplayPlan> {
  const entries = loaded.receipt?.entries ?? [];
  const notes: Notes = { named: [], failures: [] };
  const docker = await planDocker(entries, base, context, notes);
  const named = base.recordedDocker?.some(({ name }) => name === GEMINI_VOLUME) === true;
  const endpointLine = !named && removesGeminiVolume(docker) ? await geminiVolumeEndpointLine(context.docker) : undefined;
  const lines = await planLines(entries, base, context, notes);
  const segments = await planSegments(entries, base, context, notes);
  const environment = await planUserEnvironment(entries, context, notes);
  const settings = await planSettings(entries, base, context, notes);
  const trust = await planTrust(entries, userHome(context), notes.named, notes.failures, base.retained, context.environment.CLAUDE_CONFIG_DIR);
  const services = await planServices(entries, base, context, notes);
  return { loaded, services, docker, lines, segments, environment, settings, trust,
    state: await planPaths(loaded, base, entries, notes.named, context.platform),
    agentClis: created<Entry<"agent-cli">>(entries, ["agent-cli"]), remotes: entries.filter((entry): entry is Entry<"remote"> => entry.kind === "remote"), ...notes,
    ...(endpointLine === undefined ? {} : { endpointLine }) };
}

async function planDocker(entries: readonly ReceiptEntry[], base: ReplayBase, context: ReplayContext, { named, failures }: Notes): Promise<ReplayPlan["docker"]> {
  const docker: (Entry<"docker"> & Readonly<{ target: string }>)[] = [];
  const reported = new Set(context.reportedDockerLeftovers);
  // Removed or named by the balancer removal, which reads the same record.
  const keptVolumes = new Set(base.recordedDocker?.flatMap((resource) => resource.kind === "container"
    ? resource.created ? [] : [resource.volume] : resource.created ? [resource.name] : []));
  const planned = created<Entry<"docker">>(entries, ["docker"]);
  // A container left here also keeps its volume, so containers go first.
  for (const entry of [...planned.filter(({ object }) => object === "container"), ...planned.filter(({ object }) => object !== "container")]) {
    if (entry.object === "volume" && keptVolumes.has(entry.name)) continue;
    const recorded = base.recordedDocker?.find(({ kind, name }) => kind === entry.object && name === entry.name);
    const leftover = leftoverDockerLine(entry.object, entry.name);
    if (reported.has(leftover)) continue;
    if (recorded?.created === false) { named.push(`Left Docker ${entry.object} ${entry.name}: Cairn did not create it.`); continue; }
    if (entry.object === "image" && entry.id === undefined) { named.push(`Kept image ${entry.name}: the install receipt has no ID for it; remove it with: docker image rm ${entry.name}`); continue; }
    const { found, target } = await dockerOwnership(context.docker, entry);
    if ((found === "cairn" || found === "theirs") && recorded?.kind === "container" && recorded.containerId !== undefined && target !== recorded.containerId) {
      // The balancer removal compares the ID as well and names this container.
      keptVolumes.add(recorded.volume);
    } else if (found === "cairn") docker.push({ ...entry, target });
    else if (found === "theirs" && entry.object === "volume") named.push(foreignVolumeLine(entry.name, context.docker.commandPrefix));
    else if (found === "theirs") named.push(`Left Docker ${entry.object} ${entry.name}: it no longer carries Cairn's label, so it is not the one install created.`);
    else if (found === "unreachable") {
      named.push(leftover);
      reported.add(leftover);
    } else if (found === "unchecked") failures.push(`Left Docker ${entry.object} ${entry.name}: Docker could not check it.`);
  }
  return docker;
}

/** The receipt names a container before Docker creates it, so it can prove one without an ID in the install record. */
export async function removeReceiptContainers(loaded: LoadedReceipt, recorded: ReadonlySet<string>, docker: ReplayContext["docker"],
  print: (line: string) => void, left: (line: string) => void): Promise<void> {
  const owned: (Entry<"docker"> & Readonly<{ target: string }>)[] = [];
  for (const entry of created<Entry<"docker">>(loaded.receipt?.entries ?? [], ["docker"])) {
    if (entry.object !== "container" || recorded.has(entry.name)) continue;
    const { found, target } = await dockerOwnership(docker, entry);
    if (found === "cairn") owned.push({ ...entry, target });
  }
  await removeDocker(owned, docker, print, left);
}

/** Setup's PATH line for the agent CLIs stays with them, as the bootstrap plan says, including when --remove-agent-clis removes them. */
async function planLines(entries: readonly ReceiptEntry[], base: ReplayBase, context: ReplayContext, { failures }: Notes): Promise<Entry<"line">[]> {
  const lines: Entry<"line">[] = [];
  const agentLines = agentFolders(context).map((folder) => `export PATH='${folder.replaceAll("'", "'\\''")}':"$PATH"`);
  const known = base.knownHostsLine;
  for (const entry of shared<Entry<"line">>(entries, "line").filter((line) => !agentLines.includes(line.text) && !(known?.path === line.path && known.line === line.text))) {
    if (await base.retained?.protects(entry.path)) continue;
    let text: string | undefined;
    try { text = await readOptionalText(entry.path); }
    catch { failures.push(`Could not read ${entry.path}; delete the line Cairn added by hand: ${entry.text}`); continue; }
    if (text !== undefined && withoutLastCopy(text, entry.text) !== undefined) lines.push(entry);
  }
  return lines;
}

/** One entry per name: the recorded value the live one still equals. A value not recorded by install is named and kept. */
async function planUserEnvironment(entries: readonly ReceiptEntry[], context: ReplayContext, { named, failures }: Notes): Promise<Entry<"windows-user-env">[]> {
  const recorded = context.platform === "win32" ? created<Entry<"windows-user-env">>(entries, ["windows-user-env"]) : [];
  const names = [...new Map(recorded.map((entry) => [entry.name.toLowerCase(), entry.name])).values()];
  const remove: Entry<"windows-user-env">[] = [];
  for (const name of names) {
    if (context.userEnvironment === undefined) { named.push(`Kept ${name} in your user environment variables; remove it in Environment Variables.`); continue; }
    const live = await context.userEnvironment(name, { action: "read" }).then((answer) => answer.value, () => null);
    if (live === null) { failures.push(`Your user environment variable ${name} could not be checked.`); continue; }
    if (live === undefined) continue;
    const match = recorded.find((entry) => sameUserValue(entry.name, name) && sameUserValue(entry.value, live));
    if (match === undefined) named.push(`Kept ${name}: it holds ${live}, which Cairn did not set.`);
    else remove.push(match);
  }
  return remove;
}

async function planSegments(entries: readonly ReceiptEntry[], base: ReplayBase, context: ReplayContext, { named, failures }: Notes): Promise<Entry<"path-segment">[]> {
  const segments: Entry<"path-segment">[] = [];
  const agents = context.removeAgentClis ? [] : agentFolders(context).map((folder) => folder.toLowerCase());
  for (const entry of context.platform === "win32" ? shared<Entry<"path-segment">>(entries, "path-segment").filter((segment) => !agents.includes(segment.segment.toLowerCase())) : []) {
    if (base.bootstrapRoot !== undefined && contains(base.bootstrapRoot.toLowerCase(), entry.segment.toLowerCase())) continue;
    if (context.userPath === undefined) { named.push(`Kept ${entry.segment} in your user Path; remove it in Environment Variables.`); continue; }
    const found = await context.userPath.entriesInside(entry.segment, false).catch(() => undefined);
    if (found === undefined) failures.push(`Your user Path could not be checked for ${entry.segment}.`);
    else if (found.some((segment) => segment.toLowerCase() === entry.segment.toLowerCase())) segments.push(entry);
  }
  return segments;
}

async function planSettings(entries: readonly ReceiptEntry[], base: ReplayBase, context: ReplayContext, { failures }: Notes): Promise<Entry<"git-config">[]> {
  if (base.retained !== undefined && await context.git?.isRetained?.(base.retained)) return [];
  const settings: Entry<"git-config">[] = [];
  for (const entry of shared<Entry<"git-config">>(entries, "git-config")) {
    const values = await context.git?.read(entry.key).catch(() => undefined);
    if (values === undefined) failures.push(`The Git setting ${entry.key} could not be checked; remove ${entry.value} from it by hand.`);
    else if (values.includes(entry.value)) settings.push(entry);
  }
  return settings;
}

async function planServices(entries: readonly ReceiptEntry[], base: ReplayBase, context: ReplayContext, { named }: Notes): Promise<ReplayPlan["services"]> {
  const services: (Entry<"launchd"> | Entry<"windows-task">)[] = [];
  for (const entry of created<Entry<"launchd"> | Entry<"windows-task">>(entries, ["launchd", "windows-task"])) {
    if (base.retained?.service(serviceLabel(entry)) || entry.kind === "launchd" && await base.retained?.protects(entry.plist)) continue;
    if (base.knownServices.some((name) => name.toLowerCase() === serviceLabel(entry).toLowerCase())) continue;
    if (entry.kind === "launchd" && context.launchd !== undefined) services.push(entry);
    else if (isWindowsHolder(entry, context.platform)) services.push(entry);
    else named.push(`Left service ${serviceLabel(entry)}: remove it ${entry.kind === "launchd" ? "with launchctl bootout" : "in Task Scheduler"} if it is still there.`);
  }
  return services;
}

const CAIRN_LABEL = CAIRN_CREATED_LABEL.split("=");

type DockerOwnership = Readonly<{ found: "cairn" | "theirs" | "absent" | "unchecked" | "unreachable"; target: string }>;

/**
 * A container or volume is Cairn's only while it still carries Cairn's label, and a container's `target` is its ID, read with the
 * label. An image is pulled, so it has no label: it is Cairn's while its recorded ID is there, and that ID is its `target`.
 * "No such" from Docker means it is gone.
 */
async function dockerOwnership(docker: ReplayContext["docker"], entry: Entry<"docker">): Promise<DockerOwnership> {
  const [key = "", value = ""] = CAIRN_LABEL;
  const format = { container: `{{.Id}} {{index .Config.Labels "${key}"}}`, volume: `{{index .Labels "${key}"}}`, image: "{{.Id}}" }[entry.object];
  let output;
  try { output = await docker.run([entry.object, "inspect", "--format", format, entry.object === "image" ? entry.id! : entry.name], "capture"); }
  catch { return { found: dockerServerUnreachable(docker) ? "unreachable" : "unchecked", target: entry.name }; }
  if (output.exitCode !== 0) {
    if (dockerServerUnreachable(docker, output)) return { found: "unreachable", target: entry.name };
    const absent = output.spawnErrorCode === undefined && /no such/iu.test(`${output.stderr ?? ""}${output.stdout}`);
    return { found: absent ? "absent" : "unchecked", target: entry.name };
  }
  if (entry.object === "image") return output.stdout.trim() === entry.id && IMAGE_ID.test(entry.id) ? { found: "cairn", target: entry.id } : { found: "unchecked", target: entry.name };
  const fields = output.stdout.trim().split(/\s+/u);
  const [id = "", label = ""] = entry.object === "container" ? fields : ["", ...fields];
  if (entry.object === "container" && !/^[0-9a-f]{12,64}$/iu.test(id)) return { found: "unchecked", target: entry.name };
  return { found: label === value ? "cairn" : "theirs", target: entry.object === "container" ? id : entry.name };
}

/**
 * A created folder goes whole unless it holds a pre-existing or shared entry, which stays with all it holds; the folder's
 * created entries then go one by one, and it and any shared folder go once empty. Nothing outside `roots` is touched.
 */
async function planPaths(loaded: LoadedReceipt, base: ReplayBase, entries: readonly ReceiptEntry[], named: string[], platform: NodeJS.Platform): Promise<StatePlan> {
  const layoutEntries: { path: string; kind: "tree" | "file" }[] = [];
  const folders: { path: string }[] = [];
  const notCreated: KeptPath[] = [];
  const paths = entries.filter((entry): entry is Entry<"folder" | "file"> => (entry.kind === "folder" || entry.kind === "file") && entry.path !== loaded.path);
  for (const entry of paths) {
    if (await base.retained?.inside(entry.path) || base.kept.some((kept) => kept.volume !== undefined && kept.path === entry.path)) continue;
    if (entry.ownership !== "created") notCreated.push({ path: entry.path, reason: keptReason(entry.ownership) });
    if (entry.ownership === "pre-existing") continue;
    const outcome = await pathOutcome(entry, base, platform);
    if (outcome === "skip") continue;
    if (outcome !== "plan") { named.push(outcome.named); notCreated.push(...outcome.kept); continue; }
    if (entry.kind === "folder") folders.push({ path: entry.path });
    if (removedWhole(entry, loaded.path)) layoutEntries.push({ path: entry.path, kind: entry.kind === "folder" ? "tree" : "file" });
  }
  return planState({ platform, entries: layoutEntries, folders: folders.sort((left, right) => right.path.length - left.path.length), protectedRoots: base.protectedRoots, retained: base.retained, removedEarlier: base.planned,
    kept: [...base.kept, ...notCreated, ...loaded.path === undefined ? [] : [{ path: loaded.path, reason: "the install receipt, removed last" }]] });
}

const keptReason = (ownership: ReceiptEntry["ownership"]) => ownership === "shared" ? "Cairn shares it" : "it was there before Cairn";

/** The receipt's own folder holds the receipt until the very end, so it is only ever removed once empty. */
const removedWhole = (entry: Entry<"folder" | "file">, receipt: string | undefined) =>
  entry.ownership === "created" && !(entry.kind === "folder" && receipt !== undefined && contains(entry.path, receipt));

type PathOutcome = "plan" | "skip" | Readonly<{ named: string; kept: readonly KeptPath[] }>;

/** "skip" when today's uninstall already decides it; a launcher it keeps by its digest also stays out of a folder removed whole. */
async function pathOutcome(entry: Entry<"folder" | "file">, base: ReplayBase, platform: NodeJS.Platform): Promise<PathOutcome> {
  if (!base.roots.some((root) => root !== entry.path && contains(root, entry.path))) return { named: `Left ${entry.path}: the install receipt names it, but it is outside the folders Cairn writes to.`, kept: [] };
  if (base.planned.some((path) => contains(path, entry.path))) return "skip";
  const key = (path: string) => launcherKey(platform, path);
  if (entry.kind === "file" && base.launchers !== undefined && key(entry.path) !== key(base.launchers.folder) && contains(base.launchers.folder, entry.path)) {
    return base.launchers.owned.some(path => key(path) === key(entry.path)) ? base.receiptOnly ? "plan" : "skip"
      : { named: `Kept ${entry.path}: it is not the launcher Cairn wrote.`, kept: [{ path: entry.path, reason: "it is not the launcher Cairn wrote" }] };
  }
  if (entry.kind === "file" && (await entryAt(entry.path))?.isDirectory() === true) return { named: `Left ${entry.path}: the install receipt names a file, but it is now a folder.`, kept: [] };
  return "plan";
}

/** True when the receipt asks for something today's uninstall did not plan. */
export function replayWork(plan: ReplayPlan): boolean {
  return plan.services.length + plan.docker.length + plan.lines.length + plan.segments.length + plan.environment.length + plan.settings.length + plan.trust.length
    + plan.state.remove.length + plan.agentClis.length + plan.failures.length > 0 || plan.remotes.some(deletableTunnel);
}

const deletableTunnel = (entry: Entry<"remote">) => entry.resource === "tunnel" && entry.ownership === "created" && entry.id !== undefined && entry.cloudflared !== undefined;

const serviceLabel = (entry: Entry<"launchd"> | Entry<"windows-task">) => entry.kind === "launchd" ? entry.label : entry.taskName;

export function previewReplay(plan: ReplayPlan, removeAgentClis: boolean): string[] {
  return [...plan.loaded.notices, ...plan.named, ...plan.failures,
    ...plan.services.map((entry) => `Would remove service ${serviceLabel(entry)} if it is still there.`),
    ...plan.docker.map(({ object, name }) => `Would remove Docker ${object} ${name}.`),
    ...(plan.endpointLine === undefined ? [] : [plan.endpointLine]),
    ...plan.lines.map(({ path, text }) => `Would remove the line Cairn added to ${path}: ${text}`),
    ...plan.segments.map(({ segment }) => `Would remove ${segment} from your user Path.`),
    ...plan.environment.map(({ name }) => `Would remove ${name} from your user environment variables.`),
    ...plan.settings.map(({ key, value }) => `Would remove ${value} from the Git setting ${key}.`),
    ...plan.trust.map(previewTrust),
    ...plan.state.remove.map((path) => `Would remove ${path}.`),
    ...plan.agentClis.map(({ cli, paths, kept = [] }) => paths.length === 0 ? `Would keep ${kept.join(", ")}: it was there before Cairn installed ${cli}.`
      : removeAgentClis ? `Would remove the ${cli} CLI that setup installed: ${paths.join(", ")}.`
      : `Would keep the ${cli} CLI that setup installed (${paths.join(", ")}); pass --remove-agent-clis to remove it.`),
    ...plan.remotes.filter(deletableTunnel).map(({ name }) => `Would delete the Cloudflare tunnel ${name}.`)];
}

/**
 * Runs the four phases after today's uninstall: services and containers, shared edits, files and folders, then off-machine
 * resources, whose recorded tunnels `deleteRecordedTunnels` already deleted. Returns false when something could not be undone;
 * the receipt then stays for a rerun.
 */
export async function applyReplay(plan: ReplayPlan, base: ReplayBase, context: ReplayContext): Promise<boolean> {
  const print = context.print;
  let failures = 0;
  const left = (line: string) => { print(line); failures++; };
  plan.loaded.notices.forEach(print);
  plan.named.forEach(print);
  plan.failures.forEach(left);
  const phase = (label: string, operation: () => Promise<void>) => installWait(context, label, context.clock ?? admissionClock,
    async () => { const before = failures; await operation(); return failures === before; }, result => result);
  await phase("Removing recorded services and containers", async () => {
    if (context.launchd !== undefined) await removeLaunchdServices(plan.services, context.launchd, base.retained, print, left);
    await removeDocker(plan.docker.filter(entry => !context.reportedDockerLeftovers?.has(leftoverDockerLine(entry.object, entry.name))), context.docker, print, left);
  });
  await phase("Undoing recorded shared edits", () => undoSharedEdits(plan, base, context, left));
  await phase("Removing recorded files and folders", () => removeRechecked(plan.state.remove, plan.state.folders, base, print, left));
  await removeAgentClis(plan, base, context, left);
  await phase("Checking recorded remote resources", () => removeRemotes(plan, base, context));
  return failures === 0;
}

async function removeLaunchdServices(services: ReplayPlan["services"], launchd: ServiceManager, retained: RetainedOwnership | undefined, print: (line: string) => void, left: (line: string) => void): Promise<void> {
  for (const entry of services) {
    if (entry.kind !== "launchd") continue;
    if (retained?.service(entry.label) || await retained?.protects(entry.plist)) continue;
    const target: ServiceTarget = { kind: "launchd", label: entry.label };
    const current = await launchd.inspect(target);
    if (current.status === "absent") continue;
    if (current.status === "present" && retained !== undefined) {
      const protectedDefinitions = await Promise.all(current.definitions.map(({ path }) => retained.protects(path)));
      if (protectedDefinitions.includes(true)) continue;
    }
    const removed = await launchd.remove(target);
    if (removed.outcome === "removed" && (await launchd.inspect(target)).status === "absent") print(`Removed service ${serviceLabel(entry)}.`);
    else left(`Left service ${serviceLabel(entry)}: it could not be removed (${removed.outcome}).`);
  }
}

export async function removeRecordedWindowsHolder(loaded: LoadedReceipt, context: ReplayContext, retained: RetainedOwnership | undefined): Promise<void> {
  if (retained?.service(WSL_HOLDER_TASK) || !loaded.receipt?.entries.some(entry => isWindowsHolder(entry, context.platform))) return;
  if (context.windowsHolder === undefined) throw new Error("Task Scheduler unavailable");
  if (await removeWindowsHolder(context.windowsHolder(), retained)) context.print(`Removed service ${WSL_HOLDER_TASK}.`);
}

async function removeWindowsHolder({ manager, spec }: ReturnType<NonNullable<ReplayContext["windowsHolder"]>>, retained: RetainedOwnership | undefined): Promise<boolean> {
  const current = await manager.inspect(spec.target);
  if (current.status === "absent") return false;
  const expected = await manager.render(spec);
  if (current.status !== "present" || expected.status !== "rendered") throw new Error(`Cannot verify ${WSL_HOLDER_TASK} ownership`);
  const live = enabledTaskDefinitions(current.definitions);
  const legacy = legacyWindowsTaskDefinitions(expected.definitions);
  if (!isDeepStrictEqual(live, enabledTaskDefinitions(expected.definitions))
    && (legacy === undefined || !isDeepStrictEqual(live, enabledTaskDefinitions(legacy)))) throw new Error(`Cannot verify ${WSL_HOLDER_TASK} ownership`);
  if (retained !== undefined && (await Promise.all(current.definitions.filter(({ path }) => !path.startsWith("windows-task:")).map(({ path }) => retained.protects(path)))).includes(true)) return false;
  const removed = await manager.remove(spec.target, current.definitions);
  if (removed.outcome !== "removed" || (await manager.inspect(spec.target)).status !== "absent") throw new Error(`Cannot confirm ${WSL_HOLDER_TASK} removal`);
  return true;
}

const removesGeminiVolume = (docker: ReplayPlan["docker"]): boolean =>
  docker.some(({ object, name }) => object === "volume" && name === GEMINI_VOLUME);

async function removeDocker(docker: ReplayPlan["docker"], adapter: ReplayContext["docker"], print: (line: string) => void, left: (line: string) => void): Promise<void> {
  const endpoints = removesGeminiVolume(docker) ? await geminiVolumeEndpointLine(adapter) : undefined;
  if (endpoints !== undefined) print(endpoints);
  for (const object of ["container", "volume", "image"] as const) for (const entry of docker.filter((item) => item.object === object)) {
    if (object === "volume" && !await volumeStillCairn(entry, adapter, print, left)) continue;
    const removed = await adapter.run(object === "container" ? ["container", "rm", "--force", entry.target] : [object, "rm", entry.target]).catch(() => undefined);
    if (removed?.exitCode === 0) print(`Removed Docker ${object} ${entry.name}.`);
    else if (object === "image" && imageKeptBecause(removed) !== undefined) print(`Kept image ${entry.name}: ${imageKeptBecause(removed)}.`);
    else left(`Left Docker ${object} ${entry.name}: docker ${object} rm failed.`);
  }
}

/** Why Docker refused an rm by ID for an image a container or another tag still uses, which uninstall only names; any other refusal keeps the receipt. */
function imageKeptBecause(removed: Awaited<ReturnType<ReplayContext["docker"]["run"]>> | undefined): string | undefined {
  const text = removed === undefined || removed.spawnErrorCode !== undefined ? "" : `${removed.stderr ?? ""}${removed.stdout}`;
  if (/is using its referenced image|image is being used by/iu.test(text)) return "in use";
  return /referenced in multiple repositories/iu.test(text) ? "another tag uses it" : undefined;
}

/**
 * A volume has no ID to bind to, so its label is read again just before a plain rm, which also refuses one in use. One
 * replaced under the same name between that read and the rm is still removed.
 */
async function volumeStillCairn(entry: Entry<"docker">, adapter: ReplayContext["docker"], print: (line: string) => void, left: (line: string) => void): Promise<boolean> {
  const { found } = await dockerOwnership(adapter, entry);
  if (found === "theirs") print(foreignVolumeLine(entry.name, adapter.commandPrefix));
  if (found === "unchecked" || found === "unreachable") left(`Left Docker volume ${entry.name}: Docker could not check it.`);
  return found === "cairn";
}

/** One path at a time, so a removal the guard refuses, such as one whose parent became a link after planning, is named and the rest still go. */
async function removeRechecked(paths: readonly string[], folders: readonly string[], base: ReplayBase, print: (line: string) => void,
  left: (line: string) => void): Promise<void> {
  for (const path of paths) {
    try { await applyState([path], base.protectedRoots, print, folders, base.retained); }
    catch (error) { left(`Kept ${path}: ${error instanceof Error ? error.message : String(error)}.`); }
  }
}

async function undoSharedEdits(plan: ReplayPlan, base: ReplayBase, context: ReplayContext, left: (line: string) => void): Promise<void> {
  await undoLines(plan.lines, base, context, left);
  for (const { segment } of plan.segments) {
    try { for (const entry of await context.userPath!.entriesInside(segment, true)) context.print(`Removed ${entry} from your user Path.`); }
    catch { left(`Could not remove ${segment} from your user Path; remove it in Environment Variables.`); }
  }
  for (const entry of plan.environment) await removeUserValue(entry, context, left);
  for (const { key, value } of plan.settings) await undoSetting(key, value, base, context, left);
  await undoTrust(plan.trust, userHome(context), context.print, left, base.retained, context.environment.CLAUDE_CONFIG_DIR);
}

/** Read again just before the delete, so a value changed since planning is kept; the delete verifies itself by read-back. */
async function removeUserValue({ name, value }: Entry<"windows-user-env">, context: ReplayContext, left: (line: string) => void): Promise<void> {
  try {
    const live = (await context.userEnvironment!(name, { action: "read" })).value;
    if (live === undefined) return;
    if (!sameUserValue(live, value)) { context.print(`Kept ${name}: it now holds ${live}, which Cairn did not set.`); return; }
    await context.userEnvironment!(name, { action: "delete" });
    context.print(`Removed ${name} from your user environment variables.`);
  } catch { left(`Could not remove ${name} from your user environment variables; remove it in Environment Variables.`); }
}

/** The home the connector wrote trust under: os.homedir(), which is USERPROFILE on Windows. */
const userHome = (context: ReplayContext) => context.platform === "win32" ? context.environment.USERPROFILE ?? context.environment.HOME : context.environment.HOME;

async function undoLines(lines: ReplayPlan["lines"], base: ReplayBase, context: ReplayContext, left: (line: string) => void): Promise<void> {
  const print = context.print;
  for (const { path, text } of lines) {
    if (await base.retained?.protects(path)) continue;
    // A file reached through a link, or inside a checkout or login, is named instead of edited.
    try { await qualifyPath(path, base.protectedRoots); await (await removalGuard(base.protectedRoots))(path); }
    catch { left(`Kept ${path}: it holds the line Cairn added, ${text}; delete that line by hand.`); continue; }
    try { if (await removeLineInPlace(path, text) !== undefined) print(`Removed the line Cairn added to ${path}.`); }
    catch { left(`Could not edit ${path}; delete the line Cairn added by hand: ${text}`); }
  }
}

async function undoSetting(key: string, value: string, base: ReplayBase, context: ReplayContext, left: (line: string) => void): Promise<void> {
  try {
    if (base.retained !== undefined && await context.git?.isRetained?.(base.retained)) return;
    const current = await context.git!.read(key);
    if (current === undefined || !current.includes(value)) return;
    const kept = current.filter((item) => item !== value);
    await context.git!.checkEditable(base.protectedRoots, base.retained);
    await context.git!.replace(key, kept);
    if (JSON.stringify(await context.git!.read(key)) === JSON.stringify(kept)) context.print(`Removed ${value} from the Git setting ${key}.`);
    else left(`The Git setting ${key} did not take its new value; remove ${value} from it by hand.`);
  } catch (error) { left(`Git setting ${key} unchanged: ${error instanceof Error ? error.message : String(error)}.`); }
}

async function removeAgentClis(plan: ReplayPlan, base: ReplayBase, context: ReplayContext, reportLeft: (line: string) => void): Promise<void> {
  let failures = 0;
  const left = (line: string) => { failures++; reportLeft(line); };
  const candidates = await installWait(context, "Checking recorded agent CLIs", context.clock ?? admissionClock, async () => {
    const roots = agentRoots(context);
    const candidates: { cli: string; present: string[]; kept: readonly string[] }[] = [];
    for (const { cli, paths, kept = [] } of plan.agentClis) {
      const present: string[] = [];
      for (const path of paths) {
        if (await base.retained?.protects(path)) continue;
        if (!roots.some((root) => strictlyUnder(root, path, context.platform))) left(`Kept ${path}: not in a folder CLI installers use.`);
        else if (await entryAt(path) !== undefined) present.push(path);
      }
      candidates.push({ cli, present, kept });
    }
    return candidates;
  }, () => failures === 0);
  const selected: typeof candidates = [];
  for (const candidate of candidates) {
    const { cli, present } = candidate;
    if (present.length > 0) {
      const remove = context.removeAgentClis || (context.ask !== undefined && await context.ask(`Remove the ${cli} CLI that setup installed (${present.join(", ")})? Its login stays. [y/N] `));
      if (!remove) { context.print(`Kept the ${cli} CLI that setup installed: ${present.join(", ")}.`); continue; }
    } else if (!context.removeAgentClis) continue;
    selected.push(candidate);
  }
  await installWait(context, "Removing recorded agent CLIs", context.clock ?? admissionClock, async () => {
    const before = failures;
    for (const { cli, present, kept } of selected) {
      await removeRechecked(present, [], base, context.print, left);
      for (const folder of kept) if (await entryAt(folder) !== undefined) context.print(`Kept ${folder}: it was there before Cairn installed ${cli}.`);
    }
    return failures === before;
  }, result => result);
}

/** The folders setup puts on PATH for the agent CLIs, as the bootstrap plan's agentFolders names them. */
function agentFolders(context: ReplayContext): string[] {
  const paths = context.platform === "win32" ? win32 : posix;
  const home = context.platform === "win32" ? context.environment.USERPROFILE : context.environment.HOME;
  const local = context.platform === "win32" ? context.environment.LOCALAPPDATA : undefined;
  return [...home === undefined ? [] : [paths.join(home, ".local", "bin")], ...local === undefined ? [] : [win32.join(local, "Programs", "OpenAI", "Codex", "bin")]];
}

/** The folders vendor installers put a CLI in, as setup's agentInstallPaths names them. */
function agentRoots(context: ReplayContext): string[] {
  const paths = context.platform === "win32" ? win32 : posix;
  const home = context.platform === "win32" ? context.environment.USERPROFILE : context.environment.HOME;
  const local = context.platform === "win32" ? context.environment.LOCALAPPDATA : undefined;
  return [...home === undefined ? [] : [paths.join(home, ".local", "bin"), paths.join(home, ".local", "share")], ...local === undefined ? [] : [win32.join(local, "Programs")]];
}

function strictlyUnder(root: string, path: string, platform: NodeJS.Platform): boolean {
  const paths = platform === "win32" ? win32 : posix;
  const relative = paths.relative(root, path);
  return relative !== "" && !relative.startsWith("..") && !paths.isAbsolute(relative);
}

const REMOTE_LABELS: Readonly<Record<Entry<"remote">["resource"], string>> = {
  "deploy-key": "GitHub deploy key", "github-repo": "GitHub repository", tunnel: "Cloudflare tunnel", "dns-record": "Cloudflare DNS record",
  "access-app": "Cloudflare Access application", "access-policy": "Cloudflare Access policy",
};

const CAIRN_KEY_TITLE = /^cairn-[A-Za-z0-9._-]+-(?:corpus|snapshot)$/u;

/**
 * Deletes each tunnel Cairn created with its recorded cloudflared, before today's uninstall can remove that binary with the
 * bootstrap tools. A missing cloudflared leaves the tunnel to be named. Returns the ids deleted, or undefined when a delete
 * failed; the caller then stops before anything else goes, so the rerun still has the cloudflared it needs.
 */
export async function deleteRecordedTunnels(loaded: LoadedReceipt, deleteTunnel: TunnelDelete | undefined, print: (line: string) => void): Promise<ReadonlySet<string> | undefined> {
  const deleted = new Set<string>();
  let failed = false;
  const tunnels = (loaded.receipt?.entries ?? []).filter((entry): entry is Entry<"remote"> => entry.kind === "remote").filter(deletableTunnel);
  for (const entry of deleteTunnel === undefined ? [] : tunnels) {
    if (await entryAt(entry.cloudflared!) === undefined) continue;
    const result = await deleteTunnel!(entry.cloudflared!, ["tunnel", "delete", "--force", entry.id!]).catch(() => ({ exitCode: 1, output: "" }));
    const gone = result.exitCode !== 0 && TUNNEL_GONE.test(result.output);
    if (result.exitCode !== 0 && !gone) { print(`Could not delete the Cloudflare tunnel ${entry.name}: cloudflared exited ${String(result.exitCode)}.`); failed = true; continue; }
    print(gone ? `The Cloudflare tunnel ${entry.name} was already deleted.` : `Deleted the Cloudflare tunnel ${entry.name}.`);
    deleted.add(entry.id!);
  }
  return failed ? undefined : deleted;
}

async function removeRemotes(plan: ReplayPlan, base: ReplayBase, context: ReplayContext): Promise<void> {
  const print = context.print;
  for (const entry of plan.remotes) {
    if (entry.resource === "deploy-key" && entry.id !== undefined
      && (base.deletedKeyIds.includes(Number(entry.id)) || base.retainedDeployKeyIds?.includes(Number(entry.id)))) continue;
    if (entry.resource === "tunnel" && entry.id !== undefined && context.deletedTunnels.has(entry.id)) continue;
    if (entry.resource === "github-repo" && entry.ownership === "created") print(`Kept GitHub repository ${entry.name}: it holds your corpus.`);
    else if (entry.ownership !== "pre-existing") print(`${REMOTE_LABELS[entry.resource]} ${entry.name}: delete it at ${entry.where}.`);
  }
  await nameCairnKeys(base, context);
}

/**
 * Every Cairn-titled deploy key still on the corpus repository that uninstall did not delete, recorded or not (CAI-3268). A
 * listing that fails is named and never keeps the receipt: on a host whose only gh was the bootstrap's, it always fails.
 */
async function nameCairnKeys(base: ReplayBase, context: ReplayContext): Promise<void> {
  const repository = base.corpusRemote === undefined ? undefined : parseGithubRepository(base.corpusRemote);
  if (!base.host || repository === undefined || context.github === undefined) return;
  const slug = `${repository.owner}/${repository.name}`;
  const settings = `https://${BACKUP_GITHUB_SSH_HOST}/${slug}/settings/keys`;
  let keys: Awaited<ReturnType<ReturnType<typeof legacyCorpusGithub>["listKeys"]>>;
  try { keys = await legacyCorpusGithub(base.corpusRemote!, context.github).listKeys(); }
  catch { keys = undefined; }
  if (keys === undefined) { context.print(`Could not check ${slug} for Cairn deploy keys; check ${settings}.`); return; }
  for (const key of keys) if (CAIRN_KEY_TITLE.test(key.title) && !base.deletedKeyIds.includes(key.id) && !base.retainedDeployKeyIds?.includes(key.id)) {
    context.print(`GitHub deploy key ${key.title} (id ${String(key.id)}) is still on ${slug}; delete it at ${settings}.`);
  }
}

/**
 * Removes the receipt, then its folder if it is empty; the last thing uninstall does. It passes the same checks as every other
 * removal, at removal time, and returns false when it kept the receipt.
 */
export async function removeReceipt(loaded: LoadedReceipt, protectedRoots: readonly string[], print: (line: string) => void, retained?: RetainedOwnership): Promise<boolean> {
  if (loaded.path === undefined || await entryAt(loaded.path) === undefined) return true;
  try { await qualifyPath(loaded.path, protectedRoots); await (await removalGuard(protectedRoots, retained))(loaded.path); }
  catch { print(`Kept ${loaded.path}: it is reached through a link or sits in a Git checkout or agent login.`); return false; }
  await rm(loaded.path);
  print(`Removed ${loaded.path}.`);
  // The receipt's folder, then each folder above it the receipt names as Cairn's or shared, goes once empty (CAI-3781).
  const recorded = new Set((loaded.receipt?.entries ?? []).flatMap((entry) => entry.kind === "folder" && entry.ownership !== "pre-existing" ? [entry.path] : []));
  for (let folder = dirname(loaded.path); folder === dirname(loaded.path) || recorded.has(folder); folder = dirname(folder)) {
    if (await retained?.protects(folder) || (await directoryNames(folder)).length > 0) break;
    await rmdir(folder).catch(() => undefined);
    if (await entryAt(folder) !== undefined) break;
    print(`Removed ${folder}.`);
  }
  return true;
}

/** The real cloudflared, for the CLI entry only. */
export const runCloudflared: TunnelDelete = async (cloudflared, argumentsList) => {
  try {
    const result = await runUninstallTool(cloudflared, argumentsList, undefined, {}, "network");
    return { exitCode: result.exitCode, output: `${result.stdout}${result.stderr}` };
  } catch (error) { reportUninstallCommandFailure(error); return { exitCode: 1, output: "" }; }
};

/** The folders the receipt may name: under home, Cairn's config and state homes, or the bootstrap root. */
export function replayRoots(home: string, configHome: string, stateHome: string, bootstrapRoot: string | undefined): string[] {
  return [home, configHome, stateHome, ...bootstrapRoot === undefined ? [] : [bootstrapRoot]].filter((root, index, all) => all.indexOf(root) === index);
}
