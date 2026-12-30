import { lstatSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { museEmberReviewSeatId, type ReviewPool, type SeatOutcome, type SeatUsage } from "@cairn/contract/review-panel";
import { seatFailureReason, type CliSeatCapture } from "./seat-cli-process.ts";
import { committedServerName, committedToolPrefix, isAccountGuard, permittedClaudePlugins } from "./seat-cli-profile.ts";
import { readPathKey } from "./seat-snapshot.ts";
import { readRegularFile, within } from "./seat-repo-tools.ts";

type Json = Record<string, unknown>;
type Cli = "codex" | "claude" | "muse";

function record(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : undefined;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function usage(pool: ReviewPool, input?: unknown, output?: unknown, cached?: unknown): SeatUsage {
  return { pool, inputTokens: count(input), outputTokens: count(output), cachedInputTokens: count(cached),
    reasoningTokens: null, apiCalls: null, costUsd: null, rateCardId: null, costUnavailable: "Subscription seat" };
}

export function classifyCompletedReview(text: string, reportedUsage: SeatUsage | null, observedModel?: string): SeatOutcome {
  const trimmed = text.trim();
  const body = trimmed.replace(/^\s*VERDICT:\s*(?:SHIP|HOLD)\s*$/gmu, "").trim();
  const fields = { text: trimmed, usage: reportedUsage, observedModel };
  return Array.from(body).length >= 50 ? { ...fields, status: "reviewed" }
    : { ...fields, status: "under_delivered", reason: "Review body is below the substantive minimum",
      announcedCount: 0, deliveredCount: 0 };
}

const loginRefusal = "CLI subscription login unavailable";

// Claude names its zone; Codex writes the machine's local time and dates it when the reset is not today.
// A time counts only on the same line as the CLI's own limit sentence.
const limitSentence = "you['’]ve hit your .{0,60}?limit.*?";
const month = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const resetForms = [
  new RegExp(`${limitSentence}\\bresets (?<time>(?:${month} \\d{1,2}(?:, \\d{4})?(?:,| at) )?\\d{1,2}(?::\\d{2})?\\s?[ap]m \\((?<zone>[A-Za-z0-9_+\\-/]{1,40})\\))`, "iu"),
  new RegExp(`${limitSentence}\\btry again at (?<time>(?:${month} \\d{1,2}(?:st|nd|rd|th), \\d{4} )?\\d{1,2}:\\d{2} [AP]M)\\.`, "iu"),
];

function knownZone(zone: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; }
  catch (error) { if (error instanceof RangeError) return false; throw error; }
}

// Only the reset time leaves a message: the rest of an error's text can hold request content.
export function limitResetTime(message: string): string | undefined {
  const found = resetForms.map(form => form.exec(message)?.groups).find(Boolean);
  return found && (found.zone === undefined || knownZone(found.zone)) ? found.time : undefined;
}

function limitReason(message: string): string {
  const resets = limitResetTime(message);
  return resets ? `Account limit is used up, resets ${resets}` : "Account limit is used up";
}

interface ClaudeFailure { readonly status: number | null; readonly message: string }

function claudeFailure(event: Json): ClaudeFailure | undefined {
  if (event.is_error === false) return undefined;
  return { status: count(event.api_error_status), message: typeof event.result === "string" ? event.result : "" };
}

// Claude Code also answers 429 when the server throttles, which says nothing about the account.
function typedFailure(status: number, message: string): SeatOutcome {
  if (status === 401) return { status: "unavailable", reason: loginRefusal };
  if (status === 429 && !/not your usage limit/iu.test(message)) return { status: "unavailable", reason: limitReason(message) };
  return { status: "harness_error", reason: seatFailureReason(`API status ${status}`) };
}

function unavailable(diagnostic: string, typedMuse: boolean): SeatOutcome | undefined {
  if (/\b(?:(?:HTTP|API error)\s+429|429 Too Many Requests|quota (?:is )?(?:exhausted|exceeded)|usage limit reached|usage_limit_reached|you['’]ve hit your usage limit|rate_limit_error)\b/iu.test(diagnostic)) {
    return typedMuse ? { status: "quota_exhausted", reason: "CLI subscription quota exhausted" }
      : { status: "unavailable", reason: limitReason(diagnostic) };
  }
  if (/\b(?:not (?:logged in|authenticated)|authentication required|login required|please run \/login|missing meta credentials|HTTP\s+401|401 Unauthorized|TeamClaude.*(?:not running|preflight|unreachable))\b/iu.test(diagnostic)) {
    return { status: typedMuse ? "signed_out" : "unavailable", reason: loginRefusal };
  }
  return undefined;
}

function noReview(reason: string): SeatOutcome {
  return { status: "no_output", reason, usage: null };
}

function wrongModel(): SeatOutcome {
  return { status: "config_error", reason: "CLI did not confirm the requested model", usage: null };
}

const CODEX_CAPTURE_LIMIT = 1024 * 1024;

export function clearEmptyCodexCapture(file: string): boolean {
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return true;
    if (!stat.isFile() || stat.size > CODEX_CAPTURE_LIMIT) return false;
    const { body, size } = readRegularFile(file, CODEX_CAPTURE_LIMIT);
    if (Buffer.byteLength(body) !== size || body.trim()) return false;
    unlinkSync(file);
    return true;
  } catch { return false; }
}

function codexReview(file: string, terminal: Json): SeatOutcome {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return noReview("Codex did not produce a review capture");
  if (!stat.isFile() || stat.size > CODEX_CAPTURE_LIMIT) return { status: "truncated", reason: "Codex review capture exceeded its limit", usage: null };
  const text: unknown = record(JSON.parse(readFileSync(file, "utf8")))?.review;
  const tokens = record(terminal.usage);
  return typeof text === "string" && text.trim()
    ? classifyCompletedReview(text, usage("codex-cap", tokens?.input_tokens, tokens?.output_tokens, tokens?.cached_input_tokens))
    : noReview("Codex review capture was empty");
}

function claudeReview(terminal: Json, model: string): SeatOutcome {
  const tokens = record(record(terminal.modelUsage)?.[model]);
  if (!tokens) return wrongModel();
  if (typeof terminal.result !== "string" || !terminal.result.trim()) return noReview("Claude did not produce a review");
  return classifyCompletedReview(terminal.result, usage("claude-cap", tokens.inputTokens, tokens.outputTokens, tokens.cacheReadInputTokens), model);
}

function permittedClaudeTools(event: Json, tools: readonly string[]): boolean {
  return Array.isArray(event.tools) && event.tools.length === tools.length && tools.every(tool => (event.tools as unknown[]).includes(tool)) &&
    Array.isArray(event.mcp_servers) && (tools.length === 0 ? event.mcp_servers.length === 0 :
      event.mcp_servers.length === 1 && record(event.mcp_servers[0])?.name === committedServerName && record(event.mcp_servers[0])?.status === "connected") &&
    permittedClaudePlugins(event.plugins) && Array.isArray(event.skills) && event.skills.length === 0;
}

// Names come from the CLI's own event and end up in a seat's reason, so they are cleaned and capped.
function surprise(kind: string, name: unknown): string {
  return `${kind} ${Array.from(String(name).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")).slice(0, 64).join("")}`;
}

function listed(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Says why a start event that permittedClaudeTools rejected was rejected. */
function claudeInitSurprises(event: Json, tools: readonly string[]): string[] {
  const offered = listed(event.tools);
  const servers = listed(event.mcp_servers).map(record);
  const plugins = listed(event.plugins);
  // One guard is allowed, so only what came beside it is a surprise.
  const guard = plugins.findIndex(isAccountGuard);
  const found = [
    ...plugins.filter((_, index) => index !== guard).map(item => surprise("plugin", record(item)?.source ?? record(item)?.name ?? item)),
    ...listed(event.skills).map(item => surprise("skill", record(item)?.name ?? item)),
    ...offered.filter(tool => !tools.includes(String(tool))).map(tool => surprise("tool", tool)),
    ...servers.filter(server => tools.length === 0 || server?.name !== committedServerName || server.status !== "connected")
      .map(server => surprise("MCP server", server?.name)),
    ...tools.filter(tool => !offered.includes(tool)).map(tool => surprise("missing tool", tool)),
  ];
  return found.length > 0 ? found : ["start event shape"];
}

function claudeEventSurprises(event: Json, tools: readonly string[]): string[] {
  if (event.type === "system" && typeof event.subtype === "string" && event.subtype.startsWith("hook_")) return [surprise("hook event", event.subtype)];
  const content = record(event.message)?.content;
  if (event.type !== "assistant" || !Array.isArray(content)) return [];
  return content.flatMap((item) => {
    const use = record(item);
    const called = use?.type === "server_tool_use" ||
      (use?.type === "tool_use" || use?.type === "mcp_tool_use") && !tools.includes(String(use.name));
    return called ? [surprise("tool", use.name)] : [];
  });
}

function unqualifiedReason(found: ReadonlySet<string>, startMissing: boolean): string {
  const surprises = startMissing ? new Set([...found, "missing start event"]) : found;
  const base = "CLI tool configuration is unqualified";
  if (surprises.size === 0) return base;
  const more = surprises.size > 5 ? `, and ${surprises.size - 5} more` : "";
  return `${base}: ${[...surprises].slice(0, 5).join(", ")}${more}`;
}

// A todo_list is Codex's own plan: it runs nothing.
const quietCodexItems = ["reasoning", "agent_message", "todo_list"];

// Codex adds these to any seat that has an MCP server, and has no switch for them.
const codexResourceTools = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

function codexToolUse(event: Json, tools: readonly string[]): string | undefined {
  if (event.type !== "item.started" && event.type !== "item.completed") return undefined;
  const item = record(event.item);
  // tools is non-empty only when committed_view is the seat's one server.
  const resourceTool = tools.length > 0 && codexResourceTools.includes(String(item?.tool));
  if (item?.type === "mcp_tool_call") {
    // A list call that names no server is reported under "codex"; a read always names its server.
    const listsAll = item.server === "codex" && item.tool !== "read_mcp_resource";
    if (resourceTool && (item.server === committedServerName || listsAll)) return undefined;
    const name = `mcp__${String(item.server)}__${String(item.tool)}`;
    return tools.includes(name) ? undefined : surprise("tool", name);
  }
  // Codex reports a resource call that failed before dispatch this way, naming no server.
  if (item?.type === "tool_call") return resourceTool ? undefined : surprise("item tool_call", item.tool);
  // Codex reports a switch to another model as an error item, so error items stay refused: this review may not be the model's own.
  if (item?.type === "error" && String(item.message).startsWith("model rerouted: ")) return "item error (another model answered)";
  return quietCodexItems.includes(String(item?.type)) ? undefined : surprise("item", item?.type);
}

const museModelOperation = "model.meta.response";
// Muse's own in-memory checklist runs no side effect, analogous to quietCodexItems todo_list.
const quietMuseTools: readonly string[] = ["write_todos"];

/** Disqualifies any tool outside the seat's allowed list; an empty list refuses every tool except quiet in-memory ones. */
function museToolUse(kind: unknown, payload: Json, allowed: readonly string[]): string | undefined {
  const operation = record(payload.event)?.operation;
  const permitted = (name: unknown) => typeof name === "string" && allowed.includes(name);
  const intent = kind === "task.lifecycle.side_effect_intent" && operation !== museModelOperation;
  if (intent || typeof operation === "string" && operation.startsWith("tool:")) {
    if (typeof operation === "string" && operation.startsWith("tool:") && permitted(operation.slice("tool:".length))) {
      return undefined;
    }
    return typeof operation === "string" && operation ? surprise("operation", operation) : "unreadable operation";
  }
  if (kind !== "tool.result") return undefined;
  const toolName = record(payload.correlation_facts)?.tool_name;
  if (permitted(toolName) || (typeof toolName === "string" && quietMuseTools.includes(toolName))) return undefined;
  return typeof toolName === "string" && toolName ? surprise("tool", toolName) : "tool result";
}

function museProviderFacets(kind: unknown, payload: Json): Json[] {
  if (kind !== "task.lifecycle.status") return [];
  const details = record(record(payload.event)?.details);
  if (details?.phase !== "stream_succeeded" || !Array.isArray(details.facets)) return [];
  return (details.facets as unknown[]).flatMap((facet) => {
    const producer = record(facet);
    const detail = record(producer?.detail);
    return producer?.kind === "producer" && detail?.kind === "provider" ? [detail] : [];
  });
}

/** Counts the committed_view tool calls in a CLI event stream, once per call id. */
function createToolTally() {
  const calls = new Map<string, number>();
  const seen = new Set<string>();
  function count(id: unknown, name: string): void {
    const key = `${String(id)}:${name}`;
    if (typeof id === "string" && seen.has(key)) return;
    seen.add(key);
    calls.set(name, (calls.get(name) ?? 0) + 1);
  }
  return {
    record(event: Json): void {
      const item = event.type === "item.completed" ? record(event.item) : undefined;
      if (item?.type === "mcp_tool_call" && item.server === committedServerName &&
          !codexResourceTools.includes(String(item.tool))) count(item.id, String(item.tool));
      const content = record(event.message)?.content;
      if (event.type === "assistant" && Array.isArray(content)) {
        for (const entry of content) {
          const use = record(entry);
          if ((use?.type === "tool_use" || use?.type === "mcp_tool_use") && String(use.name).startsWith(committedToolPrefix)) {
            count(use.id, String(use.name).slice(committedToolPrefix.length));
          }
        }
      }
      if (event.payload_type === "tool.result") {
        const payload = record(event.payload);
        const toolName = record(payload?.correlation_facts)?.tool_name;
        if (typeof toolName === "string" && !quietMuseTools.includes(toolName)) count(payload?.call_id, toolName);
      }
    },
    /** A seat that was offered tools records its counts, zero calls included. */
    attach(outcome: SeatOutcome, offered: readonly string[]): SeatOutcome {
      const reviewed = outcome.status === "reviewed" || outcome.status === "under_delivered";
      return reviewed && offered.length > 0 ? { ...outcome, toolCalls: Object.fromEntries(calls) } : outcome;
    },
  };
}

function stripExtendedPrefix(path: string): string {
  if (path.startsWith("\\\\?\\UNC\\")) return `\\\\${path.slice(8)}`;
  return path.startsWith("\\\\?\\") ? path.slice(4) : path;
}

const missingPathCodes = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EINVAL", "ENAMETOOLONG"]);

type MuseReadPathResult =
  | Readonly<{ kind: "inside"; path: string }>
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "outside" }>
  | Readonly<{ kind: "unverified"; code: string }>;

function errnoCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? "ERROR";
}

// Both sides are resolved without any Windows \\?\ prefix so symlink aliases match while outside or unreadable reads disqualify the seat.
function resolveMuseReadPath(viewRoot: string, rawFound: string): MuseReadPathResult {
  const base = stripExtendedPrefix(viewRoot);
  const candidate = stripExtendedPrefix(rawFound);
  const target = isAbsolute(candidate) ? candidate : resolve(base, candidate);
  let resolvedRoot: string;
  try {
    resolvedRoot = stripExtendedPrefix(realpathSync.native(base));
  } catch (error) {
    return { kind: "unverified", code: errnoCode(error) };
  }
  try {
    const resolvedTarget = stripExtendedPrefix(realpathSync.native(target));
    if (!within(resolvedRoot, resolvedTarget)) return { kind: "outside" };
    const rel = relative(resolvedRoot, resolvedTarget);
    return rel ? { kind: "inside", path: rel } : { kind: "missing" };
  } catch (error) {
    const code = errnoCode(error);
    if (missingPathCodes.has(code)) {
      return within(resolvedRoot, target) || within(resolve(base), target) ? { kind: "missing" } : { kind: "outside" };
    }
    return { kind: "unverified", code };
  }
}

// Only line 1 is parsed, so file contents printed on later lines cannot match as a read header.
function museReadFileHeader(text: string): string | undefined {
  const firstLine = text.split(/\r?\n/u, 1)[0] ?? "";
  const match = /^Read (?:(?:text )?file|lines? [^\n`]+? of(?: text file| file)?) `([^`]+)`/u.exec(firstLine);
  return match?.[1];
}

function museReadFilePath(text: string, viewRoot?: string): string | undefined {
  const found = museReadFileHeader(text);
  if (found === undefined) return undefined;
  if (viewRoot === undefined) {
    const stripped = stripExtendedPrefix(found);
    return isAbsolute(stripped) ? undefined : stripped;
  }
  const resolved = resolveMuseReadPath(viewRoot, found);
  return resolved.kind === "inside" ? resolved.path : undefined;
}

function museReadBoundarySurprise(kind: unknown, payload: Json, viewRoot: string | undefined): string | undefined {
  if (kind !== "tool.result" || viewRoot === undefined) return undefined;
  const facts = record(payload.correlation_facts);
  if (facts?.tool_name !== "read_file" || typeof payload.text !== "string") return undefined;
  const found = museReadFileHeader(payload.text);
  if (found === undefined) return undefined;
  const resolved = resolveMuseReadPath(viewRoot, found);
  if (resolved.kind === "outside") return "read_file outside committed view";
  return resolved.kind === "unverified" ? `read_file path could not be verified (${resolved.code})` : undefined;
}

// A call counts only when its own result says it succeeded; Claude reports that in a later event.
function createReadTracker(onRead: (path: string) => void, viewRoot?: string) {
  const pending = new Map<unknown, string>();
  const read = (path: unknown) => { if (typeof path === "string") onRead(readPathKey(path)); };
  return (event: Json): void => {
    const item = event.type === "item.completed" ? record(event.item) : undefined;
    if (item?.type === "mcp_tool_call" && item.server === committedServerName && item.tool === "read_file" &&
        item.status === "completed" && item.error == null) read(record(item.arguments)?.path);
    const content = record(event.message)?.content;
    for (const entry of Array.isArray(content) ? content.map(record) : []) {
      if (event.type === "assistant" && entry?.name === `${committedToolPrefix}read_file`) {
        const path = record(entry.input)?.path;
        if (typeof path === "string") pending.set(entry.id, path);
      }
      if (event.type === "user" && entry?.type === "tool_result" && !entry.is_error) read(pending.get(entry.tool_use_id));
    }
    if (event.payload_type === "tool.result") {
      const payload = record(event.payload);
      const facts = record(payload?.correlation_facts);
      if (facts?.outcome === "success" && facts.tool_name === "read_file" && typeof payload?.text === "string") {
        read(museReadFilePath(payload.text, viewRoot));
      }
    }
  };
}

function isCodexStreamReset(message: string): boolean {
  if (/\bcontent_filter\b|\bIncomplete response returned, reason:/iu.test(message)) return false;
  if (/\b403\b/u.test(message)) {
    return /\bstream disconnected before completion\b/iu.test(message) &&
      /\bws:\/\/127\.0\.0\.1:\d+\/backend-api\/codex\/responses\b/u.test(message);
  }
  return /\b(?:connection reset by peer|ECONNRESET|stream disconnected before completion)\b/iu.test(message);
}

function codexErrorMessage(event: Json): string | undefined {
  const message = event.message ?? record(event.error)?.message;
  return typeof message === "string" ? message : undefined;
}

function codexEventFailure(message: string): SeatOutcome {
  if (isCodexStreamReset(message) || /\bconnection refused\b/iu.test(message) || /^Reconnecting\.\.\./iu.test(message)) {
    return { status: "harness_error", reason: "Codex review failed (connection lost)" };
  }
  if (/\b403\b/u.test(message)) {
    return { status: "unavailable", reason: "Codex review failed (refused)" };
  }
  return { status: "harness_error", reason: "Codex review failed (other)" };
}

/** `toolFree` is true for no tools, or the exact tool names the launch offers. */
export function captureSeatOutput(cli: Cli, model: string, outputFile: string,
  toolFree: boolean | readonly string[] = false, contributorMode = false,
  onCodexStreamReset?: (marker: { usage: SeatUsage | null }) => void,
  onFileRead?: (path: string) => void, viewRoot?: string): CliSeatCapture {
  // Muse Ember reports its bare model ID even with contributor mode on; earlier Muse models append -contributor.
  const expectedMuseModel = contributorMode && model !== museEmberReviewSeatId ? `${model}-contributor` : model;
  const tools = Array.isArray(toolFree) ? toolFree : [];
  const tally = createToolTally();
  const trackRead = onFileRead && createReadTracker(onFileRead, viewRoot);
  let terminal: Json | undefined;
  let malformed = false;
  let failed = false;
  let failure = "";
  let codexErrorPending = false;
  let apiFailure: ClaudeFailure | undefined;
  let configured: unknown;
  let observed: unknown;
  let providerComplete = false;
  let museModelMismatch = false;
  let toolFailureCount = 0;
  let unexpectedTools = false;
  let claudeInit = false;
  let museModelRequested = false;
  const surprises = new Set<string>();
  function validateToolSurface(event: Json): void {
    if (cli === "codex") {
      const used = codexToolUse(event, tools);
      if (used) surprises.add(used);
      unexpectedTools ||= used !== undefined;
    }
    if (cli !== "claude") return;
    if (event.type === "system" && event.subtype === "init") {
      if (claudeInit) surprises.add("second start event");
      if (!permittedClaudeTools(event, tools)) for (const found of claudeInitSurprises(event, tools)) surprises.add(found);
      claudeInit = true;
    }
    for (const found of claudeEventSurprises(event, tools)) surprises.add(found);
    unexpectedTools ||= surprises.size > 0;
  }
  function startMissing(code: number | null): boolean {
    return cli === "claude" && !claudeInit && code === 0;
  }
  function toolSurfaceReason(exit: Parameters<CliSeatCapture["finish"]>[0]): string {
    const lost = cli === "codex" && exit.droppedRow ? ["a row was dropped"] : [];
    return unqualifiedReason(new Set([...surprises, ...lost]), startMissing(exit.code));
  }
  function readCodex(event: Json): void {
    switch (event.type) {
      case "turn.completed":
        terminal = event;
        // Codex can emit an error while it retries. Only a later successful turn clears it.
        codexErrorPending = false;
        break;
      case "error":
      case "turn.failed":
        failure = codexErrorMessage(event) ?? failure;
        codexErrorPending = true;
        failed ||= event.type === "turn.failed";
        break;
    }
  }
  function readMuse(event: Json): void {
    const kind = event.payload_type;
    const payload = record(event.payload);
    if (!payload) { malformed = true; return; }
    const toolUse = museToolUse(kind, payload, tools) ?? museReadBoundarySurprise(kind, payload, viewRoot);
    if (toolUse) surprises.add(toolUse);
    unexpectedTools ||= toolUse !== undefined;
    museModelRequested ||= kind === "task.lifecycle.side_effect_intent" && record(payload.event)?.operation === museModelOperation;
    if (kind === "run.model.configured") configured = payload.model_id;
    if (kind === "run.terminal.completed") {
      if (terminal || payload.terminal !== "completed" || payload.reason != null) malformed = true;
      terminal = payload;
    }
    if (typeof kind === "string" && /^run\..*\.(?:failed|error|errored)$/u.test(kind)) {
      failed = true;
      if (typeof payload.reason === "string") failure = payload.reason;
    }
    if (kind === "task.lifecycle.failed") toolFailureCount += 1;
    const phase = record(record(payload.event)?.details)?.phase;
    if (kind === "task.lifecycle.status" && (phase === "stream_failed" || phase === "stream_errored")) providerComplete = false;
    for (const detail of museProviderFacets(kind, payload)) {
      observed = detail.model;
      museModelMismatch ||= observed !== expectedMuseModel;
      providerComplete = record(detail.stream)?.last_wire_event_type === "response.completed";
    }
  }
  function subscriptionFailure(code: number | null, diagnostic: string): SeatOutcome | undefined {
    if (apiFailure && apiFailure.status !== null) return typedFailure(apiFailure.status, apiFailure.message);
    const typedMuse = cli === "muse";
    if (typedMuse && (code === null || code === 0 || terminal || providerComplete)) return undefined;
    return unavailable(failure, typedMuse) ?? unavailable(diagnostic, typedMuse);
  }
  function markCodexStreamReset(exit: Parameters<CliSeatCapture["finish"]>[0]): void {
    if (cli !== "codex" || terminal || malformed || exit.droppedRow) return;
    if (isCodexStreamReset(failure + "\n" + exit.diagnostic)) onCodexStreamReset?.({ usage: null });
  }
  function failedReview(exit: Parameters<CliSeatCapture["finish"]>[0]): SeatOutcome | undefined {
    if (!codexErrorPending && !failed && exit.code === 0) return undefined;
    const blocked = subscriptionFailure(exit.code, exit.diagnostic);
    if (blocked) return blocked;
    if (cli === "codex" && /\bcodex-lb\b/iu.test(`${failure}\n${exit.diagnostic}`)) {
      markCodexStreamReset(exit);
      return { status: "harness_error", reason: "Codex load balancer reported a failure" };
    }
    if (/\b(?:unknown|unsupported|unrecognized|invalid) (?:option|argument|model|schema)\b/iu.test(failure + exit.diagnostic)) {
      return { status: "config_error", reason: "CLI rejected the seat configuration", usage: null };
    }
    markCodexStreamReset(exit);
    if (cli === "codex" && (codexErrorPending || failed)) return codexEventFailure(failure);
    return { status: "harness_error", reason: seatFailureReason(exit.code) };
  }
  return {
    record(line): void {
      if (!line.trim()) return;
      let event: Json | undefined;
      try { event = record(JSON.parse(line)); } catch { malformed = true; return; }
      if (!event) { malformed = true; return; }
      if (toolFree) validateToolSurface(event);
      tally.record(event);
      trackRead?.(event);
      switch (cli) {
        case "codex": readCodex(event); break;
        case "claude":
          if (event.type !== "result") break;
          terminal = event;
          failed = event.is_error !== false;
          if (failed) failure = typeof event.result === "string" && /^Not logged in(?: · Please run \/login)?[.!]?$/iu.test(event.result.trim())
            ? "Not logged in" : JSON.stringify(event.errors ?? []);
          apiFailure = claudeFailure(event);
          break;
        case "muse": readMuse(event); break;
      }
    },
    finish(exit): SeatOutcome {
      if (unexpectedTools || (toolFree && (exit.droppedRow || startMissing(exit.code)))) {
        return { status: "unavailable", reason: toolSurfaceReason(exit) };
      }
      // Without its own model intent, a stream cannot show that intents are reported at all.
      if (cli === "muse" && exit.code === 0 && !museModelRequested) {
        return { status: "unavailable", reason: "Muse stream shows no model request, so tool use cannot be ruled out" };
      }
      const failureOutcome = failedReview(exit);
      if (failureOutcome) return failureOutcome;
      if (malformed) return { status: "harness_error", reason: "CLI emitted malformed JSON events" };
      if (exit.droppedRow && (cli === "muse" || !terminal)) {
        return { status: "truncated", reason: "CLI event limit prevented review verification", usage: null };
      }
      if (!terminal) {
        markCodexStreamReset(exit);
        return noReview("CLI ended without a terminal review");
      }
      if (cli === "codex") return tally.attach(codexReview(outputFile, terminal), tools);
      if (cli === "claude") return tally.attach(claudeReview(terminal, model), tools);
      if (museModelMismatch || configured !== model || observed !== expectedMuseModel) return wrongModel();
      if (!providerComplete || typeof terminal.text !== "string" || !terminal.text.trim()) return noReview("Muse did not complete its review");
      const outcome = tally.attach(classifyCompletedReview(terminal.text, usage("muse-cap"), expectedMuseModel), tools);
      return { ...outcome, contributorMode, toolFailureCount } as SeatOutcome;
    },
  };
}
