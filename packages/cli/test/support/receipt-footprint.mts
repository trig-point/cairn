import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { InstallReceipt, ReceiptEntry } from "@cairn/contract/install-receipt";

// The footprint guard's reading of a home (CAI-3269), shared by each setup writer's test.

const PROFILES = new Set([".zprofile", ".bash_profile", ".bash_login", ".profile"]);

type Footprint = Readonly<{ paths: ReadonlySet<string>; lines: ReadonlySet<string> }>;

/** Every path under home, and every non-empty line of a shell profile, as `path` and `path<TAB>line`. */
export async function footprint(home: string): Promise<Footprint> {
  const paths = new Set<string>();
  const lines = new Set<string>();
  const walk = async (path: string): Promise<void> => {
    const entry = await lstat(path);
    if (path !== home) paths.add(path);
    if (entry.isDirectory()) for (const name of await readdir(path)) await walk(join(path, name));
    else if (PROFILES.has(relative(home, path))) for (const line of (await readFile(path, "utf8")).split("\n")) if (line.trim() !== "") lines.add(`${path}\t${line}`);
  };
  await walk(home);
  return { paths, lines };
}

/**
 * What the writer left that no receipt entry names. A created folder, other than the one holding the receipt, and an agent CLI
 * path cover what is under them; a shared or pre-existing entry names only its own path, and a line its file.
 */
export function unrecorded(before: Footprint, after: Footprint, receipt: InstallReceipt | undefined, receiptFile: string, segments: readonly string[],
  userEnvironment: ReadonlyMap<string, string> = new Map()): string[] {
  const entries = receipt?.entries ?? [];
  const under = (root: string, path: string) => root === path || (path.startsWith(root) && /^[\\/]/u.test(path.slice(root.length)));
  const covers = (entry: Extract<ReceiptEntry, { kind: "folder" | "file" }>, path: string) => entry.ownership === "created" && !under(entry.path, receiptFile) ? under(entry.path, path) : entry.path === path;
  const named = (path: string) => entries.some((entry) => ((entry.kind === "folder" || entry.kind === "file") && covers(entry, path))
    || (entry.kind === "agent-cli" && entry.paths.some((root) => under(root, path))) || (entry.kind === "line" && entry.path === path) || (entry.kind === "launchd" && entry.plist === path));
  return [
    ...[...after.paths].filter((path) => !before.paths.has(path) && path !== receiptFile && !named(path)),
    ...[...after.lines].filter((line) => !before.lines.has(line) && !entries.some((entry) => entry.kind === "line" && `${entry.path}\t${entry.text}` === line)),
    ...segments.filter((segment) => !entries.some((entry) => entry.kind === "path-segment" && entry.segment === segment)).map((segment) => `user Path: ${segment}`),
    ...[...userEnvironment].filter(([name, value]) => !entries.some((entry) => entry.kind === "windows-user-env" && entry.name === name && entry.value === value)).map(([name, value]) => `user environment: ${name}=${value}`),
  ];
}
