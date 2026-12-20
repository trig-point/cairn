import { z as zod } from "zod";

export const notificationEventSchema = zod.object({
  source: zod.enum(["email", "slack", "discord"]),
  account: zod.string().min(1).max(200),
  sender: zod.string().min(1).max(200),
  senderIsVip: zod.boolean(),
  kind: zod.enum(["dm", "mention", "keyword", "direct"]),
  channel: zod.string().max(200),
  title: zod.string().max(1000),
  body: zod.string().max(16_000),
  link: zod.url().max(2048).refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && url.username === "" && url.password === "";
  }).optional(),
  receivedAt: zod.iso.datetime({ offset: true }),
  sourceId: zod.string().min(1).max(500),
  threadId: zod.string().min(1).max(500).optional(),
  newsletter: zod.boolean().optional(),
}).strict();

export type NotificationEvent = zod.output<typeof notificationEventSchema>;
export type NotificationSource = NotificationEvent["source"];
export const pendingNotificationSchema = zod.object({
  key: zod.string(), source: zod.enum(["email", "slack", "discord"]),
  payload: zod.string().max(16_384), attempts: zod.number().int().nonnegative(), nextAt: zod.number(),
});
