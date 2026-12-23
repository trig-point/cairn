import { Bot } from "lucide-react";
import { createContext, useMemo, type ReactNode } from "react";

import type { HoverContent, HoverKind } from "./HoverBox.tsx";

export const AGENT_KIND: HoverKind = { slug: "agent", noun: "Agent", Icon: Bot, detailedHeight: "min-h-[max(187px,calc(187px*var(--ui-zoom,1)))]" };

/** One live agent as the page words it. */
export interface LiveAgent {
  readonly name: string;
  readonly machine: string;
  /** The agent's page; absent while it has none. */
  readonly href?: string | undefined;
  readonly state: string;
  readonly doing: string;
  /** Opens the page without leaving the app. */
  readonly open: (href: string) => void;
}

export type LinkableAgent = LiveAgent & Readonly<{ href: string }>;

const NO_NAMES: readonly string[] = [];
/** Changes only with the set of linkable names, so a message re-renders for that and nothing else. */
export const AgentNamesContext = createContext(NO_NAMES);
/** The live readings, which only the links read. */
export const LinkableAgentsContext = createContext<ReadonlyMap<string, LinkableAgent>>(new Map());

// A plain word such as "director" is left alone, and a name two agents have says nothing about which is meant.
function linkableAgents(agents: readonly LiveAgent[]): ReadonlyMap<string, LinkableAgent> {
  const counts = new Map<string, number>();
  for (const { name } of agents) counts.set(name, (counts.get(name) ?? 0) + 1);
  return new Map(agents.flatMap((agent) => {
    const { name, href } = agent;
    return href !== undefined && counts.get(name) === 1 && /[-\d]/u.test(name) ? [[name, { ...agent, href }] as const] : [];
  }));
}

/** Makes the names of the page's live agents link in every message below. */
export function LiveAgentsProvider({ agents, children }: { agents: readonly LiveAgent[]; children: ReactNode }): React.JSX.Element {
  const linkable = useMemo(() => linkableAgents(agents), [agents]);
  const key = JSON.stringify([...linkable.keys()].sort());
  const names = useMemo(() => JSON.parse(key) as readonly string[], [key]);
  return (
    <AgentNamesContext.Provider value={names}>
      <LinkableAgentsContext.Provider value={linkable}>{children}</LinkableAgentsContext.Provider>
    </AgentNamesContext.Provider>
  );
}

export function agentContent({ name, state, machine, doing }: LiveAgent): HoverContent {
  return {
    badge: state,
    detailed: (
      <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-3.5 gap-y-[3px] text-step--1">
        <dt className="text-ink-2">Machine</dt>
        <dd className="m-0 min-w-0 truncate font-medium">{machine}</dd>
        <dt className="text-ink-2">Doing</dt>
        <dd className="m-0 line-clamp-3 min-w-0 break-words font-medium">{doing}</dd>
      </dl>
    ),
    compact: (
      <>
        <span className="truncate text-step-0">{name}</span>
        <span className="mt-1.5 truncate text-step-0 font-semibold">{state}</span>
        <span className="mt-0.5 block truncate text-ink-2">{machine}</span>
        <span className="block truncate text-ink-2">{doing}</span>
      </>
    ),
  };
}
