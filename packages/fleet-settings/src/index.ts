const OMIT = "default";
const KEY_SHAPE = /^[A-Z][A-Z0-9_]*$/;
const VALUE_SHAPE = /^[A-Za-z0-9._/:@+,=-]+$/;

export class RegistryError extends Error {
  override readonly name = "RegistryError";
}

export type Entry = { readonly value: string; readonly line: number };
export type Registry = { readonly source: string; readonly entries: ReadonlyMap<string, Entry> };

export function parseRegistry(text: string, source: string): Registry {
  const entries = new Map<string, Entry>();
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  lines.forEach((raw, index) => {
    const line = index + 1;
    const where = `${source}:${line}`;
    if (raw.includes("\r")) throw new RegistryError(`${where}: carriage return; shell would keep it in the value`);
    // A shell splits words only on space and tab; JavaScript's `\s` also matches U+00A0, which a shell would run.
    if (/^[ \t]*$/.test(raw) || /^[ \t]*#/.test(raw)) return;
    const separator = raw.indexOf("=");
    if (separator < 1) throw new RegistryError(`${where}: not a KEY=VALUE line: ${raw}`);
    const key = raw.slice(0, separator);
    const value = raw.slice(separator + 1);
    if (!KEY_SHAPE.test(key)) throw new RegistryError(`${where}: key ${JSON.stringify(key)} is not an upper-case shell name`);
    if (value === "") throw new RegistryError(`${where}: ${key} is empty; write \`${OMIT}\` to omit a value`);
    if (!VALUE_SHAPE.test(value)) throw new RegistryError(`${where}: ${key} has a value that is not shell-safe unquoted: ${value}`);
    const earlier = entries.get(key);
    if (earlier !== undefined) throw new RegistryError(`${where}: ${key} is already set on line ${earlier.line}`);
    entries.set(key, { value, line });
  });
  return { source, entries };
}

export type Mode = "install" | "diff" | "force" | "reset-all" | { readonly kind: "reset"; readonly key: string };

export type InstallRecord = {
  readonly version: 1;
  readonly template: string;
  readonly host?: string;
  readonly templateCommit: string | null;
  readonly writtenAt: string;
  readonly values: Readonly<Record<string, string>>;
};

export type Change =
  | { readonly kind: "added"; readonly key: string; readonly value: string }
  | { readonly kind: "kept"; readonly key: string; readonly local: string; readonly template: string }
  | { readonly kind: "updated"; readonly key: string; readonly from: string; readonly to: string }
  | { readonly kind: "pinned"; readonly key: string; readonly local: string; readonly default: string }
  | { readonly kind: "reset"; readonly key: string; readonly from: string; readonly to: string }
  | { readonly kind: "local-only"; readonly key: string; readonly value: string };

/** Keep machine pins and local-only keys; update defaults that still equal their recorded values. */
export function mergeRegistries(templateText: string, template: Registry, local: Registry, recorded?: InstallRecord,
  mode: Mode = "install"): { text: string; changes: Change[]; notices: string[] } {
  const changes: Change[] = [];
  let missingRecord = false;
  const entriesByLine = new Map([...template.entries].map(([key, entry]) => [entry.line, { key, value: entry.value }]));
  const lines = templateText.split("\n").map((line, index) => {
    const entry = entriesByLine.get(index + 1);
    if (entry === undefined) return line;
    const { key, value: templateValue } = entry;
    const localEntry = local.entries.get(key);
    if (localEntry === undefined) {
      changes.push({ kind: "added", key, value: templateValue });
      return line;
    }
    const previous = recorded?.values[key];
    if (localEntry.value === templateValue) return line;
    if (previous === undefined) missingRecord = true;
    if ((mode === "reset-all" || (typeof mode === "object" && mode.key === key)) && localEntry.value !== previous) {
      changes.push({ kind: "reset", key, from: localEntry.value, to: templateValue });
      return line;
    }
    if (previous === undefined) {
      changes.push({ kind: "kept", key, local: localEntry.value, template: templateValue });
      return `${key}=${localEntry.value}`;
    }
    if (localEntry.value === previous) {
      // Untouched defaults must update during resets too, or the new record would turn them into pins.
      if (localEntry.value !== templateValue) changes.push({ kind: "updated", key, from: localEntry.value, to: templateValue });
      return line;
    }
    changes.push({ kind: "pinned", key, local: localEntry.value, default: templateValue });
    return `${key}=${localEntry.value}`;
  });
  const localOnly = [...local.entries].filter(([key]) => !template.entries.has(key));
  if (localOnly.length > 0) {
    if (lines.at(-1) === "") lines.pop();
    lines.push("", "# ── LOCAL-ONLY KEYS (set on this machine, absent from the repo template) ──", "");
    for (const [key, entry] of localOnly) {
      lines.push(`${key}=${entry.value}`);
      changes.push({ kind: "local-only", key, value: entry.value });
    }
    lines.push("");
  }
  return { text: lines.join("\n"), changes,
    notices: missingRecord ? ["no install record; pins cannot be told from stale defaults"] : [] };
}

export function parseInstallRecord(record: unknown, source = "install record"): InstallRecord {
  try {
    if (typeof record !== "object" || record === null || Array.isArray(record)) throw new Error("expected an object");
    const fields = record as Record<string, unknown>;
    if (fields.version !== 1) throw new Error("expected version 1");
    if (typeof fields.template !== "string" || fields.template.length === 0) throw new Error("missing template path");
    if (fields.host !== undefined && (typeof fields.host !== "string" || fields.host.length === 0)) throw new Error("invalid host");
    if (fields.templateCommit !== null && (typeof fields.templateCommit !== "string" || !/^[a-f0-9]{40,64}$/.test(fields.templateCommit))) {
      throw new Error("expected a git SHA or null for templateCommit");
    }
    if (typeof fields.writtenAt !== "string" || !Number.isFinite(Date.parse(fields.writtenAt))) throw new Error("invalid writtenAt");
    if (typeof fields.values !== "object" || fields.values === null || Array.isArray(fields.values)) throw new Error("expected values object");
    const values = Object.entries(fields.values);
    for (const [key, value] of values) {
      if (typeof value !== "string") throw new Error("values must be strings");
      const parsed = parseRegistry(`${key}=${value}`, source);
      if (parsed.entries.size !== 1 || parsed.entries.get(key)?.value !== value) throw new Error(`invalid entry ${JSON.stringify(key)}`);
    }
    return record as InstallRecord;
  } catch (error) {
    throw new RegistryError(`invalid install record ${source}: ${(error as Error).message}`);
  }
}

export { modelDefaultsVersion } from "./version.ts";
