import type { ChatSessionState } from "./controller.ts";
import type { TranscriptItem } from "./merge.ts";

/** A fixed "now" so every story shows the same record age. */
export const storyNowMs = Date.parse("2026-09-29T16:47:09.000Z");

const seqOutput = Array.from({ length: 1_000 }, (_, rowIndex) => String(rowIndex + 1)).join("\n");
const buildLogOutput = Array.from(
  { length: 120 },
  (_, rowIndex) => `[build] step ${String(rowIndex + 1).padStart(3, "0")} compiled packages/billing/src/retry-${String(rowIndex % 7)}.ts`,
).join("\n");

function unclipped(): { clipped: false } {
  return { clipped: false };
}

export const storyConversation: readonly TranscriptItem[] = [
  {
    kind: "you",
    itemId: "item-001",
    revision: 1,
    recordedAt: "2026-09-29T16:12:00.000Z",
    text: "Add invoice retries. Start with live Stripe keys.",
    clip: unclipped(),
    abandoned: false,
    sender: { kind: "operator", via: "web" },
  },
  {
    kind: "agent",
    itemId: "item-002",
    revision: 2,
    recordedAt: "2026-09-29T16:29:00.000Z",
    text: "The handler is ready. Live keys are not available in this environment.",
    clip: unclipped(),
    abandoned: false,
  },
  { kind: "divider", itemId: "item-003", revision: 0, recordedAt: "2026-09-29T16:31:00.000Z", reason: "compaction" },
  {
    kind: "you",
    itemId: "item-004",
    revision: 1,
    recordedAt: "2026-09-29T16:32:00.000Z",
    text: "Try the live keys from the vault anyway.",
    clip: unclipped(),
    abandoned: true,
    sender: { kind: "operator", via: "web" },
  },
  {
    kind: "agent",
    itemId: "item-005",
    revision: 1,
    recordedAt: "2026-09-29T16:33:00.000Z",
    text: "Reading the vault path from the release notes.",
    clip: unclipped(),
    abandoned: true,
  },
  { kind: "divider", itemId: "item-006", revision: 0, recordedAt: "2026-09-29T16:34:00.000Z", reason: "rewind" },
  {
    kind: "you",
    itemId: "item-007",
    revision: 1,
    recordedAt: "2026-09-29T16:34:30.000Z",
    text: "Ship it behind the test-mode flag. Live keys go through the release checklist, not this PR.",
    clip: unclipped(),
    abandoned: false,
    sender: { kind: "operator", via: "web" },
  },
  {
    kind: "agent",
    itemId: "item-008",
    revision: 3,
    recordedAt: "2026-09-29T16:45:00.000Z",
    text: "I'll keep the handler behind the flag and verify the retry tests. First, checking that long command output reaches this session intact.",
    clip: unclipped(),
    abandoned: false,
  },
  {
    kind: "tool",
    itemId: "item-009",
    revision: 2,
    recordedAt: "2026-09-29T16:46:00.000Z",
    toolName: "exec_command",
    inputSummary: "seq 1 1000",
    text: seqOutput,
    clip: unclipped(),
    abandoned: false,
  },
  {
    kind: "tool",
    itemId: "item-010",
    revision: 2,
    recordedAt: "2026-09-29T16:46:30.000Z",
    toolName: "exec_command",
    inputSummary: "cat build.log",
    text: buildLogOutput,
    clip: { clipped: true, shownBytes: 16_384, totalBytes: 1_033_893 },
    abandoned: false,
  },
  {
    kind: "tool",
    itemId: "item-011",
    revision: 1,
    recordedAt: "2026-09-29T16:47:00.000Z",
    toolName: "exec_command",
    inputSummary: "pnpm test --filter billing",
    text: null,
    clip: unclipped(),
    abandoned: false,
  },
  {
    kind: "agent",
    itemId: "item-012",
    revision: 1,
    recordedAt: "2026-09-29T16:47:08.000Z",
    text: "All 1,000 rows arrived. Running the retry tests now.",
    clip: unclipped(),
    abandoned: false,
  },
];

/** An abandoned branch, tool call included, above the rewind that replaced it. */
export const storyAbandonedBranch: readonly TranscriptItem[] = [
  storyConversation[0],
  storyConversation[1],
  storyConversation[3],
  {
    kind: "tool",
    itemId: "item-005a",
    revision: 2,
    recordedAt: "2026-09-29T16:33:30.000Z",
    toolName: "exec_command",
    inputSummary: "grep -n vault docs/release-notes.md",
    text: "42: vault path moved to the release checklist",
    clip: unclipped(),
    abandoned: true,
  },
  storyConversation[4],
  storyConversation[5],
  storyConversation[6],
].filter((item): item is TranscriptItem => item !== undefined);

/** Tool calls on both sides of a compaction and a rewind, so both toggle positions show each divider. */
export const storyDividerThread: readonly TranscriptItem[] = [
  storyConversation[0],
  {
    kind: "tool",
    itemId: "item-001a",
    revision: 2,
    recordedAt: "2026-09-29T16:20:00.000Z",
    toolName: "exec_command",
    inputSummary: "ls packages/billing/src",
    text: "retry.ts\nwebhook.ts",
    clip: unclipped(),
    abandoned: false,
  },
  {
    kind: "tool",
    itemId: "item-001b",
    revision: 2,
    recordedAt: "2026-09-29T16:21:00.000Z",
    toolName: "exec_command",
    inputSummary: "cat packages/billing/src/retry.ts",
    text: "export const maxAttempts = 3;",
    clip: unclipped(),
    abandoned: false,
  },
  storyConversation[1],
  storyConversation[2],
  {
    kind: "tool",
    itemId: "item-003a",
    revision: 2,
    recordedAt: "2026-09-29T16:31:30.000Z",
    toolName: "exec_command",
    inputSummary: "git status --short",
    text: " M packages/billing/src/retry.ts",
    clip: unclipped(),
    abandoned: true,
  },
  storyConversation[5],
  storyConversation[6],
].filter((item): item is TranscriptItem => item !== undefined);

export function storySessionState(
  sessionId: string,
  overrides: Partial<ChatSessionState> = {},
): ChatSessionState {
  const items = overrides.items ?? storyConversation;
  return {
    sessionId,
    status: "ready",
    items,
    gapsAfter: [],
    unlinkedAfter: [],
    fillingGaps: false,
    reachedStart: true,
    loadingOlder: false,
    failure: null,
    connectionNote: null,
    newestRecordedAt: items.at(-1)?.recordedAt ?? null,
    ...overrides,
  };
}
