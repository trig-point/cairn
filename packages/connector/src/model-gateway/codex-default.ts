import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { isGrokAccount, type GrokModelLimits } from "@cairn/contract";
import { isMissingFileError, serializeByPath } from "../trust/shared.ts";
import { CODEX_BASE_PATH } from "./lane-ingress.ts";

/** The provider id a gateway lane's launch flags define. */
const LANE_PROVIDER = "cairn-gateway";
/** The block's own id: Codex merges one id's settings, so a shared one would hand lanes the block's auth command. */
const BLOCK_PROVIDER = "cairn-gateway-default";
const BEGIN = "# >>> cairn model gateway >>>";
const END = "# <<< cairn model gateway <<<";
type Setting = readonly [key: string, value: string];

/** The provider as dotted TOML settings: the launch flags and the config block are both rendered from this. */
export function codexProviderSettings(port: number, provider: string = LANE_PROVIDER): readonly Setting[] {
  const table = `model_providers.${provider}`;
  return [
    [`${table}.name`, "'openai'"],
    [`${table}.base_url`, `'http://127.0.0.1:${String(port)}${CODEX_BASE_PATH}'`],
    [`${table}.wire_api`, "'responses'"],
    [`${table}.supports_websockets`, "true"],
    ["model_provider", `'${provider}'`],
  ];
}

/** A paid lane's own id: a resume by hand then finds no provider, and never goes on with a subscription. */
export const PAID_CODEX_PROVIDER = "cairn-gateway-paid";

export function codexPaidProviderSettings(port: number, name: string): readonly Setting[] {
  const table = `model_providers.${PAID_CODEX_PROVIDER}`;
  const base: readonly Setting[] = [
    // The lower-case name keeps compaction an ordinary model request.
    [`${table}.name`, "'openai'"],
    [`${table}.base_url`, `'http://127.0.0.1:${String(port)}/paid/${name}/v1'`],
    [`${table}.wire_api`, "'responses'"],
    [`${table}.supports_websockets`, "false"],
    ["model_provider", `'${PAID_CODEX_PROVIDER}'`],
  ];
  if (!isGrokAccount(name)) return base;
  return [
    ...base,
    [`${table}.stream_max_retries`, "0"],
    [`${table}.request_max_retries`, "0"],
    [`${table}.stream_idle_timeout_ms`, "900000"],
  ];
}

/** Model limits and disabled tools for Codex on the Grok account route. */
export function codexGrokRouteFlags(limits: GrokModelLimits): readonly string[] {
  const settings: readonly Setting[] = [
    ["model_context_window", String(limits.contextWindow)],
    ["model_auto_compact_token_limit", String(limits.autoCompactTokenLimit)],
    ["web_search", "'disabled'"],
    ["features.apps", "false"],
    ["agents.enabled", "false"],
    ["features.multi_agent", "false"],
    ["features.multi_agent_v2", "false"],
  ];
  return settings.flatMap(([key, value]) => ["-c", `${key}=${value}`]);
}

/** `entry` is the installing release's own CLI: it exists during a first install and knows the check command. */
export type CodexDefault = Readonly<{ port: number; node: string; entry: string }>;

/** The block also runs a key-free check, so a down gateway is named. */
function blockLines({ port, node, entry }: CodexDefault, choose: boolean): readonly string[] {
  return [...codexProviderSettings(port, BLOCK_PROVIDER).filter(([key]) => choose || key !== "model_provider"),
    [`model_providers.${BLOCK_PROVIDER}.auth.command`, JSON.stringify(node)] as const,
    [`model_providers.${BLOCK_PROVIDER}.auth.args`, JSON.stringify([entry, "codex-gateway-check", String(port)])] as const,
  ].map(([key, value]) => `${key}=${value}`);
}

const OWNED_KEYS = new Set(["name", "base_url", "wire_api", "supports_websockets", "auth"]);
const OWNED_AUTH_KEYS = new Set(["command", "args"]);
type Table = Record<string, unknown>;

/** Judged by the parsed value: a line is Cairn's only when everything it sets is something Cairn writes. */
function owned(line: string): boolean {
  const parsed = document(line);
  if (parsed instanceof Error) return false;
  if (parsed.model_provider !== undefined) return parsed.model_provider === BLOCK_PROVIDER;
  const mine = (parsed.model_providers as Table | undefined)?.[BLOCK_PROVIDER] as Table | undefined;
  return mine !== undefined && Object.keys(mine).every((key) => OWNED_KEYS.has(key))
    && Object.keys((mine.auth as Table | undefined) ?? {}).every((key) => OWNED_AUTH_KEYS.has(key));
}

