import { PRODUCT_NAME } from "@cairn/contract/config-values";
import type { MachineFeed } from "../../shared/fleet/model.ts";
import type { SpawnDraft } from "./state.ts";

export type BypassAvailability =
  | Readonly<{ available: true }>
  | Readonly<{ available: false; reason: string }>;

/** Whether the chosen machine can start an agent in bypass, and the short reason when it cannot. */
export function bypassAvailability(machineFeed: MachineFeed | undefined): BypassAvailability {
  if (machineFeed === undefined) {
    return { available: false, reason: "Choose a machine first" };
  }
  if (machineFeed.feed !== "live") {
    return { available: false, reason: "Machine is not connected" };
  }
  if (machineFeed.bypass === "allowed") {
    return { available: true };
  }
  return {
    available: false,
    reason: machineFeed.bypass === "not-allowed" ? "Not allowed on this machine" : `Update ${PRODUCT_NAME} on this machine`,
  };
}

/** How long a question is on the screen before a press answers it: the usual limit of a double-click. */
export const CONFIRM_AFTER_MS = 500;

/** A bypass spawn is sent only after one confirmation; an unchecked one goes straight out. */
export function spawnSubmitStep(draft: SpawnDraft, confirmed: boolean): "confirm" | "send" {
  return draft.bypass === true && !confirmed ? "confirm" : "send";
}
