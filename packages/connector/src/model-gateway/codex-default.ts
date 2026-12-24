import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { isMissingFileError, serializeByPath } from "../trust/shared.ts";
import { CODEX_BASE_PATH } from "./lane-ingress.ts";

/** The Codex provider id the gateway route defines. */
const GATEWAY_CODEX_PROVIDER = "cairn-gateway";
const PROVIDER = `model_providers.${GATEWAY_CODEX_PROVIDER}`;
const BEGIN = "# >>> cairn model gateway >>>";
const END = "# <<< cairn model gateway <<<";
type Setting = readonly [key: string, value: string];
const AUTH_KEYS = [`${PROVIDER}.auth.command`, `${PROVIDER}.auth.args`];

/** The provider as dotted TOML settings: the launch flags and the config block are both rendered from this. */
export function codexProviderSettings(port: number): readonly Setting[] {
  return [
    [`${PROVIDER}.name`, "'openai'"],
    [`${PROVIDER}.base_url`, `'http://127.0.0.1:${String(port)}${CODEX_BASE_PATH}'`],
    [`${PROVIDER}.wire_api`, "'responses'"],
    [`${PROVIDER}.supports_websockets`, "true"],
    ["model_provider", `'${GATEWAY_CODEX_PROVIDER}'`],
  ];
}

export type CodexDefault = Readonly<{ port: number; node: string; launcher: string }>;

/** The block also runs a key-free check, so a down gateway is named. */
function blockLines({ port, node, launcher }: CodexDefault): readonly string[] {
  return [...codexProviderSettings(port),
    [AUTH_KEYS[0]!, JSON.stringify(node)] as const,
    [AUTH_KEYS[1]!, JSON.stringify([launcher, "codex-gateway-check", String(port)])] as const,
  ].map(([key, value]) => `${key}=${value}`);
}

const OWNED = new Set([...codexProviderSettings(0).map(([key]) => key), ...AUTH_KEYS]);

/** A provider someone else picked inside the markers is theirs, not ours. */
function owned(line: string): boolean {
  const separator = line.indexOf("=");
  const key = line.slice(0, separator).trim();
  return separator > 0 && OWNED.has(key) && (key !== "model_provider" || line.includes(GATEWAY_CODEX_PROVIDER));
}

export type CodexDefaultEdit = Readonly<{ text: string }> | Readonly<{ skipped: string }>;

function document(text: string): Record<string, unknown> | Error {
  try { return parse(text); } catch (error: unknown) { return error as Error; }
}

/** `parsed` without the provider Cairn defines, so two documents can be compared on everything else. */
function withoutOurs(parsed: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...parsed };
  if (copy.model_provider === GATEWAY_CODEX_PROVIDER) delete copy.model_provider;
  const providers = { ...(copy.model_providers as Record<string, unknown> | undefined) };
  delete providers[GATEWAY_CODEX_PROVIDER];
  if (Object.keys(providers).length === 0) delete copy.model_providers;
  else copy.model_providers = providers;
  return copy;
}

/** Adds, replaces or (without `value`) removes the block, keeping every line that is not Cairn's. */
export function editCodexDefault(source: string, value: CodexDefault | undefined): CodexDefaultEdit {
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lines = source.slice(bom.length).split(/(?<=\n)/u);
  const marked = (marker: string) => lines.flatMap((line, index) => line.trimEnd() === marker ? [index] : []);
  const [begins, ends] = [marked(BEGIN), marked(END)];
  const paired = begins.length === 1 && ends.length === 1 && begins[0]! < ends[0]!;
  if (!paired && begins.length + ends.length > 0) return { skipped: "its Cairn markers are unpaired" };
  const before = paired ? lines.slice(0, begins[0]).join("") : "";
  const after = paired ? lines.slice(ends[0]! + 1).join("") : lines.join("");
  const kept = paired ? lines.slice(begins[0]! + 1, ends[0]).filter((line) => !owned(line)).join("") : "";
  const rest = `${before}${kept}${after}`;
  if (value === undefined) return { text: paired ? `${bom}${rest}` : source };
  const theirs = document(rest);
  if (theirs instanceof Error) return { skipped: "it is not valid TOML" };
  const taken = ["model_provider", "profile"].find((key) => theirs[key] !== undefined)
    ?? ((theirs.model_providers as Record<string, unknown> | undefined)?.[GATEWAY_CODEX_PROVIDER] === undefined ? undefined : GATEWAY_CODEX_PROVIDER);
  if (taken !== undefined) return { skipped: `it already sets ${taken}` };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const block = [BEGIN, ...blockLines(value)].map((line) => `${line}${eol}`).join("");
  const text = `${bom}${before}${block}${kept}${END}${eol}${after}`;
  const written = document(text.slice(bom.length));
  if (written instanceof Error || !isDeepStrictEqual(withoutOurs(written), withoutOurs(theirs))) return { skipped: "it cannot hold the block" };
  return { text };
}

export type CodexDefaultWrite = "written" | "unchanged" | Readonly<{ skipped: string }>;

async function rewrite(path: string, edit: (source: string) => CodexDefaultEdit): Promise<CodexDefaultWrite> {
  return await serializeByPath(path, async () => {
    let mode: number | undefined;
    let source = "";
    try {
      const found = await lstat(path);
      if (!found.isFile()) return { skipped: "it is not a regular file" };
      mode = found.mode & 0o777;
      source = await readFile(path, "utf8");
    } catch (error: unknown) {
      if (!isMissingFileError(error)) return { skipped: `it cannot be read (${(error as NodeJS.ErrnoException).code ?? "unknown"})` };
    }
    const next = edit(source);
    if ("skipped" in next) return next;
    if (next.text === source) return "unchanged";
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // A rename would drop a Windows file's own access rules, so an existing file is written in place.
    if (process.platform === "win32" && mode !== undefined) {
      await writeFile(path, next.text);
      return "written";
    }
    const staging = `${path}.cairn-${process.pid}-${randomUUID()}.tmp`;
    try {
      await writeFile(staging, next.text, { mode: mode ?? 0o600, flag: "wx" });
      await chmod(staging, mode ?? 0o600);
      await rename(staging, path);
    } finally {
      await rm(staging, { force: true });
    }
    return "written";
  });
}

export async function writeCodexDefault(path: string, value: CodexDefault | undefined): Promise<CodexDefaultWrite> {
  return await rewrite(path, (source) => editCodexDefault(source, value));
}

/** Points an existing block at the port the connector listens on; a file without one is left alone. */
export async function repairCodexDefaultPort(path: string, port: number): Promise<CodexDefaultWrite> {
  return await rewrite(path, (source) => {
    const start = source.indexOf(BEGIN);
    const end = source.indexOf(END);
    if (start < 0 || end < start) return { text: source };
    const block = source.slice(start, end);
    const old = new RegExp(`${PROVIDER.replaceAll(".", "\\.")}\\.base_url='http://127\\.0\\.0\\.1:(\\d+)/`, "u").exec(block)?.[1];
    if (old === undefined) return { text: source };
    const moved = block.replace(`127.0.0.1:${old}/`, `127.0.0.1:${String(port)}/`)
      .replace(`,"codex-gateway-check","${old}"]`, `,"codex-gateway-check","${String(port)}"]`);
    return { text: `${source.slice(0, start)}${moved}${source.slice(end)}` };
  });
}
