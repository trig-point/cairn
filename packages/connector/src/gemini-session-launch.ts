import { open, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { agentKindAcceptsEffort, type AgentEffortLevel } from "@cairn/contract";
import { GEMINI_GATEWAY_MODELS, type ModelPair } from "@cairn/contract/fleet";

import {
  plausibleModel,
  readSettingsSource,
  type SettingsLaunch,
  type SettingsSourceRead,
} from "./claude-settings-launch.ts";

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DEFAULT_TAIL_BYTES = 256 * 1024;
const SOURCE_DEADLINE_MILLISECONDS = 2_000;
const LABEL_EFFORT_PATTERN = /^(.+?)\s*\((none|minimal|low|medium|high|xhigh|max)\)\s*$/iu;
const SLUG_EFFORT_PATTERN = /^(.+)-(none|minimal|low|medium|high|xhigh|max)$/iu;
const HORIZONTAL_RULE_PATTERN = /^[─━═]{8,}$/u;
const SUBSTITUTED_MODEL_PATTERN = /\busing\s+["']([^"']+)["']\s+instead\b/iu;
const GEMINI_FOOTER_PATTERN = /^\? for shortcuts\s{2,}(.+)$/u;
const FOOTER_DOT_EFFORT_PATTERN = /^(.+?)\s*·\s*(none|minimal|low|medium|high|xhigh|max)$/iu;
const LAUNCH_BANNER_PATTERN = /\bAntigravity CLI\b/u;
const GEMINI_GATEWAY_BASE_MODELS: ReadonlySet<string> = new Set(
  GEMINI_GATEWAY_MODELS.map((model) => parseGeminiModelAndEffort(model).model ?? model),
);

/** With `sinceMs`, an answer read as older than that names nothing: an earlier process gave it. */
export type GeminiSessionLaunchTarget = Readonly<{ sessionId: string; sinceMs?: number }>;

export type GeminiSettingsTarget = Readonly<{
  cwd: string | undefined;
  settingsFile: string | undefined;
}>;

export type GeminiSettingsReadOptions = Readonly<{
  geminiHome: string;
  onDiagnostic?: (message: string, error?: unknown) => void;
  readSource?: (path: string) => Promise<SettingsSourceRead>;
}>;

function acceptedGeminiEffort(value: unknown): AgentEffortLevel | undefined {
  if (typeof value !== "string") return undefined;
  const lowered = value.trim().toLowerCase();
  return agentKindAcceptsEffort("gemini", lowered) ? lowered as AgentEffortLevel : undefined;
}

/** Splits `Gemini 4 Neon (XHigh)` or `gemini-4-neon-xhigh` into model slug and effort. */
export function parseGeminiModelAndEffort(value: unknown): SettingsLaunch {
  if (typeof value !== "string") return {};
  const trimmed = value.trim();
  if (trimmed.length === 0) return {};
  const labelMatch = LABEL_EFFORT_PATTERN.exec(trimmed);
  if (labelMatch !== null) {
    const slug = (labelMatch[1] ?? "").trim().toLowerCase().replace(/\s+/gu, "-");
    const model = plausibleModel(slug);
    if (model === undefined) return {};
    const effort = acceptedGeminiEffort(labelMatch[2]);
    return effort === undefined ? { model } : { model, effort };
  }
  const direct = plausibleModel(trimmed);
  if (direct === undefined) return {};
  const slugMatch = SLUG_EFFORT_PATTERN.exec(direct);
  if (slugMatch !== null) {
    const base = plausibleModel(slugMatch[1]);
    if (base !== undefined) {
      const effort = acceptedGeminiEffort(slugMatch[2]);
      return effort === undefined ? { model: base } : { model: base, effort };
    }
  }
  return { model: direct };
}

/** A launch's or an answer's values as a pair; undefined where no model was read. */
export function geminiPair({ model, effort }: Readonly<{ model?: string | undefined; effort?: AgentEffortLevel | undefined }>): ModelPair | undefined {
  return model === undefined ? undefined : { model, effort: effort ?? null };
}

/** agy writes some efforts into the model's name, so `gemini-4-neon-high` is `gemini-4-neon` at high. */
export function sameGeminiPair(one: ModelPair, other: ModelPair): boolean {
  const spelled = ({ model, effort }: ModelPair) => {
    const named = parseGeminiModelAndEffort(model);
    return `${named.model ?? model} ${effort ?? named.effort ?? ""}`;
  };
  return spelled(one) === spelled(other);
}

function parseWarningModel(label: string): ModelPair | undefined {
  const direct = geminiPair(parseGeminiModelAndEffort(label));
  if (direct !== undefined) return direct;
  if (!/^[A-Za-z0-9][A-Za-z0-9 .-]*$/u.test(label)) return undefined;
  return geminiPair(parseGeminiModelAndEffort(label.trim().toLowerCase().replace(/\s+/gu, "-")));
}

function parseFooterModelLabel(label: string): ModelPair | undefined {
  const dotted = FOOTER_DOT_EFFORT_PATTERN.exec(label);
  if (dotted !== null) {
    const slug = (dotted[1] ?? "").trim().toLowerCase().replace(/\s+/gu, "-");
    const model = plausibleModel(slug);
    if (model === undefined) return undefined;
    return geminiPair({ model, effort: acceptedGeminiEffort(dotted[2]) });
  }
  return geminiPair(parseGeminiModelAndEffort(label));
}

function formatRequestedGeminiModel(requested: Readonly<{ model: string; effort?: AgentEffortLevel | undefined }>): string {
  const parsed = parseGeminiModelAndEffort(requested.model);
  if (requested.effort !== undefined && parsed.effort === undefined) return `${requested.model} (${requested.effort})`;
  return requested.model;
}

function matchesRequestedPair(requested: ModelPair, actual: ModelPair): boolean {
  const requestedBase = parseGeminiModelAndEffort(requested.model).model ?? requested.model;
  const actualBase = parseGeminiModelAndEffort(actual.model).model ?? actual.model;
  if (requestedBase !== actualBase) return false;
  if (requested.effort === null || actual.effort === null) return true;
  return requested.effort === actual.effort;
}

/** Finds the lowest composer's upper rule index, or the end of rows when none is drawn. */
function lowestComposerTopRule(rows: readonly string[]): number {
  let bottomRule = -1;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (HORIZONTAL_RULE_PATTERN.test((rows[index] ?? "").trim())) {
      bottomRule = index;
      break;
    }
  }
  if (bottomRule < 0) return rows.length;
  for (let index = bottomRule - 1; index >= 0; index -= 1) {
    if (HORIZONTAL_RULE_PATTERN.test((rows[index] ?? "").trim())) return index;
  }
  return bottomRule;
}

