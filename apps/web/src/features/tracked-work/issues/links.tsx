import type { ReactNode } from "react";
import { Link, useRouter } from "@tanstack/react-router";
import { OPERATOR_ASKS_PATH } from "@cairn/contract";

import { openUrl } from "../../corpus/index.ts";
import { agentRouteSearch } from "../../../shared/fleet/selection.ts";
import type { LaneTarget } from "./issuesModel.ts";

const askDetailPath = `${OPERATOR_ASKS_PATH}/$askId` as const;

interface LinkProps {
  readonly className?: string;
  readonly title: string;
  readonly children: ReactNode;
}

/** Without a router (stories, tests) the app links render as plain anchors with the same href. */
function useHasRouter(): boolean {
  const router = useRouter({ warn: false });
  return router !== undefined && router !== null;
}

function laneHref(target: LaneTarget): string {
  if (target.kind === "starting") {
    const query = new URLSearchParams({ occurrence: target.occurrenceId });
    return `/agents/on/${encodeURIComponent(target.machine)}/${encodeURIComponent(target.agentId)}?${query.toString()}`;
  }
  const search = Object.entries(agentRouteSearch(target.selection)).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  const query = new URLSearchParams(search).toString();
  const path = `/agents/${encodeURIComponent(target.selection.sessionId)}`;
  return query.length === 0 ? path : `${path}?${query}`;
}

/** Opens the lane in Fleet: its session, or its launch while it has none. */
export function LaneLink({ target, ...props }: LinkProps & { readonly target: LaneTarget }): React.JSX.Element {
  if (!useHasRouter()) return <a {...props} href={laneHref(target)} />;
  if (target.kind === "starting") {
    return <Link {...props} to="/agents/on/$nodeId/$agentId" params={{ nodeId: target.machine, agentId: target.agentId }} search={{ occurrence: target.occurrenceId }} />;
  }
  return <Link {...props} to="/agents/$sessionId" params={{ sessionId: target.selection.sessionId }} search={agentRouteSearch(target.selection)} />;
}

/** Opens the operator ask. */
export function AskLink({ askId, ...props }: LinkProps & { readonly askId: string }): React.JSX.Element {
  if (!useHasRouter()) return <a {...props} href={`${OPERATOR_ASKS_PATH}/${encodeURIComponent(askId)}`} />;
  return <Link {...props} to={askDetailPath} params={{ askId }} />;
}

/** Opens Linear, a pull request's checks or the PR review screen in a new tab through the app's opener; the contract admits only https links. */
export function ExternalLink({ url, ...props }: LinkProps & { readonly url: string }): React.JSX.Element {
  return (
    <a
      {...props}
      href={url}
      rel="noopener noreferrer"
      target="_blank"
      onClick={(event) => {
        event.preventDefault();
        void openUrl(url);
      }}
    />
  );
}
