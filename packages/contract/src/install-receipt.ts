import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

// Only node: imports, so the bootstrap can record its writes before any package is installed.

export const INSTALL_RECEIPT_FILE_NAME = "install-receipt.jsonl";
export const CLI_ONLY_RECEIPT_WRITER = "bootstrap-cli-only";

/**
 * Who owns a thing install wrote (CAI-3269), decided before the write. `created`: Cairn made it, so uninstall removes it.
 * `pre-existing`: it was there first, so uninstall leaves it. `shared`: Cairn only added a part, or made a folder others add to;
 * uninstall takes out only Cairn's part, and such a folder goes only when it is empty.
 */
export type Ownership = "created" | "pre-existing" | "shared";

/** One thing install, setup or the bootstrap wrote. A `folder` is recorded once, not file by file. */
export type ReceiptItem =
  | Readonly<{ kind: "folder" | "file"; path: string }>
  | Readonly<{ kind: "launchd"; label: string; plist: string }>
  | Readonly<{ kind: "windows-task"; taskName: string }>
  /** `id` is an image's ID as Docker gave it after the pull; uninstall removes an image only by it. */
  | Readonly<{ kind: "docker"; object: "container" | "volume" | "image"; name: string; id?: string }>
  | Readonly<{ kind: "line"; path: string; text: string }>
  | Readonly<{ kind: "path-segment"; segment: string }>
  | Readonly<{ kind: "git-config"; key: string; value: string }>
  /** A Windows User-level environment value, `HKCU\Environment`; uninstall deletes it only if it still holds `value`. */
  | Readonly<{ kind: "windows-user-env"; name: string; value: string }>
  | Readonly<{ kind: "mcp"; cli: "claude" | "codex"; name: string }>
  /**
   * `kept` names the CLI's vendor folders that were there before setup installed it; they stay with all they hold. A CLI the
   * installer put wholly inside one has no `paths`, only `kept`.
   */
  | Readonly<{ kind: "agent-cli"; cli: "claude" | "codex"; paths: readonly string[]; kept?: readonly string[] }>
  | Readonly<{ kind: "remote"; resource: "deploy-key" | "github-repo" | "tunnel" | "dns-record" | "access-app" | "access-policy"; name: string;
      id?: string; where: string; cloudflared?: string }>
  | AgentTrustItem;

export const CLAUDE_BYPASS_ACCEPTANCE_FIELD = "skipDangerousModePermissionPrompt";

/**
 * One field the connector set in an agent CLI's config (CAI-3250). `key` is the project key exactly as stored, "" for a Claude
 * root field. `prior` holds the previous value. `entryAdded` marks a new Claude project entry and `fileAdded` marks a new settings file.
 */
export type AgentTrustItem = Readonly<{ kind: "agent-trust"; cli: "claude" | "codex"; path: string; key: string;
  field: "hasTrustDialogAccepted" | "hasCompletedOnboarding" | typeof CLAUDE_BYPASS_ACCEPTANCE_FIELD | "trust_level"; written: true | "trusted";
  prior: Readonly<{ state: "absent" }> | Readonly<{ state: "value"; value: unknown }>; entryAdded?: true; fileAdded?: true }>;

export type ReceiptEntry = ReceiptItem & Readonly<{ at: string; run: string; writer: string; ownership: Ownership }>;
type Marker = Readonly<{ kind: "begin" | "end"; at: string; run: string; writer: string }>;

/** One install run: `ended` is false when it stopped before its end marker. */
export type ReceiptRun = Readonly<{ run: string; writer: string; at: string; ended: boolean }>;

/**
 * The receipt as uninstall reads it. `entries` keeps the first entry for each thing, so a rerun's `pre-existing` never hides the
 * first run's `created`; a later line only adds to it what `mergedItem` allows. `torn` is set when the last line was cut short; `unreadable` numbers every line that is not an entry.
 */
export type InstallReceipt = Readonly<{ path: string; entries: readonly ReceiptEntry[]; runs: readonly ReceiptRun[]; unreadable: readonly number[]; torn: boolean }>;

type ReceiptEnvironment = Readonly<{ HOME?: string; LOCALAPPDATA?: string; USERPROFILE?: string }>;

