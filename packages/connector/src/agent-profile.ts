import { createHash, randomUUID } from "node:crypto";
import {
  sameAgentProfileIdentity, serializeFrame, type AgentProfileIdentity, type AgentProfileReplyFrame, type AgentProfileRequest, type AgentProfileResult,
} from "@cairn/contract/fleet";
import type { UplinkTimer } from "./uplink/socket.ts";

type Link = Readonly<{ sendChecked(text: string): boolean }>;
export type AgentProfileExchange = AgentProfileResult | {
  outcome: "disconnected" | "timed-out" | "invalid-reply" | "digest-mismatch";
};

type PendingRequest = Readonly<{
  link: Link;
  requestId: string;
  request: AgentProfileRequest;
  settle(result: AgentProfileExchange): void;
}>;

const REPLY_TIMEOUT_MS = 10_000;

export class AgentProfileRequester {
  #pending: PendingRequest | undefined;
  #observed: Readonly<{ link: Link; identity: AgentProfileIdentity | null }> | undefined;

  readonly #timer: UplinkTimer;

  constructor(timer: UplinkTimer) {
    this.#timer = timer;
  }

  observesEpoch(link: Link, identity: AgentProfileIdentity): boolean {
    const observed = this.#observed;
    return observed?.link === link && observed.identity?.hostId === identity.hostId && observed.identity.epoch === identity.epoch;
  }

  request(
    link: Link | undefined, request: AgentProfileRequest, requestId: string = randomUUID(), signal?: AbortSignal,
  ): Promise<AgentProfileExchange> {
    if (link === undefined || signal?.aborted === true) return Promise.resolve({ outcome: "disconnected" });
    if (this.#pending !== undefined) return Promise.resolve({ outcome: "refused", reason: "busy" });
    const expected = requestedIdentity(request);
    const observed = this.#observed;
    if (expected !== undefined && observed?.link === link
      && (observed.identity === null || !sameAgentProfileIdentity(expected, observed.identity))) {
      return Promise.resolve({ outcome: "refused", reason: "stale" });
    }
    let sentRequest: AgentProfileRequest;
    try {
      sentRequest = structuredClone(request);
    } catch {
      return Promise.resolve({ outcome: "refused", reason: "invalid-request" });
    }
    return new Promise((resolve) => {
      const settle = (result: AgentProfileExchange): void => {
        if (this.#pending?.requestId !== requestId) return;
        if ((sentRequest.operation === "desired" && result.outcome !== "desired" && result.outcome !== "no-profile")
          || (result.outcome === "refused" && result.reason === "stale")) this.#observed = undefined;
        this.#timer.clearTimeout(timeout);
        signal?.removeEventListener("abort", cancel);
        this.#pending = undefined;
        resolve(result);
      };
      const cancel = () => settle({ outcome: "disconnected" });
      const timeout = this.#timer.setTimeout(() => settle({ outcome: "timed-out" }), REPLY_TIMEOUT_MS);
      this.#pending = { link, requestId, request: sentRequest, settle };
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        if (!link.sendChecked(serializeFrame({ type: "connector.agent-profile.request", requestId, request: sentRequest }))) {
          settle({ outcome: "disconnected" });
        }
      } catch {
        settle({ outcome: "refused", reason: "invalid-request" });
      }
    });
  }

  receive(link: Link, frame: AgentProfileReplyFrame): void {
    const pending = this.#pending;
    if (pending?.link !== link || pending.requestId !== frame.requestId) return;
    const result = matchedResult(pending.request, frame);
    switch (result.outcome) {
      case "desired":
        this.#observed = { link, identity: { ...result.identity } };
        break;
      case "no-profile":
        this.#observed = { link, identity: null };
        break;
    }
    pending.settle(result);
  }

  linkGone(link: Link): void {
    if (this.#observed?.link === link) this.#observed = undefined;
    if (this.#pending?.link === link) this.#pending.settle({ outcome: "disconnected" });
  }
}

function requestedIdentity(request: AgentProfileRequest): AgentProfileIdentity | undefined {
  switch (request.operation) {
    case "desired":
    case "authorize-workspace": return undefined;
    case "file": return request.identity;
    case "receipt": return request.receipt.desired;
  }
}

function matchedResult(request: AgentProfileRequest, frame: AgentProfileReplyFrame): AgentProfileExchange {
  const { result } = frame;
  if (request.operation !== frame.operation) return { outcome: "invalid-reply" };
  if (result.outcome === "refused") return result;
  switch (request.operation) {
    case "desired":
      if (result.outcome === "desired" || result.outcome === "no-profile") return result;
      break;
    case "file":
      if (result.outcome !== "file") break;
      if (!sameAgentProfileIdentity(request.identity, result.identity)) return { outcome: "refused", reason: "stale" };
      if (result.entry.path !== request.entry.path || result.entry.sha256 !== request.entry.sha256) break;
      return verifyProfileBytes(result);
      break;
    case "receipt":
      if (result.outcome !== "receipt") break;
      if (!sameAgentProfileIdentity(request.receipt.desired, result.identity)) return { outcome: "refused", reason: "stale" };
      if (result.harness === request.receipt.harness) return result;
      break;
    case "authorize-workspace":
      if (result.outcome === "authorize-workspace" && sameAgentProfileIdentity(request.identity, result.identity)) return result;
      break;
  }
  return { outcome: "invalid-reply" };
}

function verifyProfileBytes(result: Extract<AgentProfileResult, { outcome: "file" }>): AgentProfileExchange {
  return profileDigest(result.content) === result.entry.sha256 ? result : { outcome: "digest-mismatch" };
}

export function profileDigest(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}
