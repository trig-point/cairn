import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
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

/** `entry` is the installing release's own CLI: it exists during a first install and knows the check command. */
export type CodexDefault = Readonly<{ port: number; node: string; entry: string }>;

/** The block also runs a key-free check, so a down gateway is named. */
function blockLines({ port, node, entry }: CodexDefault): readonly string[] {
  return [...codexProviderSettings(port, BLOCK_PROVIDER),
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

/** Cairn writes above the first table header only, so anything under one is someone else's. */
function keptInside(lines: readonly string[]): string {
  const header = lines.findIndex((line) => /^\s*\[/u.test(line));
  const top = header < 0 ? lines.length : header;
  return [...lines.slice(0, top).filter((line) => !owned(line)), ...lines.slice(top)].join("");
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
  const lines = source.slice(bom.length).split(/(?<=\n)/u);
  const marked = (marker: string) => lines.flatMap((line, index) => line.trimEnd() === marker ? [index] : []);
  const [begins, ends] = [marked(BEGIN), marked(END)];
  const paired = begins.length === 1 && ends.length === 1 && begins[0]! < ends[0]!;
  if (!paired && begins.length + ends.length > 0) return { skipped: "its Cairn markers are unpaired" };
  const before = paired ? lines.slice(0, begins[0]).join("") : "";
  const after = paired ? lines.slice(ends[0]! + 1).join("") : lines.join("");
  const kept = paired ? keptInside(lines.slice(begins[0]! + 1, ends[0])) : "";
  const rest = `${before}${kept}${after}`;
  if (value === undefined) return { text: paired ? `${bom}${rest}` : source };
  const theirs = document(rest);
  if (theirs instanceof Error) return { skipped: "it is not valid TOML" };
  const taken = ["model_provider", "profile", "openai_base_url"].find((key) => theirs[key] !== undefined)
    ?? ((theirs.model_providers as Table | undefined)?.[BLOCK_PROVIDER] === undefined ? undefined : BLOCK_PROVIDER);
  if (taken !== undefined) return { skipped: `it already sets ${taken}` };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const block = [BEGIN, ...blockLines(value)].map((line) => `${line}${eol}`).join("");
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

/** A write in place empties the file first, so a copy is kept until the new text is in. */
async function writeInPlace(path: string, previous: string, next: string): Promise<CodexDefaultWrite> {
  const copy = `${path}.cairn-copy-${randomUUID()}`;
  await writeFile(copy, previous, { flag: "wx" });
  try {
    await writeFile(path, next);
  } catch (error: unknown) {
    return { failed: `it could not be written (${errorCode(error)}); a copy is at ${copy}` };
  }
  await rm(copy, { force: true });
  return "written";
}

async function rewrite(path: string, edit: (source: string) => CodexDefaultEdit, platform: NodeJS.Platform): Promise<CodexDefaultWrite> {
  return await serializeByPath(path, async () => {
    const file = await readCodexConfig(path);
    if ("skipped" in file) return file;
    const { source, mode } = file;
    const next = edit(source);
    if ("skipped" in next) return next;
    if (next.text === source) return "unchanged";
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // A rename would drop a Windows file's own access rules, so an existing file is written in place.
    if (platform === "win32" && mode !== undefined) return await writeInPlace(path, source, next.text);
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

export async function writeCodexDefault(path: string, value: CodexDefault | undefined, platform = process.platform): Promise<CodexDefaultWrite> {
  return await rewrite(path, (source) => editCodexDefault(source, value), platform);
}

/** Points an existing block at this port and release; a file without one is left alone. */
export async function repairCodexDefault(path: string, value: CodexDefault): Promise<CodexDefaultWrite> {
  return await rewrite(path, (source) => source.includes(BEGIN) ? editCodexDefault(source, value) : { text: source }, process.platform);
}
