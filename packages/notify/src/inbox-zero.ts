import {
  notificationEventSchema,
  type NotificationEvent,
  type NotificationSource,
} from "./event.ts";

type InboxZeroRefusalReason = "invalid-payload" | "missing-message-id";

export type InboxZeroAdapterResult =
  | Readonly<{ ok: true; event: NotificationEvent }>
  | Readonly<{ ok: false; reason: InboxZeroRefusalReason }>;

export type InboxZeroRefusal = Readonly<{
  type: "inbox-zero-refusal";
  reason: InboxZeroRefusalReason;
}>;

export function sourceInput(source: NotificationSource, parsed: unknown): unknown {
  if (source !== "email") return parsed;
  const result = adaptInboxZeroWebhook(parsed);
  return result.ok ? result.event : { type: "inbox-zero-refusal", reason: result.reason };
}

export function isInboxZeroRefusal(value: unknown): value is InboxZeroRefusal {
  return isRecord(value)
    && value.type === "inbox-zero-refusal"
    && (value.reason === "invalid-payload" || value.reason === "missing-message-id");
}

export function adaptInboxZeroWebhook(input: unknown): InboxZeroAdapterResult {
  if (!isRecord(input) || !isRecord(input.email) || !isRecord(input.executedRule)) {
    return { ok: false, reason: "invalid-payload" };
  }

  const email = input.email;
  const executedRule = input.executedRule;
  const messageId = email.messageId;
  if (typeof messageId !== "string" || messageId.trim().length === 0) {
    return { ok: false, reason: "missing-message-id" };
  }
  if (
    typeof email.threadId !== "string" ||
    typeof email.subject !== "string" ||
    typeof email.from !== "string" ||
    typeof executedRule.ruleId !== "string" ||
    executedRule.ruleId.trim().length === 0 ||
    typeof executedRule.createdAt !== "string"
  ) {
    return { ok: false, reason: "invalid-payload" };
  }

  const parsed = notificationEventSchema.safeParse({
    source: "email",
    account: `inbox-zero:${executedRule.ruleId}`,
    sender: senderFromHeader(email.from),
    senderIsVip: false,
    kind: "dm",
    channel: "",
    title: email.subject,
    body: email.subject,
    receivedAt: executedRule.createdAt,
    sourceId: messageId,
    threadId: email.threadId,
  });
  return parsed.success
    ? { ok: true, event: parsed.data }
    : { ok: false, reason: "invalid-payload" };
}

function senderFromHeader(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.endsWith(">")) return trimmed;
  const openingBracket = trimmed.lastIndexOf("<");
  if (openingBracket < 0) return trimmed;
  const displayName = trimmed.slice(0, openingBracket).trim();
  const address = trimmed.slice(openingBracket + 1, -1).trim();
  if (address.length === 0 || displayName.includes("<") || displayName.includes(">")
    || address.includes("<") || address.includes(">")) return trimmed;
  const unquotedDisplayName = displayName.length >= 2 && displayName.startsWith("\"") && displayName.endsWith("\"")
    ? displayName.slice(1, -1).trim() : displayName;
  return unquotedDisplayName.length > 0 ? unquotedDisplayName : address;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
