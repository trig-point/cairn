import type { OperatorAskRequestMessage, OperatorAskResultMessage } from "./generated/types.ts";

export type AskOperation = OperatorAskRequestMessage["operation"];
export type AskResult = OperatorAskResultMessage["result"];
export type OperatorAsk = Extract<AskResult, { kind: "detail" }>["ask"];
export type OperatorAnswer = Extract<AskResult, { kind: "answer" }>["answer"];
export type DirectorSnapshot = Extract<AskResult, { kind: "director" }>;

export const APPROVE_REVIEW_ROUND = "Approve round";
export const DECLINE_REVIEW_ROUND = "Decline";
export const REVIEW_ROUND_QUESTIONS = [
  "Did the implementation invent a contract nobody asked for that should be removed instead of repaired?",
  "Are successive findings different failures at the same seam, with one shared root cause?",
  "When was the current head last exercised through the real path, and what changed afterward?",
] as const;