/**
 * The bootstrap's root: .local/share/cairn under HOME, or on Windows the Cairn folder under LOCALAPPDATA, which is AppData\Local in
 * the profile (USERPROFILE, then HOME) when LOCALAPPDATA is unset. Undefined when it cannot be named.
 */
export function bootstrapRoot(environment: ReceiptEnvironment, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return absoluteFolder(environment.HOME) ? join(environment.HOME, ".local", "share", "cairn") : undefined;
  if (absoluteFolder(environment.LOCALAPPDATA)) return join(environment.LOCALAPPDATA, "Cairn");
  const profile = absoluteFolder(environment.USERPROFILE) ? environment.USERPROFILE : environment.HOME;
  return absoluteFolder(profile) ? join(profile, "AppData", "Local", "Cairn") : undefined;
}

function absoluteFolder(value: string | undefined): value is string {
  return value !== undefined && value !== "" && isAbsolute(value);
}

export function receiptPath(environment: ReceiptEnvironment, platform: NodeJS.Platform): string | undefined {
  const root = bootstrapRoot(environment, platform);
  return root === undefined ? undefined : join(root, INSTALL_RECEIPT_FILE_NAME);
}

/** `pre-existing` when something is at the path now; call it before the write. */
export async function ownershipBefore(path: string, ifAbsent: "created" | "shared" = "created"): Promise<Ownership> {
  try { await lstat(path); return "pre-existing"; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ifAbsent; throw error; }
}

let currentRun: string | undefined;

/** This process's run id; every entry and marker it writes carries it. */
export function receiptRun(): string {
  currentRun ??= randomUUID();
  return currentRun;
}

// The receipts and writers whose run has written its begin marker and not yet its end marker.
const begun = new Set<string>();

/**
 * Appends one entry and syncs it before the caller writes, so a crash between the two leaves an entry uninstall reads as already
 * gone. A thing the receipt already names is appended again only for what it adds (see `mergedItem`), so a rerun that writes
 * nothing new leaves the receipt as it was.
 * The run's begin marker goes in before its first new entry. A write that cannot be recorded must not happen, so every failure throws.
 * The receipt's own folder, when this append is what creates it, is recorded as created, and any folder above it under home (on
 * Windows, under LOCALAPPDATA) as shared. `run` names a run of its own instead of this process's, with its own begin marker.
 */
export async function recordReceipt(environment: ReceiptEnvironment, platform: NodeJS.Platform, writer: string, item: ReceiptItem, ownership: Ownership,
  now: Date = new Date(), run?: string): Promise<void> {
  const path = receiptAt(environment, platform);
  const identity = itemIdentity(item);
  const first = (await readReceipt(path))?.entries.find((entry) => itemIdentity(entry) === identity);
  const added = first === undefined ? item : mergedItem(first, item);
  const runId = run ?? receiptRun();
  const begin = async () => {
    if (begun.has(begunKey(path, writer, run))) return;
    await append(path, { kind: "begin", at: now.toISOString(), run: runId, writer });
    begun.add(begunKey(path, writer, run));
  };
  // A named run is one write about to happen, so it begins even when its entry is already recorded and can stay unfinished.
  if (added === undefined) { if (run !== undefined) await begin(); return; }
  const missing = await missingFolders(dirname(path), platform === "win32" ? dirname(dirname(path)) : environment.HOME!);
  await begin();
  for (const folder of missing) {
    if (itemIdentity({ kind: "folder", path: folder }) === identity) continue;
    await append(path, { at: now.toISOString(), run: runId, writer, ownership: folder === dirname(path) ? "created" : "shared", kind: "folder", path: folder });
  }
  await append(path, { at: now.toISOString(), run: runId, writer, ownership: first?.ownership ?? ownership, ...added });
}

const begunKey = (path: string, writer: string, run: string | undefined) => run === undefined ? `${path}\0${writer}` : `${path}\0${writer}\0${run}`;

/**
 * What a later line adds to the first entry for the same thing, as item fields only, or undefined when it adds nothing: an agent
 * CLI's further paths and kept folders (a folder Cairn made is never also kept), or a pulled image's ID once Docker gave it.
 * The first entry's ownership always stands.
 */