const isHeader = (line: string): boolean => /^\s*\[/u.test(line);

/** Cairn writes above the first table header only, so anything under one is someone else's. */
function keptInside(lines: readonly string[]): string {
  const header = lines.findIndex(isHeader);
  const top = header < 0 ? lines.length : header;
  return [...lines.slice(0, top).filter((line) => !owned(line)), ...lines.slice(top)].join("");
}

const linesOf = (source: string): string[] => source.replace(/^\uFEFF/u, "").split(/(?<=\n)/u);
/** A marker counts only as a whole line, so a block someone commented out is not one. */
const marked = (lines: readonly string[], marker: string): number[] => lines.flatMap((line, index) => line.trimEnd() === marker ? [index] : []);

type Span = Readonly<{ begin: number; inner: number; after: number }> | "none" | "unpaired";

/**
 * Where the block is. Codex drops the end mark when the table under it is removed, so a begin mark
 * followed by nothing but Cairn's lines up to the next table still counts.
 */
function blockSpan(lines: readonly string[]): Span {
  const [begins, ends] = [marked(lines, BEGIN), marked(lines, END)];
  if (begins.length === 0 && ends.length === 0) return "none";
  const begin = begins[0];
  if (begin === undefined || begins.length !== 1 || ends.length > 1) return "unpaired";
  if (ends[0] !== undefined) return ends[0] > begin ? { begin, inner: ends[0], after: ends[0] + 1 } : "unpaired";
  const header = lines.findIndex((line, index) => index > begin && isHeader(line));
  let end = header < 0 ? lines.length : header;
  while (end > begin + 1 && lines[end - 1]!.trim() === "") end -= 1;
  const inside = lines.slice(begin + 1, end).filter((line) => line.trim() !== "");
  return inside.length > 0 && inside.every(owned) ? { begin, inner: end, after: end } : "unpaired";
}

export type CodexDefaultEdit = Readonly<{ text: string }> | Readonly<{ skipped: string }>;

function document(text: string): Record<string, unknown> | Error {
  try { return parse(text); } catch (error: unknown) { return error as Error; }
}

/** `parsed` without the provider Cairn defines, so two documents can be compared on everything else. */
function withoutOurs(parsed: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...parsed };
  if (copy.model_provider === BLOCK_PROVIDER) delete copy.model_provider;
  const providers = { ...(copy.model_providers as Record<string, unknown> | undefined) };
  delete providers[BLOCK_PROVIDER];
  if (Object.keys(providers).length === 0) delete copy.model_providers;
  else copy.model_providers = providers;
  return copy;
}

/** Adds, replaces or (without `value`) removes the block, keeping every line that is not Cairn's. */
export function editCodexDefault(source: string, value: CodexDefault | undefined): CodexDefaultEdit {
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lines = linesOf(source);
  const found = blockSpan(lines);
  if (found === "unpaired") return { skipped: "its Cairn markers are unpaired" };
  const present = found !== "none";
  const before = present ? lines.slice(0, found.begin).join("") : "";
  const after = present ? lines.slice(found.after).join("") : lines.join("");
  const kept = present ? keptInside(lines.slice(found.begin + 1, found.inner)) : "";
  const rest = `${before}${kept}${after}`;
  if (value === undefined) return { text: present ? `${bom}${rest}` : source };
  const theirs = document(rest);
  if (theirs instanceof Error) return { skipped: "it is not valid TOML" };
  // These stop only the first write: an existing block follows the live port and release, or older conversations keep a dead one.
  const taken = present ? undefined : ["model_provider", "profile", "openai_base_url"].find((key) => theirs[key] !== undefined)
    ?? ((theirs.model_providers as Table | undefined)?.[BLOCK_PROVIDER] === undefined ? undefined : BLOCK_PROVIDER);
  if (taken !== undefined) return { skipped: `it already sets ${taken}` };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const block = [BEGIN, ...blockLines(value, theirs.model_provider === undefined)].map((line) => `${line}${eol}`).join("");
  const text = `${bom}${before}${block}${kept}${END}${eol}${after}`;
  const written = document(text.slice(bom.length));
  if (written instanceof Error || !isDeepStrictEqual(withoutOurs(written), withoutOurs(theirs))) return { skipped: "it cannot hold the block" };
  return { text };
}

