import type { ErrorMessage } from "@cairn/contract";

import { holdsConfirmation, type KillTarget, type KillTransportContextValue } from "../../features/kill/index.ts";
import type { LeaseKey, LeaseState, LeaseTransportContextValue } from "../../features/lease/index.ts";

/** Everything one surface needs to drive the confirmation it opened. */
export interface KillConfirmationContext {
  readonly target: KillTarget;
  readonly leaseKey: LeaseKey;
  readonly killTransport: KillTransportContextValue;
  readonly leaseTransport: Pick<LeaseTransportContextValue, "claimLease" | "store">;
}

/**
 * Where a surface's confirmation stands after a step: still waiting for the claim, or ended. A
 * surface clears the id it holds on every ended step, and "not-ours" means the record has moved to
 * another confirmation or none, so this surface has nothing left to do.
 */
export type KillStep = "claiming" | "sent" | "failed" | "not-ours";

export function openKillConfirmation(context: KillConfirmationContext): string | null {
  return context.killTransport.store.beginConfirm(context.target);
}

/** Confirms a Kill at the held epoch, via takeover, or after a claim without takeover. */
export function confirmKill(context: KillConfirmationContext, confirmationId: string): KillStep {
  const { killTransport, target } = context;
  if (!killTransport.store.confirm(target.occurrenceId, confirmationId)) {
    return "not-ours";
  }
  const leaseState = context.leaseTransport.store.get(context.leaseKey);
  if (leaseState.kind === "yours") {
    return sendConfirmedKill(context, confirmationId, leaseState.epoch);
  }
  // A plain claim cannot displace a browser-held lease.
  if (killTransport.takeoverAvailable?.() === true) {
    return sendConfirmedKill(context, confirmationId, Math.max(1, leaseState.epoch), true);
  }
  if (leaseState.kind === "claim-pending") {
    return "claiming";
  }
  if (context.leaseTransport.claimLease(context.leaseKey)) {
    return "claiming";
  }
  return failKill(context, confirmationId, "kill-not-sent", "the claim could not be sent");
}

/** Runs on each lease change while this surface's confirmed kill waits for its claim. */
export function settleClaimedKill(context: KillConfirmationContext, confirmationId: string): KillStep {
  const record = context.killTransport.store.get(context.target.occurrenceId);
  if (!holdsConfirmation(record, confirmationId)) {
    return "not-ours";
  }
  if (record?.confirmed !== true) {
    return "claiming";
  }
  const leaseState = context.leaseTransport.store.get(context.leaseKey);
  switch (leaseState.kind) {
    case "yours":
      return sendConfirmedKill(context, confirmationId, leaseState.epoch);
    case "claim-pending":
    case "release-pending":
    case "lease-unknown":
      return "claiming";
    default:
      return failKill(context, confirmationId, leaseRefusalCode(leaseState), `lease is ${leaseState.kind}`);
  }
}

export function cancelKillConfirmation(context: KillConfirmationContext, confirmationId: string): void {
  context.killTransport.store.cancel(context.target.occurrenceId, confirmationId);
}

function sendConfirmedKill(context: KillConfirmationContext, confirmationId: string, epoch: number, takeover?: boolean): KillStep {
  const { target } = context;
  const sent = context.killTransport.sendKill(
    { nodeId: target.nodeId, sessionId: target.sessionId },
    epoch,
    { agentId: target.agentId, occurrenceId: target.occurrenceId, paneId: target.paneId, confirmationId },
    takeover,
  );
  return sent ? "sent" : failKill(context, confirmationId, "kill-not-sent", "the kill could not be sent");
}

function failKill(
  context: KillConfirmationContext,
  confirmationId: string,
  errorCode: ErrorMessage["code"],
  errorMessage: string,
): KillStep {
  context.killTransport.store.failConfirmation(context.target.occurrenceId, confirmationId, errorCode, errorMessage);
  return "failed";
}

function leaseRefusalCode(leaseState: LeaseState): ErrorMessage["code"] {
  if (leaseState.kind === "held-by-someone-else") {
    return "already-owned";
  }
  return leaseState.kind === "stale-owner" ? "stale-owner" : "no-lease";
}