function mergedItem(first: ReceiptItem, later: ReceiptItem): ReceiptItem | undefined {
  if (first.kind === "agent-cli" && later.kind === "agent-cli") {
    const paths = [...new Set([...first.paths, ...later.paths])];
    const kept = [...new Set([...first.kept ?? [], ...later.kept ?? []])].filter((path) => !paths.includes(path));
    return paths.length === first.paths.length && kept.length === (first.kept ?? []).length ? undefined
      : { kind: "agent-cli", cli: first.cli, paths, ...kept.length === 0 ? {} : { kept } };
  }
  if (first.kind === "docker" && later.kind === "docker" && first.object === "image" && first.id === undefined && later.id !== undefined) return { kind: "docker", object: "image", name: first.name, id: later.id };
  return undefined;
}

/** `folder` and the folders above it, below `base`, that are not there yet, top first; `base` itself is never Cairn's. */
async function missingFolders(folder: string, base: string): Promise<string[]> {
  const missing: string[] = [];
  for (let current = folder; current !== base && current.startsWith(base) && await ownershipBefore(current) === "created"; current = dirname(current)) missing.unshift(current);
  return missing;
}

/**
 * `begin` starts a run without writing anything; `end` writes the end marker when the run recorded something, so an install that
 * stopped part way shows as unfinished and one that wrote nothing new leaves no trace.
 */
export async function markReceipt(environment: ReceiptEnvironment, platform: NodeJS.Platform, writer: string, kind: "begin" | "end", now: Date = new Date(),
  run?: string): Promise<void> {
  const path = receiptAt(environment, platform);
  if (!begun.delete(begunKey(path, writer, run)) || kind === "begin") return;
  await append(path, { kind, at: now.toISOString(), run: run ?? receiptRun(), writer });
}

function receiptAt(environment: ReceiptEnvironment, platform: NodeJS.Platform): string {
  const path = receiptPath(environment, platform);
  if (path === undefined) throw new Error(`Cannot record an install write: ${platform === "win32" ? "LOCALAPPDATA, USERPROFILE and HOME are" : "HOME is"} not an absolute folder.`);
  return path;
}

async function append(path: string, value: Record<string, unknown>): Promise<void> {
  if (parseLine(value) === undefined) throw new Error(`Cannot record an install write: invalid entry ${JSON.stringify(value)}.`);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const handle = await open(path, "a", 0o600);
  try {
    await handle.write(`${JSON.stringify(value)}\n`);
    await handle.sync();
  } finally { await handle.close(); }
}

/**
 * Rewrites the receipt without the entries `drop` matches, for a thing Cairn itself is removing, so a later value equal to it is
 * not taken for Cairn's. Markers and every other line stay as written. `replace` writes the whole new text over the receipt; the
 * caller passes an atomic writer, which keeps this module free of package imports for the bootstrap.
 */
export async function forgetReceiptEntries(environment: ReceiptEnvironment, platform: NodeJS.Platform, drop: (entry: ReceiptEntry) => boolean,
  replace: (path: string, text: string) => Promise<void>): Promise<void> {
  const path = receiptAt(environment, platform);
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  const lines = text.split("\n");
  const kept = lines.filter((line) => {
    const parsed = parseLine(parsedJson(line));
    return parsed === undefined || isMarker(parsed) || !drop(parsed);
  });
  if (kept.length === lines.length) return;
  await replace(path, kept.join("\n"));
}

