import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useSyncExternalStore } from "react";

import { agentRouteSearch } from "../../shared/fleet/selection.ts";
import { useOptionalFleetSource } from "../../shared/fleet/source.ts";
import {
  agentsViewHref,
  readRememberedAgent,
  rememberAgent,
  resolveAgentsViewTarget,
  settleRememberedAgent,
  subscribeRememberedAgent,
  type AgentsViewTarget,
} from "./agentsViewTarget.ts";

import "./Shell.css";

/** The last agent opened in this tab, as the agent page would resolve it now, or null for home. */
function useAgentsViewTarget(): AgentsViewTarget | null {
  const source = useOptionalFleetSource();
  const subscribe = useCallback((listener: () => void) => {
    const unsubscribeFleet = source?.subscribe(listener);
    const unsubscribeStorage = subscribeRememberedAgent(listener);
    return () => {
      unsubscribeFleet?.();
      unsubscribeStorage();
    };
  }, [source]);
  // A string, so the store sees an unchanged reading as equal.
  const reading = useCallback(() => {
    const remembered = readRememberedAgent();
    const resolution = remembered === null ? null : resolveAgentsViewTarget(remembered, source?.snapshot());
    return resolution === null || resolution.kind === "end" ? "" : JSON.stringify(resolution.target);
  }, [source]);
  const serialized = useSyncExternalStore(subscribe, reading, () => "");
  return serialized === "" ? null : JSON.parse(serialized) as AgentsViewTarget;
}

export function useHasAgentsViewTarget(): boolean {
  return useAgentsViewTarget() !== null;
}

/** Writes the resolver's successor or end to storage on every fleet change; the shell mounts it on every page. */
export function useSettleAgentsViewTarget(): void {
  const source = useOptionalFleetSource();
  useEffect(() => {
    if (source === null) {
      return undefined;
    }
    const settle = (): void => {
      settleRememberedAgent(source.snapshot());
    };
    settle();
    return source.subscribe(settle);
  }, [source]);
}

/** Records the agent an agent page resolved so a menu page can return to it. */
export function useRememberAgentsView(target: AgentsViewTarget | null): void {
  const serialized = target === null ? null : JSON.stringify(target);
  useEffect(() => {
    if (serialized !== null) {
      rememberAgent(JSON.parse(serialized) as AgentsViewTarget);
    }
  }, [serialized]);
}

type AgentsViewLinkProps = Omit<React.ComponentPropsWithRef<"a">, "href" | "target"> & {
  readonly hasRouter?: boolean;
  readonly walk?: string | undefined;
};

/** Forwards every other prop and the ref, so a Radix menu item can render it with asChild. */
export function AgentsViewLink({ hasRouter = true, walk, ...anchorProps }: AgentsViewLinkProps): React.JSX.Element {
  const target = useAgentsViewTarget();
  if (!hasRouter) {
    return <a {...anchorProps} data-walk={walk} href={agentsViewHref(target)} />;
  }
  if (target === null) {
    return <Link {...anchorProps} data-walk={walk} to="/" />;
  }
  if (target.kind === "starting") {
    return (
      <Link
        {...anchorProps}
        data-walk={walk}
        to="/agents/on/$nodeId/$agentId"
        params={{ nodeId: target.machine, agentId: target.agentId }}
        search={{ occurrence: target.occurrenceId, cairnAgent: target.cairnAgentId }}
      />
    );
  }
  return (
    <Link
      {...anchorProps}
      data-walk={walk}
      to="/agents/$sessionId"
      params={{ sessionId: target.selection.sessionId }}
      search={agentRouteSearch(target.selection)}
    />
  );
}

export function BackToAgents({ hasRouter = true, walk }: { hasRouter?: boolean; walk?: string | undefined }): React.JSX.Element {
  return (
    <AgentsViewLink aria-label="Back to agents" className="cairn-back-link text-step--1 text-ink-2 hover:text-accent" hasRouter={hasRouter} walk={walk}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M15 6l-6 6 6 6" />
      </svg>
      Back
    </AgentsViewLink>
  );
}
