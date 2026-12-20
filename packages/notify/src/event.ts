import type { NotificationEvent } from "@cairn/contract/notification-event";
export { notificationEventSchema } from "@cairn/contract/notification-event";
export type { NotificationEvent, NotificationSource } from "@cairn/contract/notification-event";

export type RuleDecision =
  | Readonly<{ pass: true; rule: "dm" | "mention" | "vip" | "keyword" }>
  | Readonly<{ pass: false; reason: "newsletter" | "channel-message" | "not-priority" }>;

export function applyRules(event: NotificationEvent, keywords: readonly string[] = []): RuleDecision {
  if (event.kind === "dm") return { pass: true, rule: "dm" };
  if (event.kind === "mention") return { pass: true, rule: "mention" };
  if (event.senderIsVip) return { pass: true, rule: "vip" };
  const text = `${event.title}\n${event.body}`.toLocaleLowerCase("en-US");
  if (event.kind === "keyword" || keywords.some((keyword) => text.includes(keyword.toLocaleLowerCase("en-US")))) {
    return { pass: true, rule: "keyword" };
  }
  if (event.newsletter === true) return { pass: false, reason: "newsletter" };
  return { pass: false, reason: event.channel.length > 0 ? "channel-message" : "not-priority" };
}

export type NotificationPublish = Readonly<{ title: string; message: string; click?: string }>;

export function renderNotification(event: NotificationEvent): NotificationPublish {
  const clean = (text: string): string => Array.from(text, (character) => {
    const code = character.codePointAt(0)!;
    return code < 32 || code === 127 ? " " : character;
  }).join("");
  const title = [clean(event.sender), clean(event.channel)].filter((part) => part.length > 0).join(" · ");
  return {
    title: Array.from(title).slice(0, 200).join(""),
    message: Array.from(clean(event.body)).slice(0, 300).join(""),
    ...(event.link === undefined ? {} : { click: event.link }),
  };
}
