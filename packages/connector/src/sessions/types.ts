export const SESSION_LIST_LIMIT = 20;
import type { MuseLaunch } from "../muse-launch-env.ts";
const SESSION_TITLE_MAX_CHARACTERS = 80;

import type { SupportedAgentKind } from "@cairn/contract";
import type { GeminiGatewayLaunchRoute } from "../actions/launch-flags.ts";

type SessionListKind = SupportedAgentKind;

export type SessionListEntry = Readonly<{
  sessionId: string;
  title: string;
  /** ISO 8601 UTC: the file's last write for Claude Code, the thread's updatedAt for Codex. */
  lastActiveAt: string;
}>;

/**
 * Newest first. `olderCount` counts the conversations found beyond `entries`; `complete` is false
 * whenever a bound stopped the scan or the count, so `olderCount` is then a lower bound.
 */
export type SessionListResult = Readonly<{
  entries: readonly SessionListEntry[];
  olderCount: number;
  complete: boolean;
  unreadable: number;
}>;

export type SessionListRequest = Readonly<{
  kind: SessionListKind;
  /** Every spelling of the chosen directory a store may have recorded; see directoryAliases. */
  aliases: readonly string[];
  /** The chosen directory after realpath. */
  resolvedDirectory: string;
  signal: AbortSignal;
  /** Milliseconds left of the action's own deadline. */
  remainingMs: () => number;
}>;

export type SessionFindRequest = SessionListRequest & Readonly<{
  sessionId: string;
  gatewayRoute: GeminiGatewayLaunchRoute | undefined;
  /** A Muse find runs `muse serve` with these; absent, it refuses as unreadable. */
  muse?: MuseLaunch | undefined;
}>;

export type SessionLister = Readonly<{
  list(request: SessionListRequest): Promise<SessionListResult>;
  /**
   * Whether that conversation can be resumed (Claude: from any folder; the others: in that one); throws SessionListRefusal when the store cannot be read.
   * A Codex thread recorded in another folder throws CodexSessionElsewhere: callers start on any truthy answer.
   */
  find(request: SessionFindRequest): Promise<boolean>;
}>;

/** The store itself could not be read; names the vendor, never a path. */
export class SessionListRefusal extends Error {
  public readonly code = "reader-unavailable";

  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SessionListRefusal";
  }
}

export class SessionSavedTwice extends SessionListRefusal {
  public constructor() {
    super("Claude conversation is saved more than once");
  }
}

/** Not a SessionListRefusal: the store was read, and the caller needs to know which folder holds the thread. */
export class CodexSessionElsewhere extends Error {
  public readonly recordedFolder: string;

  public constructor(recordedFolder: string) {
    super("The Codex conversation is recorded in another folder");
    this.name = "CodexSessionElsewhere";
    this.recordedFolder = recordedFolder;
  }
}

/** Collapses whitespace and cuts to the title bound, so a long first prompt never leaves whole. */
export function sessionTitle(text: string): string | undefined {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length === 0) {
    return undefined;
  }
  const characters = [...collapsed];
  return characters.length <= SESSION_TITLE_MAX_CHARACTERS
    ? collapsed
    : `${characters.slice(0, SESSION_TITLE_MAX_CHARACTERS - 1).join("").trimEnd()}…`;
}