/** Slices only the rows belonging to this launch above the lowest composer, excluding earlier launches. */
function currentLaunchRows(rows: readonly string[]): readonly string[] {
  const upperRule = lowestComposerTopRule(rows);
  let start = 0;
  for (let index = upperRule - 1; index >= 0; index -= 1) {
    const trimmed = (rows[index] ?? "").trim();
    if (LAUNCH_BANNER_PATTERN.test(trimmed)) {
      start = index;
      break;
    }
    if (HORIZONTAL_RULE_PATTERN.test(trimmed) || GEMINI_FOOTER_PATTERN.test(trimmed)) {
      start = index + 1;
      break;
    }
  }
  return rows.slice(start, upperRule);
}

/** Reads the model label and parsed pair from agy's idle footer; unparseable footers return undefined. */
export function readGeminiFooterModel(screen: string): Readonly<{ label: string; pair: ModelPair }> | undefined {
  const rows = stripVTControlCharacters(screen).replace(/\r\n?/gu, "\n").split("\n");
  const footer = rows.findLast((row) => row.trim().length > 0)?.trim();
  if (footer === undefined) return undefined;
  const matched = GEMINI_FOOTER_PATTERN.exec(footer);
  const label = matched?.[1]?.trim();
  if (label === undefined || label.length === 0) return undefined;
  const pair = parseFooterModelLabel(label);
  return pair === undefined ? undefined : { label, pair };
}