/** The receipt at `path`, or undefined when there is none: an install made before receipts, which uninstall handles as before. */
export async function readReceipt(path: string): Promise<InstallReceipt | undefined> {
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  const entries: ReceiptEntry[] = [];
  const runs = new Map<string, { run: string; writer: string; at: string; ended: boolean }>();
  const seen = new Map<string, number>();
  const unreadable: number[] = [];
  const lines = text.split("\n");
  // Torn means the last write was cut short: a final line with no newline that is not a whole entry.
  const last = lines.at(-1) ?? "";
  const torn = last.trim() !== "" && parseLine(parsedJson(last)) === undefined;
  lines.forEach((line, index) => {
    if (line.trim() === "") return;
    const parsed = parseLine(parsedJson(line));
    if (parsed === undefined) { unreadable.push(index + 1); return; }
    if (isMarker(parsed)) {
      // Writers in one process share a run id, so a run is that id and its writer together.
      const key = `${parsed.run}\0${parsed.writer}`;
      const run = runs.get(key) ?? { run: parsed.run, writer: parsed.writer, at: parsed.at, ended: false };
      if (parsed.kind === "end") run.ended = true;
      runs.set(key, run);
      return;
    }
    const identity = itemIdentity(parsed);
    const position = seen.get(identity);
    if (position === undefined) { seen.set(identity, entries.push(parsed) - 1); return; }
    const merged = mergedItem(entries[position]!, parsed);
    if (merged !== undefined) {
      const { at, run, writer, ownership } = entries[position]!;
      // A merged item can omit fields that no longer apply, such as kept folders now installed into.
      entries[position] = { at, run, writer, ownership, ...merged };
    }
  });
  return { path, entries, runs: [...runs.values()], unreadable, torn };
}

function parsedJson(line: string): unknown {
  try { return JSON.parse(line); } catch { return undefined; }
}

/** Two entries name the same thing when this matches; ownership, time, run and writer are not part of it. */
export function itemIdentity(item: ReceiptItem): string {
  switch (item.kind) {
    case "folder": case "file": return `${item.kind}:${item.path}`;
    case "launchd": return `launchd:${item.label}`;
    case "windows-task": return `windows-task:${item.taskName.toLowerCase()}`;
    case "docker": return `docker:${item.object}:${item.name}`;
    case "line": return `line:${item.path}:${item.text}`;
    case "path-segment": return `path-segment:${item.segment.toLowerCase()}`;
    case "git-config": return `git-config:${item.key}:${item.value}`;
    case "windows-user-env": return `windows-user-env:${item.name.toLowerCase()}:${item.value.toLowerCase()}`;
    case "mcp": return `mcp:${item.cli}:${item.name}`;
    case "agent-cli": return `agent-cli:${item.cli}`;
    case "remote": return `remote:${item.resource}:${item.id ?? item.name}`;
    case "agent-trust": return `agent-trust:${item.cli}:${item.path}:${item.key}:${item.field}`;
  }
}

function isMarker(line: ReceiptEntry | Marker): line is Marker {
  return line.kind === "begin" || line.kind === "end";
}

const OWNERSHIPS = new Set(["created", "pre-existing", "shared"]);
const REMOTES = new Set(["deploy-key", "github-repo", "tunnel", "dns-record", "access-app", "access-policy"]);

function parseLine(value: unknown): ReceiptEntry | Marker | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const fields = value as Record<string, unknown>;
  const { at, run, writer, kind, ownership } = fields;
  if (!text(at) || !text(run) || !text(writer)) return undefined;
  if (kind === "begin" || kind === "end") return { kind, at, run, writer };
  if (typeof ownership !== "string" || !OWNERSHIPS.has(ownership)) return undefined;
  const item = parseItem(fields);
  return item === undefined ? undefined : { ...item, at, run, writer, ownership: ownership as Ownership };
}

/** A Docker image ID in full, as `docker image inspect --format {{.Id}}` prints it. */
export const IMAGE_ID = /^sha256:[0-9a-f]{64}$/u;

type Fields = Record<string, unknown>;

