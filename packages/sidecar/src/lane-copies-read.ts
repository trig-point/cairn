import { PRODUCT_NAME } from "@cairn/contract/config-values";
import type { LaneCopiesResultMessage } from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";

import { isLiveAutomation, isLiveOperator } from "./access/index.ts";
import type { AuthorityCaller, MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import { operatorRequired } from "./router/feed-lease.ts";
import type { RouterDispositionTable } from "./router/router.ts";

export type LaneCopiesReadOptions = Readonly<{
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[];
  isConnectedFor: (nodeId: string) => boolean;
  /** Every machine of the fleet, connected or not; nothing where the fleet could not be read. */
  members: () => Iterable<string> | undefined;
  callDeadlineMs: number;
  clock?: MonotonicClock;
  diagnostics: (error: unknown) => void;
}>;

type MachineCopies = LaneCopiesResultMessage["machines"][number];

async function askMachine(options: LaneCopiesReadOptions, nodeId: string): Promise<MachineCopies> {
  const silent = (reason: string): MachineCopies => ({ nodeId, state: "no-answer", reason });
  if (!options.isConnectedFor(nodeId)) return silent("not connected");
  if (!options.capabilitiesFor(nodeId).includes("lane.copies")) return silent(`its ${PRODUCT_NAME} does not list copies`);
  // The read holds no lease, so the caller carries no owner and never raises the fence.
  const caller: AuthorityCaller = { sessionKey: { nodeId, sessionId: "lane.copies" }, ownerId: "lane.copies", epoch: 0 };
  const outcome = options.authority.dispatch(nodeId, caller, "lane.copies", {},
    { deadline: Deadline.after(options.callDeadlineMs, options.clock ?? monotonicNowMs), mutation: false });
  const words = (reason: unknown) => String(typeof reason === "object" && reason !== null && "code" in reason ? reason.code : reason).replaceAll("-", " ");
  if (outcome.kind === "refused") return silent(words(outcome.reason));
  const { settlement } = await outcome.settled;
  if (settlement.outcome === "unknown") return silent(settlement.cause);
  if (settlement.outcome !== "ok") return silent(settlement.outcome === "unsupported" ? "unsupported" : words(settlement.reason));
  return { nodeId, state: "listed", copies: settlement.result.copies.map((copy) => ({ ...copy })) };
}

/** Asks one machine or all of them at once; one that does not answer is named, never left out. */
export function laneCopiesDisposition(options: LaneCopiesReadOptions): RouterDispositionTable["lane.copies.request"] {
  return { kind: "handler", handle({ requestId, nodeId }, context) {
    // The list carries folders of the person's machines.
    const mayUse = () => isLiveOperator(context) || isLiveAutomation(context);
    if (!mayUse()) {
      context.send(operatorRequired(requestId));
      return;
    }
    const fleet = options.members();
    if (fleet === undefined) {
      context.send({ type: "lane.copies.result", requestId, fleetNotRead: true, machines: [] });
      return;
    }
    const members = new Set(fleet);
    if (nodeId !== undefined && !members.has(nodeId)) {
      context.send({ type: "error", requestId, code: "not-found", message: `Unknown machine ${nodeId}` });
      return;
    }
    // Not awaited: a slow machine must not hold this connection's input.
    void Promise.all((nodeId === undefined ? [...members] : [nodeId]).map((member) => askMachine(options, member)))
      .then((machines) => {
        // A sign-in or lane credential can end while the machines answer.
        context.send(mayUse() ? { type: "lane.copies.result", requestId, machines } : operatorRequired(requestId));
      }).catch(options.diagnostics);
  } };
}