function collectWarningBlock(rows: readonly string[], startIndex: number, fromBranch: boolean): Readonly<{ text: string; nextIndex: number }> {
  const parts: string[] = [];
  const firstBranch = /^\s*⎿\s+(.+)$/u.exec(rows[startIndex] ?? "");
  if (firstBranch !== null) parts.push((firstBranch[1] ?? "").trim());
  let cursor = startIndex + 1;
  while (cursor < rows.length) {
    const next = rows[cursor] ?? "";
    const trimmed = next.trim();
    if (trimmed.length === 0 || HORIZONTAL_RULE_PATTERN.test(trimmed) || /^⚠\s*Warning\b/iu.test(trimmed) || trimmed.startsWith(">")) break;
    const branch = /^\s*⎿\s+(.+)$/u.exec(next);
    if (branch !== null) {
      if (fromBranch) break;
      parts.push((branch[1] ?? "").trim());
    } else if (/^\s+\S/u.test(next)) {
      parts.push(trimmed);
    } else {
      break;
    }
    cursor += 1;
  }
  return { text: parts.join(" ").replace(/\s+/gu, " ").trim(), nextIndex: cursor - 1 };
}

/** The model agy's startup warning states it used instead, or undefined when none was stated. */
export function readGeminiSubstitutedModel(screen: string): string | undefined {
  const rows = currentLaunchRows(stripVTControlCharacters(screen).replace(/\r\n?/gu, "\n").split("\n"));
  let substituted: string | undefined;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index] ?? "";
    const trimmed = row.trim();
    const fromBranch = /^\s*⎿\s+(.+)$/u.test(row);
    if (!/^⚠\s*Warning\b/iu.test(trimmed) && !fromBranch) continue;
    const block = collectWarningBlock(rows, index, fromBranch);
    index = block.nextIndex;
    const actual = SUBSTITUTED_MODEL_PATTERN.exec(block.text)?.[1]?.trim();
    if (actual !== undefined && actual.length > 0) substituted = actual;
  }
  return substituted;
}

/** Whether agy's current-launch warning or footer states it ran another model than the one asked for. */
export function geminiModelMismatch(
  screen: string,
  requested: Readonly<{ model?: string | undefined; effort?: AgentEffortLevel | undefined }>,
): Readonly<{ requestedModel: string; actualModel: string }> | undefined {
  if (requested.model === undefined || requested.model.trim().length === 0) return undefined;
  const requestedParsed = parseGeminiModelAndEffort(requested.model);
  const requestedPair = geminiPair({
    model: requestedParsed.model ?? requested.model.trim(),
    effort: requested.effort ?? requestedParsed.effort,
  });
  const formattedRequested = formatRequestedGeminiModel({ model: requested.model.trim(), effort: requested.effort });
  const actualModel = readGeminiSubstitutedModel(screen);
  if (actualModel !== undefined) {
    const actualPair = parseWarningModel(actualModel);
    if (requestedPair !== undefined && actualPair !== undefined && matchesRequestedPair(requestedPair, actualPair)) return undefined;
    return { requestedModel: formattedRequested, actualModel };
  }
  const footer = readGeminiFooterModel(screen);
  if (footer === undefined || requestedPair === undefined) return undefined;
  const requestedBase = parseGeminiModelAndEffort(requestedPair.model).model ?? requestedPair.model;
  const footerBase = parseGeminiModelAndEffort(footer.pair.model).model ?? footer.pair.model;
  if (!GEMINI_GATEWAY_BASE_MODELS.has(requestedBase) || !GEMINI_GATEWAY_BASE_MODELS.has(footerBase)) return undefined;
  return matchesRequestedPair(requestedPair, footer.pair) ? undefined : { requestedModel: formattedRequested, actualModel: footer.label };
}