// One parser per kind keeps each kind's shape in one place; a kind with no parser is not an entry.
const ITEM_PARSERS: ReadonlyMap<string, (fields: Fields) => ReceiptItem | undefined> = new Map([
  ["folder", (fields) => absolute(fields.path) ? { kind: "folder", path: fields.path } : undefined],
  ["file", (fields) => absolute(fields.path) ? { kind: "file", path: fields.path } : undefined],
  ["launchd", (fields) => text(fields.label) && absolute(fields.plist) ? { kind: "launchd", label: fields.label, plist: fields.plist } : undefined],
  ["windows-task", (fields) => text(fields.taskName) ? { kind: "windows-task", taskName: fields.taskName } : undefined],
  ["docker", ({ object, name, id }) => (object === "container" || object === "volume" || object === "image") && text(name) && (id === undefined || (object === "image" && typeof id === "string" && IMAGE_ID.test(id)))
    ? { kind: "docker", object, name, ...id === undefined ? {} : { id } } : undefined],
  ["line", (fields) => absolute(fields.path) && text(fields.text) ? { kind: "line", path: fields.path, text: fields.text } : undefined],
  ["path-segment", (fields) => absolute(fields.segment) ? { kind: "path-segment", segment: fields.segment } : undefined],
  ["git-config", (fields) => text(fields.key) && text(fields.value) ? { kind: "git-config", key: fields.key, value: fields.value } : undefined],
  ["windows-user-env", (fields) => text(fields.name) && text(fields.value) ? { kind: "windows-user-env", name: fields.name, value: fields.value } : undefined],
  ["mcp", ({ cli, name }) => (cli === "claude" || cli === "codex") && text(name) ? { kind: "mcp", cli, name } : undefined],
  ["agent-cli", ({ cli, paths, kept }) => (cli === "claude" || cli === "codex") && Array.isArray(paths) && paths.every(absolute)
    && (kept === undefined || (Array.isArray(kept) && kept.length > 0 && kept.every(absolute))) && paths.length + (kept?.length ?? 0) > 0 ? { kind: "agent-cli", cli, paths, ...kept === undefined ? {} : { kept } } : undefined],
  ["remote", parseRemote],
  ["agent-trust", parseAgentTrust],
]);

type TrustShape = Readonly<{ cli: "claude" | "codex"; written: true | "trusted"; root: boolean }>;
const TRUST_FIELDS = new Map<unknown, TrustShape>([
  ["hasTrustDialogAccepted", { cli: "claude", written: true, root: false }],
  ["hasCompletedOnboarding", { cli: "claude", written: true, root: true }],
  [CLAUDE_BYPASS_ACCEPTANCE_FIELD, { cli: "claude", written: true, root: true }],
  ["trust_level", { cli: "codex", written: "trusted", root: false }],
]);

function parseAgentTrust({ cli, path, key, field, written, prior, entryAdded, fileAdded }: Fields): ReceiptItem | undefined {
  const shape = TRUST_FIELDS.get(field);
  if (shape === undefined || cli !== shape.cli || written !== shape.written || !absolute(path) || typeof key !== "string") return undefined;
  if (shape.root ? key !== "" : !text(key)) return undefined;
  if (entryAdded !== undefined && (entryAdded !== true || cli !== "claude" || shape.root)) return undefined;
  const before = typeof prior === "object" && prior !== null && !Array.isArray(prior) ? prior as Fields : {};
  const fields = Object.keys(before).length;
  const parsedPrior = before.state === "absent" && fields === 1 ? { state: "absent" as const }
    : before.state === "value" && Object.hasOwn(before, "value") && fields === 2 ? { state: "value" as const, value: before.value } : undefined;
  const bypass = field === CLAUDE_BYPASS_ACCEPTANCE_FIELD;
  if (parsedPrior === undefined || (bypass && parsedPrior.state !== "absent") ||
    (fileAdded !== undefined && (fileAdded !== true || !bypass))) return undefined;
  return { kind: "agent-trust", cli: shape.cli, path, key, field: field as AgentTrustItem["field"], written: shape.written, prior: parsedPrior, ...entryAdded === true ? { entryAdded } : {}, ...fileAdded === true ? { fileAdded } : {} };
}

function parseRemote({ resource, name, id, where, cloudflared }: Fields): ReceiptItem | undefined {
  if (typeof resource !== "string" || !REMOTES.has(resource) || !text(name) || !text(where)) return undefined;
  if ((id !== undefined && !text(id)) || (cloudflared !== undefined && !absolute(cloudflared))) return undefined;
  return { kind: "remote", resource: resource as "deploy-key", name, where, ...id === undefined ? {} : { id }, ...cloudflared === undefined ? {} : { cloudflared } };
}

function parseItem(fields: Fields): ReceiptItem | undefined {
  return typeof fields.kind === "string" ? ITEM_PARSERS.get(fields.kind)?.(fields) : undefined;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !/[\r\n\0]/u.test(value);
}

function absolute(value: unknown): value is string {
  return text(value) && isAbsolute(value);
}
