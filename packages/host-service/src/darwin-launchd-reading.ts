import { AGY_LAUNCHER_PATH_KEY, AGY_PATH_KEY } from "./antigravity-service.ts";
import { SERVICE_ENVIRONMENT_KEYS } from "./service.ts";

export type LaunchdReading = Readonly<{
  fields: Map<string, string[]>;
  blocks: Map<string, string[]>;
}>;

export function parseLaunchdReading(
  stdout: string,
  target: string,
  selected: ReadonlySet<string>,
): LaunchdReading | undefined {
  const lines = stdout.replace(/\n$/u, "").split("\n");
  if (lines[0] !== target + " = {" || lines.at(-1) !== "}") return undefined;
  const fields = new Map<string, string[]>();
  const blocks = new Map<string, string[]>();
  const body = lines.slice(1, -1).values();
  for (const line of body) {
    if (line === "") continue;
    const field = /^\t([^\t].*?) = (.*)$/u.exec(line);
    if (field === null) {
      if (!unrelatedDiagnostic(line, selected)) return undefined;
      continue;
    }
    const key = field[1]!;
    const value = field[2]!;
    const keep = selected.has(key);
    if (keep) {
      const occurrences = fields.get(key) ?? [];
      occurrences.push(value);
      fields.set(key, occurrences);
    }
    if (value === "{") {
      const contents = readBlock(body, keep);
      if (contents === undefined) return undefined;
      if (keep) blocks.set(key, contents);
    }
  }
  return { fields, blocks };
}
function readBlock(lines: IterableIterator<string>, keep: boolean): string[] | undefined {
  const contents: string[] = [];
  for (const line of lines) {
    if (line === "\t}") return contents;
    if (line === "}") return undefined;
    if (!keep) continue;
    if (!line.startsWith("\t\t")) return undefined;
    contents.push(line.slice(2));
  }
  return undefined;
}

function unrelatedDiagnostic(line: string, selected: ReadonlySet<string>): boolean {
  return /^\t[^\t}]/u.test(line) && ![...selected].some(key => line === "\t" + key || line.startsWith("\t" + key + " "));
}

const ENVIRONMENT_BLOCK = /^(?:inherited |default )?environment$/u;
export const CONNECTOR_ENVIRONMENT_KEYS = new Set<string>([...SERVICE_ENVIRONMENT_KEYS, "PATH", AGY_PATH_KEY, AGY_LAUNCHER_PATH_KEY]);
const CONFIG_VALUES = new Set(["HOME", "XDG_CONFIG_HOME"]);

/** Selects the launchd fields needed for qualification and keeps other environment values out of the result. */
export function selectLaunchdLine(selected: ReadonlySet<string>): (line: string) => string | undefined {
  let first = true;
  let nested: { key: string; keep: boolean } | undefined;
  return line => {
    if (first) {
      first = false;
      return line;
    }
    if (nested !== undefined) {
      const { key, keep } = nested;
      if (line === "\t}") nested = undefined;
      if (!keep) return line === "}" ? "\tinvalid block" : undefined;
      return ENVIRONMENT_BLOCK.test(key) ? selectEnvironmentLine(line, key, selected) : line;
    }
    const field = /^\t([^\t].*?) = (.*)$/u.exec(line);
    if (selected.has("services") && line.startsWith("\t\t")) return undefined;
    if (field === null) return line === "" || line === "}" || !unrelatedDiagnostic(line, selected) ? line : undefined;
    const key = field[1]!;
    const keep = selected.has(key);
    if (field[2] === "{") nested = { key, keep };
    return keep ? line : undefined;
  };
}

function selectEnvironmentLine(line: string, blockName: string, selected: ReadonlySet<string>): string {
  if (line === "\t}") return line;
  const entry = /^\t\t([A-Za-z_][A-Za-z0-9_]*) => /u.exec(line);
  if (entry === null) return "\t\tinvalid environment entry";
  const key = entry[1]!;
  const allowed = selected.has("arguments") ? CONNECTOR_ENVIRONMENT_KEYS : CONFIG_VALUES;
  return allowed.has(key) && (blockName === "environment" || key === "PATH" || allowed === CONFIG_VALUES)
    ? line
    : entry[0];
}
