export const capturedInboxZeroWebhookPayload = {
  email: {
    threadId: "thread-scrubbed-001",
    messageId: "message-scrubbed-001",
    subject: "[cairn test] Can you confirm this sample alert?",
    from: "Alex Example <alex@invalid>",
    headerMessageId: "<message-scrubbed-001@invalid>",
  },
  executedRule: {
    id: "executed-rule-scrubbed-001",
    ruleId: "glasses-rule-scrubbed-001",
    reason: "Matched the sample Glasses rule",
    automated: true,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
} as const;