export type CodexDefaultWrite = "written" | "unchanged" | Readonly<{ skipped: string }> | Readonly<{ failed: string }>;
export type CodexConfigFile = Readonly<{ source: string; mode: number | undefined }> | Readonly<{ skipped: string }>;

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "unknown";

/** The writer and the setup check both read through this, so they leave the same files alone. */
export async function readCodexConfig(path: string): Promise<CodexConfigFile> {
  try {
    const found = await lstat(path);
    if (!found.isFile()) return { skipped: "it is not a regular file" };
    return { source: await readFile(path, "utf8"), mode: found.mode & 0o777 };
  } catch (error: unknown) {
    return isMissingFileError(error) ? { source: "", mode: undefined } : { skipped: `it cannot be read (${errorCode(error)})` };
  }
}

/** Whether a Codex reading this file lands on Cairn's block. It follows a link, as Codex does. */
export async function codexDefaultsToCairn(path: string): Promise<boolean> {
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (error: unknown) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
  const parsed = document(source.replace(/^\uFEFF/u, ""));
  if (parsed instanceof Error) return false;
  const profile = (parsed.profiles as Table | undefined)?.[String(parsed.profile)] as Table | undefined;
  return (profile?.model_provider ?? parsed.model_provider) === BLOCK_PROVIDER;
}

type Files = Readonly<{ writeFile: typeof writeFile; rm: typeof rm }>;

async function discard(copy: string, files: Files): Promise<void> {
  await files.rm(copy, { force: true }).catch((error: unknown) => process.emitWarning(`Cairn could not delete ${copy}: ${errorCode(error)}`));
}

/** Puts the old text back and reports whether the file reads as it did. */
async function restored(path: string, previous: string, files: Files): Promise<boolean> {
  // A file that cannot be opened was never emptied, so the read below decides.
  await files.writeFile(path, previous).then(() => undefined, (error: unknown) => error);
  return await readFile(path, "utf8").then((text) => text === previous, (error: unknown) => {
    process.emitWarning(`Cairn could not read ${path} back: ${errorCode(error)}`);
    return false;
  });
}

/** A write in place empties the file first, so a copy is kept until the file holds the new text or the old. */
async function writeInPlace(path: string, previous: string, next: string, files: Files): Promise<CodexDefaultWrite> {
  const copy = `${path}.cairn-copy-${randomUUID()}`;
  try {
    await files.writeFile(copy, previous, { flag: "wx" });
  } catch (error: unknown) {
    return { failed: `it could not be copied first (${errorCode(error)})` };
  }
  try {
    await files.writeFile(path, next);
  } catch (error: unknown) {
    const failed = `it could not be written (${errorCode(error)})`;
    if (!await restored(path, previous, files)) return { failed: `${failed}; a copy is at ${copy}` };
    await discard(copy, files);
    return { failed };
  }
  await discard(copy, files);
  return "written";
}

async function rewrite(path: string, edit: (source: string) => CodexDefaultEdit, platform: NodeJS.Platform, files: Files = { writeFile, rm }): Promise<CodexDefaultWrite> {
  return await serializeByPath(path, async () => {
    const file = await readCodexConfig(path);
    if ("skipped" in file) return file;
    const { source, mode } = file;
    const next = edit(source);
    if ("skipped" in next) return next;
    if (next.text === source) return "unchanged";
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // A rename would drop a Windows file's own access rules, so an existing file is written in place.
    if (platform === "win32" && mode !== undefined) return await writeInPlace(path, source, next.text, files);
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

export async function writeCodexDefault(path: string, value: CodexDefault | undefined, platform = process.platform,
  files?: Files): Promise<CodexDefaultWrite> {
  return await rewrite(path, (source) => editCodexDefault(source, value), platform, files);
}

/** Points an existing block at this port and release; a file without one is left alone. */
export async function repairCodexDefault(path: string, value: CodexDefault): Promise<CodexDefaultWrite> {
  return await rewrite(path, (source) => marked(linesOf(source), BEGIN).length > 0 ? editCodexDefault(source, value) : { text: source }, process.platform);
}