export function geminiSettingsLaunch(settings: unknown): SettingsLaunch {
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return {};
  const record = settings as Record<string, unknown>;
  const fromModel = parseGeminiModelAndEffort(record.model);
  const effort = acceptedGeminiEffort(record.effort) ?? fromModel.effort;
  return {
    ...(fromModel.model === undefined ? {} : { model: fromModel.model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

function sessionFilePath(target: GeminiSessionLaunchTarget, geminiHome: string): string | undefined {
  if (!SESSION_ID_PATTERN.test(target.sessionId)) return undefined;
  return join(geminiHome, "brain", target.sessionId, ".system_generated", "logs", "transcript.jsonl");
}

export async function readGeminiSessionVersion(
  target: GeminiSessionLaunchTarget,
  options: Readonly<{ geminiHome: string }>,
): Promise<string | undefined> {
  const filePath = sessionFilePath(target, options.geminiHome);
  if (filePath === undefined) return "no-session-file";
  try {
    const fileStats = await stat(filePath);
    return `${fileStats.size}:${fileStats.mtimeMs}`;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : undefined;
  }
}

export async function readGeminiSessionLaunch(
  target: GeminiSessionLaunchTarget,
  options: Readonly<{ geminiHome: string; tailBytes?: number }>,
): Promise<SettingsLaunch> {
  const lines = await sessionTail(target, options);
  const created = newestGeminiPlannerRecord(lines)?.created_at;
  const older = target.sinceMs !== undefined && typeof created === "string" && Date.parse(created) < target.sinceMs;
  return older ? {} : newestGeminiPlannerLaunch(lines);
}

/** The newest answer's model and when it was given; undefined where either is unread. */
export async function readGeminiNewestAnswer(
  target: GeminiSessionLaunchTarget,
  options: Readonly<{ geminiHome: string; tailBytes?: number }>,
): Promise<Readonly<{ pair: ModelPair; atMs: number }> | undefined> {
  const lines = await sessionTail(target, options);
  const record = newestGeminiPlannerRecord(lines);
  const pair = record === undefined ? undefined : geminiPair(parseGeminiModelAndEffort(record.model));
  const atMs = typeof record?.created_at === "string" ? Date.parse(record.created_at) : Number.NaN;
  return pair === undefined || Number.isNaN(atMs) ? undefined : { pair, atMs };
}

async function sessionTail(
  target: GeminiSessionLaunchTarget,
  options: Readonly<{ geminiHome: string; tailBytes?: number }>,
): Promise<readonly string[]> {
  const filePath = sessionFilePath(target, options.geminiHome);
  if (filePath === undefined) return [];
  let fileHandle: Awaited<ReturnType<typeof open>>;
  try {
    fileHandle = await open(filePath, "r");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const { size } = await fileHandle.stat();
    const length = Math.min(size, options.tailBytes ?? DEFAULT_TAIL_BYTES);
    const tail = Buffer.alloc(length);
    await fileHandle.read(tail, 0, length, size - length);
    return tail.toString("utf8").split("\n");
  } finally {
    await fileHandle.close();
  }
}

function newestGeminiPlannerLaunch(lines: readonly string[]): SettingsLaunch {
  return parseGeminiModelAndEffort(newestGeminiPlannerRecord(lines)?.model);
}

/** Walks back from the last line for the newest PLANNER_RESPONSE model record. */
function newestGeminiPlannerRecord(lines: readonly string[]): Record<string, unknown> | undefined {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (!line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    if (record.type !== "PLANNER_RESPONSE") continue;
    if (parseGeminiModelAndEffort(record.model).model !== undefined) return record;
  }
  return undefined;
}

async function readBoundedJson(path: string, required: boolean, options: GeminiSettingsReadOptions): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<SettingsSourceRead>((resolveExpiry) => {
    timer = setTimeout(() => resolveExpiry({ kind: "refused", reason: "timed out" }), SOURCE_DEADLINE_MILLISECONDS);
    timer.unref();
  });
  let read: SettingsSourceRead;
  try {
    read = await Promise.race([(options.readSource ?? readSettingsSource)(path), expired]);
  } finally {
    clearTimeout(timer);
  }
  if (read.kind === "absent") {
    if (required) options.onDiagnostic?.(`settings ${path} unreadable; skipped`);
    return undefined;
  }
  if (read.kind === "refused") {
    options.onDiagnostic?.(`settings ${path} ${read.reason}; skipped`, read.error);
    return undefined;
  }
  try {
    return JSON.parse(read.text) as unknown;
  } catch {
    options.onDiagnostic?.(`settings ${path} is not JSON; skipped`);
    return undefined;
  }
}

export async function readGeminiSettingsLaunch(
  target: GeminiSettingsTarget,
  options: GeminiSettingsReadOptions,
): Promise<SettingsLaunch> {
  const sources: Array<Readonly<{ path: string; required: boolean }>> = [];
  if (target.settingsFile !== undefined) {
    if (isAbsolute(target.settingsFile)) sources.push({ path: target.settingsFile, required: true });
    else if (target.cwd !== undefined) sources.push({ path: resolve(target.cwd, target.settingsFile), required: true });
  }
  sources.push({ path: join(options.geminiHome, "settings.json"), required: false });
  let model: string | undefined;
  let effort: AgentEffortLevel | undefined;
  for (const source of sources) {
    const parsed = geminiSettingsLaunch(await readBoundedJson(source.path, source.required, options));
    model ??= parsed.model;
    effort ??= parsed.effort;
    if (model !== undefined && effort !== undefined) break;
  }
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}
