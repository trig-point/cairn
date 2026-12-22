import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { assertGatewayClientPorts } from "./gateway-client-preflight.ts";
import { admissionClock } from "./admission-probe.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";

type Identity = { device: string; inode: string; digest: string };
type Entry = { path: string; before?: Identity | undefined; staged?: Identity | undefined };
type Journal = { id: string; phase: "staging" | "stopping" | "starting" | "restoring" | "committed"; files: Entry[]; service?: unknown };

function validIdentity(value: Identity | undefined): boolean {
  if (value === undefined) return true;
  const entry = value;
  return !!entry && [entry.device, entry.inode].every(field => typeof field === "string" && /^\d+$/u.test(field))
    && typeof entry.digest === "string" && /^[0-9a-f]{64}$/u.test(entry.digest);
}

function validEntry(value: Entry): boolean {
  const entry = value;
  return !!entry && typeof entry.path === "string" && isAbsolute(entry.path)
    && validIdentity(entry.before) && validIdentity(entry.staged);
}

type Phase = "stage intent" | "copy" | "config swap" | "answers commit";
export const ROLES = ["copy", "config", "mode", "credential", "plist", "record", "answers"] as const;
/** One file per role, in ROLES order; recovery reads roles by position. */
type FilePlan = Readonly<{ role: typeof ROLES[number]; path: string; text: string; before?: string }>;
export type HandoffServices = {
  stopLegacy(): Promise<void>;
  legacyGone(): Promise<boolean>;
  startManaged(): Promise<void>;
  stopManaged(ownsDefinition: boolean): Promise<void>;
  restoreLegacy(checkFiles: () => Promise<void>): Promise<void>;
  ready(): Promise<void>;
  confirmManaged(): Promise<void>;
  verifyHerdr(recovery?: boolean): Promise<void>;
};
export type HandoffPlan = HandoffServices & { gatewayPorts?: Parameters<typeof assertGatewayClientPorts>[0]; gatewayProgress?: ProgressContext; files: readonly FilePlan[]; service?: unknown; beforeStop?(): Promise<void> };

function same(left: Identity | undefined, right: Identity | undefined): boolean {
  return left?.device === right?.device && left?.inode === right?.inode && left?.digest === right?.digest;
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";
const hash = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export async function readFileIdentity(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return undefined;
  });
  if (handle === undefined) return undefined;
  try {
    const first = await handle.stat({ bigint: true });
    if (!first.isFile() || (process.getuid !== undefined && first.uid !== BigInt(process.getuid())) || (first.mode & 0o022n) !== 0n) throw Error(`Unsafe handoff file ${path}.`);
    const text = await handle.readFile();
    const after = await lstat(path, { bigint: true });
    if (first.dev !== after.dev || first.ino !== after.ino || first.ctimeNs !== after.ctimeNs
      || first.mtimeNs !== after.mtimeNs || first.size !== after.size) throw Error(`Handoff file ${path} changed.`);
    return { identity: { device: String(first.dev), inode: String(first.ino), digest: hash(text) }, text };
  } finally { await handle.close(); }
}

async function identityAt(path: string): Promise<Identity | undefined> {
  return (await readFileIdentity(path))?.identity;
}

// Recovery must not throw on a file it does not own: it notes the conflict and keeps going.
async function probe(path: string): Promise<{ identity?: Identity | undefined; conflict?: string }> {
  try { return { identity: await identityAt(path) }; } catch (error) { return { conflict: `${path} is unsafe or unreadable (${message(error)})` }; }
}

function workspace(entry: Entry, id: string, kind: "next" | "original"): string {
  return `${entry.path}.${id}.handoff-${kind}`;
}

async function publish(entry: Entry, id: string): Promise<void> {
  const next = workspace(entry, id, "next");
  if (entry.staged === undefined || !same(await identityAt(next), entry.staged)
    || !same(await identityAt(entry.path), entry.before)) throw Error(`Handoff destination ${entry.path} changed.`);
  if (entry.before === undefined) { await link(next, entry.path); await unlink(next); } else await rename(next, entry.path);
  if (!same(await identityAt(entry.path), entry.staged)) throw Error(`Handoff publication ${entry.path} changed.`);
}

/** Puts one slot back as it was before the handoff; returns a conflict instead of touching a file it does not own. */
async function rollBackFile(entry: Entry, id: string): Promise<string | undefined> {
  const current = await probe(entry.path);
  if (current.conflict !== undefined) return current.conflict;
  if (same(current.identity, entry.before)) return undefined;
  if (entry.before === undefined) {
    if (same(current.identity, entry.staged)) { await unlink(entry.path); return undefined; }
    return current.identity?.digest === entry.staged?.digest ? undefined : `${entry.path} was replaced`;
  }
  if (current.identity !== undefined && !same(current.identity, entry.staged)) return `${entry.path} was replaced`;
  const backup = workspace(entry, id, "original");
  if (!same((await probe(backup)).identity, entry.before)) return `${backup} does not match the original`;
  await rename(backup, entry.path);
  return same((await probe(entry.path)).identity, entry.before) ? undefined : `${entry.path} changed during restore`;
}

