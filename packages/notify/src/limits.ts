export const NOTIFICATION_LIMITS = Object.freeze({
  bodyBytes: 64 * 1024,
  queueBytes: 1024 * 1024,
  queueEntries: 256,
  concurrency: 2,
  attempts: 4,
  deliveryMilliseconds: 5_000,
  retryBaseMilliseconds: 1_000,
  retryCapMilliseconds: 30_000,
  duplicateEntries: 10_000,
  duplicateMilliseconds: 24 * 60 * 60 * 1_000,
  threadMilliseconds: 10 * 60 * 1_000,
  logBytes: 1024 * 1024,
});
