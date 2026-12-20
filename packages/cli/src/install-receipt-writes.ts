import { constants } from "node:fs";
import { access, open, stat } from "node:fs/promises";
import { dirname, sep } from "node:path";
import { markReceipt, ownershipBefore, receiptPath, recordReceipt, type Ownership, type ReceiptItem } from "@cairn/contract/install-receipt";
import type { ServicePlan } from "./host-install-record.ts";

/** Who is writing and where its receipt lives; the receipt is named by the environment and platform alone. */
export type ReceiptSite = Readonly<{
  environment: Parameters<typeof markReceipt>[0]; platform: NodeJS.Platform; writer: "install-host" | "install-member" | "model-gateway" | "setup" | "corpus-init";
}>;

/** Takes the environment, platform and writer, not the whole install context, so the PowerShell choke-point count does not follow the context in. */
export function receiptSite(environment: ReceiptSite["environment"], platform: NodeJS.Platform, writer: ReceiptSite["writer"]): ReceiptSite {
  return { environment, platform, writer };
}

export async function markInstallReceipt(site: ReceiptSite, kind: "begin" | "end"): Promise<void> {
  await markReceipt(site.environment, site.platform, site.writer, kind);
}

export async function recordInstallWrite(site: ReceiptSite, item: ReceiptItem, ownership: Ownership): Promise<void> {
  await recordReceipt(site.environment, site.platform, site.writer, item, ownership);
}

/** The begin marker, then each folder with the ownership read before the run wrote into it. */
export async function openInstallReceipt(site: ReceiptSite, folders: readonly (readonly [string, Ownership])[]): Promise<void> {
  await markInstallReceipt(site, "begin");
  for (const [folder, ownership] of folders) await recordInstallWrite(site, { kind: "folder", path: folder }, ownership);
}

/** The folder with its ownership as it is now, or nothing when this run adds nothing to it; call it before anything is written there. */
export async function folderBefore(path: string, writes: boolean): Promise<(readonly [string, Ownership])[]> {
  return writes ? [[path, await ownershipBefore(path)]] : [];
}

/**
 * Records `folder` with `ownership` when it is not there yet, and each missing folder above it below `home` as shared, top
 * first; call it before the write that makes them. A folder outside `home` is recorded alone.
 */
export async function recordNewFolders(site: ReceiptSite, folder: string, home: string, ownership: "created" | "shared" = "created"): Promise<void> {
  for (const [path, prior] of await newFolderRecords(folder, home, ownership)) await recordInstallWrite(site, { kind: "folder", path }, prior);
}

export async function newFolderRecords(folder: string, home: string, ownership: "created" | "shared" = "created"): Promise<readonly (readonly [string, Ownership])[]> {
  const inside = folder.startsWith(`${home}${sep}`);
  const missing: string[] = [];
  for (let current = folder; current !== home && await ownershipBefore(current) === "created"; current = dirname(current)) {
    missing.unshift(current);
    if (!inside) break;
  }
  return missing.map(path => [path, path === folder ? ownership : "shared"]);
}

/** The home that recorded folders sit under: USERPROFILE, then HOME, on Windows; HOME elsewhere. */
export function installHome(environment: ReceiptSite["environment"], platform: NodeJS.Platform): string {
  const home = platform === "win32" ? environment.USERPROFILE ?? environment.HOME : environment.HOME;
  if (home === undefined) throw new Error("Cannot record an install write: the home folder is not set.");
  return home;
}

/**
 * Throws unless the receipt can take its next write: the receipt opens for writing, or the nearest folder above it that exists
 * takes a new file. It writes nothing, so a writer that can only learn what it changed afterwards calls it first.
 */
export async function checkInstallReceipt(site: ReceiptSite): Promise<void> {
  const path = receiptLocation(site);
  try {
    if (await openForWriting(path)) return;
    let folder = dirname(path);
    while (!await isFolder(folder)) folder = dirname(folder);
    await access(folder, constants.W_OK | constants.X_OK);
  } catch (error) { throw new Error(`Cannot record an install write: ${path} cannot be written.`, { cause: error }); }
}

/** False when the receipt is not there yet. */
async function openForWriting(path: string): Promise<boolean> {
  try { await (await open(path, "r+")).close(); return true; }
  catch (error) { if (missing(error)) return false; throw error; }
}

/** False when nothing is at `folder`; anything there that is not a folder throws, and so does a missing root. */
async function isFolder(folder: string): Promise<boolean> {
  try {
    if (!(await stat(folder)).isDirectory()) throw new Error(`${folder} is not a folder`);
    return true;
  } catch (error) { if (missing(error) && dirname(folder) !== folder) return false; throw error; }
}

const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";

export function receiptLocation(site: ReceiptSite): string {
  const path = receiptPath(site.environment, site.platform);
  if (path === undefined) throw new Error("Cannot name the install receipt.");
  return path;
}

/** Records the supervisor entry a plan is about to register or replace; a skip or a start creates nothing, so it writes nothing. */
export async function recordServicePlan(site: ReceiptSite, plan: ServicePlan): Promise<void> {
  switch (plan.operation) {
    case "skip": case "start": return;
    case "register": case "replace": await recordServiceTarget(site, plan.spec.target, plan.definitions);
  }
}

/** Records the supervisor entry about to be registered at `target` from its rendered `definitions`. */
async function recordServiceTarget(site: ReceiptSite, target: ServicePlan["spec"]["target"], definitions: ServicePlan["definitions"]): Promise<void> {
  if (target.kind === "windows-task") return recordInstallWrite(site, { kind: "windows-task", taskName: target.taskName }, "created");
  if (target.kind !== "launchd") return;
  const plist = definitions.find((definition) => !definition.path.startsWith("windows-task:"))?.path;
  if (plist === undefined) throw new Error(`Cannot record ${target.label}: the supervisor named no definition file.`);
  await recordInstallWrite(site, { kind: "launchd", label: target.label, plist }, await ownershipBefore(plist));
}