/** Workspace names the journal owns; anything else under those names is a conflict. */
async function ownedWorkspace(journal: Journal, conflicts: string[]): Promise<string[]> {
  const owned: string[] = [];
  for (const entry of journal.files) {
    const next = workspace(entry, journal.id, "next");
    const staged = await probe(next);
    // Staging may stop before the bytes or before the intent save; an empty file holds nothing to lose.
    const ours = journal.phase === "staging"
      ? (staged.identity?.device === entry.staged?.device && staged.identity?.inode === entry.staged?.inode)
        || (entry.staged === undefined && staged.identity?.digest === hash(""))
      : same(staged.identity, entry.staged);
    if (staged.conflict !== undefined) conflicts.push(staged.conflict);
    else if (staged.identity !== undefined) { if (ours) owned.push(next); else conflicts.push(`${next} is not the staged file`); }
    const backup = workspace(entry, journal.id, "original");
    const original = await probe(backup);
    if (original.conflict !== undefined) conflicts.push(original.conflict);
    else if (original.identity !== undefined) { if (same(original.identity, entry.before)) owned.push(backup); else conflicts.push(`${backup} does not match the original`); }
  }
  return owned;
}

const refusal = (journal: Journal, conflicts: readonly string[]) => Error(`Handoff journal ${journal.id} kept: ${conflicts.join("; ")}.`);

async function rollBackAll(entries: readonly Entry[], id: string, conflicts: string[]): Promise<(string | undefined)[]> {
  const results = [];
  for (const entry of entries) results.push(await rollBackFile(entry, id));
  conflicts.push(...results.filter(result => result !== undefined));
  return results;
}

/** Service files and the legacy connector come back before the install record and answers are read. */
async function restoreService(path: string, journal: Journal, service: HandoffServices, conflicts: string[]): Promise<void> {
  if (journal.phase === "starting") {
    const plist = journal.files[4]!;
    await service.stopManaged(plist.staged !== undefined && same((await probe(plist.path)).identity, plist.staged));
  }
  const [, , mode, config] = await rollBackAll(journal.files.slice(0, 5).reverse(), journal.id, conflicts);
  journal.phase = "restoring";
  await writeConfigFileAtomically(path, JSON.stringify(journal), { replaceExisting: true });
  if (config !== undefined || mode !== undefined) throw refusal(journal, conflicts);
  const checkFiles = async () => {
    for (const entry of journal.files.slice(1, 3)) {
      if (!same((await probe(entry.path)).identity, entry.before)) throw refusal(journal, [`${entry.path} was replaced`]);
    }
  };
  await checkFiles();
  await service.restoreLegacy(checkFiles);
  await service.verifyHerdr(true);
  await rollBackAll(journal.files.slice(5), journal.id, conflicts);
}

// Nothing is rolled back after commit, so later edits are reported as drift instead of holding the journal.
async function finishCommitted(path: string, journal: Journal): Promise<"committed" | "committed with drift"> {
  const drift: string[] = [];
  for (const entry of journal.files) if (!same((await probe(entry.path)).identity, entry.staged)) drift.push(entry.path);
  for (const owned of await ownedWorkspace(journal, drift)) await unlink(owned);
  await unlink(path);
  return drift.length === 0 ? "committed" : "committed with drift";
}

async function recover(path: string, journal: Journal, service: HandoffServices): Promise<"committed" | "committed with drift" | "recovered"> {
  if (journal.phase === "committed") return await finishCommitted(path, journal);
  const conflicts: string[] = [];
  if (journal.phase === "staging") await rollBackAll(journal.files.slice(0, 1), journal.id, conflicts);
  else await restoreService(path, journal, service, conflicts);
  const owned = await ownedWorkspace(journal, conflicts);
  if (conflicts.length > 0) throw refusal(journal, conflicts);
  for (const file of owned) await unlink(file);
  await unlink(path);
  return "recovered";
}

