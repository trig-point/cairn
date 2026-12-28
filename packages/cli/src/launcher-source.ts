import { join, win32 } from "node:path";
import { pathIdentity, pathRulesFor } from "./path-identity.ts";

export async function withLauncherLock<Result>(tools: string, publish: () => Promise<Result>): Promise<Result> {
  const { DatabaseSync } = await import("node:sqlite");
  const lock = new DatabaseSync(join(tools, "launcher.lock.db"));
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    return await publish();
  } catch (error) {
    if ((error as { errcode?: number }).errcode === 5) throw new Error("Launcher update lock is held. Rerun the install.", { cause: error });
    throw error;
  } finally { lock.close(); }
}

/** Where the bootstrap records the launchers it wrote, inside its tools folder. */
export function launcherManifestPath(tools: string): string { return join(tools, "launcher.json"); }

export function launcherKey(platform: string, path: string): string { return pathIdentity(path, pathRulesFor(platform)); }

export function launcherHashes(value: unknown): Record<string, string[]> {
  const hashes = Object.create(null) as Record<string, string[]>;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return hashes;
  for (const [path, recorded] of Object.entries(value)) {
    if (!Array.isArray(recorded)) continue;
    hashes[path] = recorded.filter((item): item is string => typeof item === "string");
  }
  return hashes;
}

export function launcherDigests(hashes: Record<string, string[]>, platform: string, path: string): string[] {
  const rules = pathRulesFor(platform);
  const key = pathIdentity(path, rules);
  return Object.entries(hashes).flatMap(([original, digests]) => rules.isAbsolute(original) && pathIdentity(original, rules) === key ? digests : []);
}

export function launcherSourceMatches(source: string, checkout: string, binary: string, digest: string): boolean {
  const lines = source.split("\n");
  const declaredPath = (prefix: string): string | undefined => {
    const line = lines.find(line => line.startsWith(prefix) && line.endsWith(";"));
    if (line === undefined) return undefined;
    try {
      const value: unknown = JSON.parse(line.slice(prefix.length, -1));
      return typeof value === "string" ? value : undefined;
    } catch { return undefined; }
  };
  const savedCheckout = declaredPath("const checkout=");
  const savedBinary = declaredPath("const binary=");
  return savedCheckout !== undefined && savedBinary !== undefined && win32.isAbsolute(savedCheckout) && win32.isAbsolute(savedBinary)
    && launcherKey("win32", savedCheckout) === launcherKey("win32", checkout)
    && launcherKey("win32", savedBinary) === launcherKey("win32", binary)
    && source === launcherSource(savedCheckout, "cairn", savedBinary, digest);
}

export function launcherSource(checkout: string, name: string, binary: string, sha256: string): string {
  return `#!/usr/bin/env node
import {pathToFileURL} from 'node:url';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const checkout=${JSON.stringify(checkout)};
const binary=${JSON.stringify(binary)};
const fail=()=>{console.error('${name}: Installed binary changed; rerun the bootstrap.');process.exit(1);};
try{if(createHash('sha256').update(readFileSync(binary)).digest('hex')!==${JSON.stringify(sha256)})fail();}catch{fail();}
process.argv[1]=binary;
await import(pathToFileURL(binary).href);
`;
}
