import { readdirSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const PLACES_PER_NAME = 15;
const USES_LIMIT_BYTES = 80 * 1024;
const LINE_CHARACTERS = 200;
// agy reads hooks, agents and MCP servers from these, so a committed one would run under the seat.
const AGENT_CONFIG_NAMES: ReadonlySet<string> = new Set([".agents", ".agent", "_agents", "_agent", ".gemini", ".claude", ".codex",
  ".mcp.json", "gemini.md"]);
export const NEON_PATCH_FILE = "review-patch.diff";
export const NEON_LIST_FILE = "review-files.txt";
export const NEON_USES_FILE = "review-uses.txt";
export const NEON_MESSAGES_FILE = "review-commits.txt";

// An aid for a reader with no search, not a parse: a name it misses only means less context.
const DECLARED = /\b(?:function\*?|const|let|var|class|interface|type|enum|def|func|fn|struct|trait)\s+([A-Za-z_$][\w$]*)/gu;
const METHOD = /^[+-]\s+(?:(?:export|public|private|protected|static|async|get|set)\s+)*([A-Za-z_$][\w$]*)\([^;]*\)(?::[^=;]*)?\s*\{/u;
const KEYWORDS: ReadonlySet<string> = new Set(["if", "for", "while", "switch", "catch", "function", "return"]);

function changedNames(patch: string): string[] {
  const names = new Set<string>();
  for (const line of patch.split("\n")) {
    if (!/^(?:@@|[+-](?![+-]{2} ))/u.test(line)) continue;
    for (const found of line.matchAll(DECLARED)) names.add(found[1]!);
    const method = METHOD.exec(line)?.[1];
    if (method !== undefined) names.add(method);
  }
  return [...names].filter(name => name.length > 2 && !KEYWORDS.has(name));
}

function listFiles(root: string, folder = root): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const path = join(folder, entry.name);
    if (!AGENT_CONFIG_NAMES.has(entry.name.toLowerCase())) return entry.isDirectory() ? listFiles(root, path) : [relative(root, path).replaceAll(sep, "/")];
    rmSync(path, { recursive: true, force: true });
    return [];
  });
}

const inTests = (path: string): boolean => /\.test\.|(?:^|\/)tests?\//u.test(path);

async function namedPlaces(root: string, files: readonly string[], names: readonly string[], signal: AbortSignal) {
  const places = new Map(names.map(name => [name, [] as string[]]));
  if (!names.length) return places;
  const escaped = names.map(name => name.replaceAll("$", String.raw`\$`)).join("|");
  const word = new RegExp(String.raw`(?<![\w$])(?:${escaped})(?![\w$])`, "gu");
  for (const path of [...files.filter(file => !inTests(file)), ...files.filter(inTests)]) {
    signal.throwIfAborted();
    const text = await readFile(join(root, path), "utf8");
    if (text.includes("\0")) continue;
    text.split("\n").forEach((line, index) => {
      for (const name of new Set(line.match(word))) {
        const found = places.get(name)!;
        if (found.length <= PLACES_PER_NAME) found.push(`${path}:${index + 1}: ${line.trim().slice(0, LINE_CHARACTERS)}`);
      }
    });
  }
  return places;
}

/** Adds the patch, the commit messages, a file list and the places each changed name is used to a writable copy of the committed files. */
export async function writeNeonContext(root: string, patch: string, messages: readonly string[], signal: AbortSignal): Promise<void> {
  const files = listFiles(root).sort();
  const places = await namedPlaces(root, files, changedNames(patch), signal);
  let uses = "Lines that name what the patch declares or changes (path:line: text), source before tests.\n";
  for (const [name, found] of [...places].sort((left, right) => left[1].length - right[1].length)) {
    const block = [`\n## ${name}`, ...found.slice(0, PLACES_PER_NAME),
      ...(found.length > PLACES_PER_NAME ? [`(more than ${PLACES_PER_NAME} lines; the rest are not shown)`] : [])].join("\n") + "\n";
    if (Buffer.byteLength(uses) + Buffer.byteLength(block) <= USES_LIMIT_BYTES) uses += block;
  }
  const write = (name: string, text: string) => writeFile(join(root, name), text, { flag: "wx", mode: 0o400 });
  await write(NEON_PATCH_FILE, patch);
  await write(NEON_LIST_FILE, `${files.join("\n")}\n`);
  await write(NEON_USES_FILE, uses);
  if (messages.length) await write(NEON_MESSAGES_FILE, messages.join("\n\n"));
}