export async function readMemberHandoffJournal(path: string) {
  const file = await readFileIdentity(path);
  if (file === undefined) return undefined;
  const saved = JSON.parse(file.text.toString("utf8")) as Partial<Journal> | null;
  if (!saved || typeof saved.id !== "string" || !/^[0-9a-f-]{36}$/u.test(saved.id) || !["staging", "stopping", "starting", "restoring", "committed"].includes(saved.phase ?? "")
    || !Array.isArray(saved.files) || saved.files.length !== 7 || !saved.files.every(validEntry)
    || new Set(saved.files.map(entry => entry.path)).size !== 7
    || (saved.phase !== "staging" && saved.files.some(entry => entry.staged === undefined))) throw Error("Invalid handoff journal.");
  return saved as Journal;
}

async function stageFiles(journal: Journal, plan: HandoffPlan, save: () => Promise<void>, checkpoint?: (phase: Phase) => void | Promise<void>): Promise<void> {
  for (const [index, entry] of journal.files.entries()) {
    const file = plan.files[index]!;
    const current = await readFileIdentity(entry.path);
    if (current?.identity.digest !== (file.before === undefined ? undefined : hash(file.before))) throw Error(`Handoff destination ${entry.path} changed.`);
    entry.before = current?.identity;
    const next = workspace(entry, journal.id, "next");
    await mkdir(dirname(next), { recursive: true, mode: 0o700 });
    const handle = await open(next, "wx", 0o600);
    try {
      const opened = await handle.stat({ bigint: true });
      entry.staged = { device: String(opened.dev), inode: String(opened.ino), digest: hash(file.text) };
      await save();
      await checkpoint?.("stage intent");
      await handle.writeFile(file.text);
      await handle.sync();
      if (!same(await identityAt(next), entry.staged)) throw Error(`Handoff staging ${next} changed.`);
    } finally { await handle.close(); }
    if (entry.before !== undefined) {
      const backup = workspace(entry, journal.id, "original");
      await link(entry.path, backup);
      if (!same(await identityAt(backup), entry.before)) throw Error(`${backup} does not match the original.`);
    }
  }
}

async function preflightGatewayPorts(plan: HandoffPlan): Promise<void> {
  const ports = plan.gatewayPorts;
  if (ports !== undefined) await installWait(plan.gatewayProgress ?? {}, "Checking gateway client ports", admissionClock, () => assertGatewayClientPorts(ports));
}

export async function applyMemberHandoff(path: string, plan: HandoffPlan, checkpoint?: (phase: Phase) => void | Promise<void>): Promise<"committed" | "committed with drift" | "recovered"> {
  const files = plan.files.map(file => ({ path: file.path }));
  if (plan.files.map(file => file.role).join() !== ROLES.join() || !files.every(validEntry)
    || new Set(files.map(file => file.path)).size !== ROLES.length) throw Error("Invalid handoff plan.");
  const saved = await readMemberHandoffJournal(path);
  if (saved !== undefined) {
    if (saved.files.some((entry, index) => entry.path !== files[index]!.path)) throw Error(`Handoff journal ${saved.id} recovery paths changed.`);
    return await recover(path, saved, plan);
  }
  await preflightGatewayPorts(plan);
  const journal: Journal = { id: randomUUID(), phase: "staging", files, service: plan.service };
  const save = (replaceExisting: boolean) => writeConfigFileAtomically(path, JSON.stringify(journal), { replaceExisting });
  await save(false);
  try {
    await stageFiles(journal, plan, () => save(true), checkpoint);
    await publish(journal.files[0]!, journal.id);
    await checkpoint?.("copy");
    await plan.beforeStop?.();
    await preflightGatewayPorts(plan);
    journal.phase = "stopping";
    await save(true);
    await plan.stopLegacy();
    if (!await plan.legacyGone()) throw Error("The legacy connector still runs.");
    await plan.verifyHerdr();
    for (const entry of journal.files.slice(1, 4)) await publish(entry, journal.id);
    await checkpoint?.("config swap");
    journal.phase = "starting";
    await save(true);
    await publish(journal.files[4]!, journal.id);
    if (!await plan.legacyGone()) throw Error("The legacy connector still runs.");
    await plan.startManaged();
    await plan.ready();
    await plan.verifyHerdr();
    await plan.confirmManaged();
    await publish(journal.files[5]!, journal.id);
    await plan.confirmManaged();
    await publish(journal.files[6]!, journal.id);
    await checkpoint?.("answers commit");
    journal.phase = "committed";
    await save(true);
  } catch (error) {
    try {
      const current = await readMemberHandoffJournal(path);
      if (current === undefined || current.id !== journal.id) throw Error(`Handoff journal ${journal.id} changed.`, { cause: error });
      await recover(path, current, plan);
    } catch (failure) {
      throw new AggregateError([error, failure], `${message(error)} Recovery stopped: ${message(failure)}`, { cause: failure });
    }
    throw error;
  }
  return await recover(path, journal, plan);
}
