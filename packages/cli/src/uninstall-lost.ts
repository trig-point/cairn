import { readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { resolveFleetStatePath, type ConfigEnvironment } from "@cairn/contract/config";
import { HOST_STATE } from "@cairn/contract/host-state-list";
import type { ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import { dockerAvailable } from "./model-gateway-install.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { resolveReviewStorePath } from "@cairn/review-store";
import { contains, entryAt, plainRealpath, resolvedPath } from "./uninstall-files.ts";
import { BALANCER_SIGN_OUT, previewGateway } from "./uninstall-gateway.ts";
import { removalCommand, type KeptPath, type StateEntry, type StatePlan } from "./uninstall-state.ts";

/** Where this machine's config puts what a person entered; the defaults are looked at too. */
export type PersonalPaths = Readonly<{ histories: readonly string[]; fleetStates: readonly string[] }>;

export function personalPaths(environment: ConfigEnvironment & NodeJS.ProcessEnv, home: string,
  configured: Readonly<{ history?: string | undefined; fleetState?: string | undefined }>): PersonalPaths {
  const absolute = (path: string | undefined) => path !== undefined && isAbsolute(path) ? [path] : [];
  return {
    histories: [...new Set([...absolute(configured.history), ...absolute(resolveReviewStorePath(environment, home))])],
    fleetStates: [...new Set([...absolute(configured.fleetState), resolveFleetStatePath(undefined, environment)])],
  };
}

const sqliteFiles = (path: string) => [path, `${path}-wal`, `${path}-shm`, `${path}-journal`];

/** False only when nothing is there; a path that cannot be looked at is "unread". */
async function presence(path: string): Promise<boolean | "unread"> {
  try { return await entryAt(path) !== undefined; } catch { return "unread"; }
}

/** The review history's files, spelled as the walk of a removed folder spells them, so that walk leaves them. */
export async function keptHistory({ histories }: PersonalPaths, removed: readonly StateEntry[]): Promise<KeptPath[]> {
  const real = (path: string) => resolvedPath(path, plainRealpath).catch(() => path);
  const paths = new Set<string>();
  for (const file of histories.flatMap(sqliteFiles)) {
    if (await presence(file) === false) continue;
    paths.add(file);
    const target = await real(file);
    for (const entry of removed) {
      const folder = await real(entry.path);
      if (entry.kind === "tree" && contains(folder, target)) paths.add(join(entry.path, relative(folder, target)));
    }
  }
  return [...paths].map((path) => ({ path, reason: "your review history", listed: true }));
}

const FLEET_STORES = [["operator-asks", "asks"], ["operator-rulings", "rulings"], ["tracked-work", "tracked work"]] as const;
const suffixOf = (name: string): string => HOST_STATE.find((entry) => entry.name === name)!.path;

async function keptLines({ histories, fleetStates }: PersonalPaths, platform: NodeJS.Platform): Promise<string[]> {
  const lines: string[] = [], files: string[] = [];
  const present = async (path: string) => {
    const found: string[] = [];
    for (const file of sqliteFiles(path)) if (await presence(file) === true) found.push(file);
    files.push(...found);
    return found.length > 0;
  };
  for (const history of histories) {
    const state = await presence(history);
    if (state === "unread") lines.push(`  Review history: could not check ${history}`);
    else if (state && await present(history)) lines.push(`  Review history: ${history}`);
  }
  for (const fleetState of fleetStates) {
    const names: string[] = [];
    for (const [store, name] of FLEET_STORES) {
      const path = `${fleetState}${suffixOf(store)}`;
      if (await presence(path) === "unread") lines.push(`  ${name}: could not check ${path}`);
      else if (await present(path)) names.push(name);
    }
    // Answer text belongs to the asks and goes by the same command.
    if (names.includes("asks")) await present(`${fleetState}${suffixOf("ask-output")}`);
    const list = names.join(", ");
    if (list !== "") lines.push(`  ${list[0]!.toUpperCase()}${list.slice(1)}: ${dirname(fleetState)}`);
  }
  if (files.length > 0) lines.push(`  To delete them for good: ${removalCommand(files, platform)}`);
  return lines.length === 0 ? [] : ["Kept:", ...lines];
}

async function imageLines({ fleetStates }: PersonalPaths, removing: readonly string[]): Promise<string[]> {
  const lines: string[] = [];
  for (const fleetState of fleetStates) {
    const folder = `${fleetState}${suffixOf("images")}`;
    if (!removing.some((path) => contains(path, folder))) continue;
    try {
      if ((await readdir(folder)).length > 0) lines.push(`  Chat and answer images: ${folder}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") lines.push(`  Chat and answer images: could not check ${folder}`);
    }
  }
  return lines;
}

type Gateways = readonly Readonly<{ gateway: ModelGatewayInstallRecord | undefined; docker: ModelGatewayDockerAdapter }>[];

async function gatewayLines(gateways: Gateways): Promise<string[]> {
  for (const { gateway, docker } of gateways) {
    if (!(await previewGateway(gateway, docker)).includes(BALANCER_SIGN_OUT)) continue;
    return [`  Model gateway sign-ins${await dockerAvailable(docker) ? "" : ": Docker did not answer"}`];
  }
  return [];
}

/** What stays of the person's, then what is deleted for good; the second list goes last, next to the question. */
export async function keptAndLostLines(personal: PersonalPaths, state: StatePlan, gateways: Gateways, platform: NodeJS.Platform): Promise<string[]> {
  const lost = [...await imageLines(personal, state.remove), ...await gatewayLines(gateways)];
  return [...await keptLines(personal, platform), ...lost.length === 0 ? [] : ["Deleted for good:", ...lost]];
}
