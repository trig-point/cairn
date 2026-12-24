import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { requestProviderAccounts, type ProviderAccountsResult } from "@cairn/contract";
import { Button } from "../../../shared/ui/button.tsx";

/** A sign-in whose code is on the page. The connector's flow id never reaches it. */
export type Flow = Extract<ProviderAccountsResult, { status: "code" }> & Readonly<{ op: "add" | "sign-in"; name: string }>;

const POLL_MS = 3_000;

/** A poll that could not be answered is asked again; anything else ends the sign-in. */
function ended(result: ProviderAccountsResult | undefined): boolean {
  if (result === undefined || result.status === "pending") return false;
  return result.status !== "unavailable" || !["read-failed", "unreachable", "busy"].includes(result.reason);
}

/** The link and the code, asked about until the flow ends. */
export function CodexSignIn({ flow, onEnd, onClose }: Readonly<{
  flow: Flow; onEnd: (result: ProviderAccountsResult) => void; onClose: () => void;
}>): React.JSX.Element {
  const { attemptId } = flow;
  const status = useQuery({
    // Its own key, so reading the account list again leaves a flow in progress alone.
    queryKey: ["settings", "provider-sign-in", attemptId],
    queryFn: ({ signal }) => requestProviderAccounts({ balancer: "codex", op: "sign-in-status", attemptId }, signal),
    retry: false,
    gcTime: 0,
    networkMode: "always",
    refetchInterval: (query) => ended(query.state.data) ? false : POLL_MS,
    refetchIntervalInBackground: true,
  });
  const result = status.data;
  useEffect(() => {
    if (result !== undefined && ended(result)) onEnd(result);
  }, [result, onEnd]);
  return (
    <section aria-label="Sign in" className="grid justify-items-start gap-2">
      <p className="m-0 break-words">{flow.op === "add" ? "Add account" : `Sign in again: ${flow.name}`}</p>
      <a className="break-all underline" href={flow.url} target="_blank" rel="noreferrer noopener">{flow.url}</a>
      <p className="m-0 font-mono text-step-1">{flow.code}</p>
      <p role="status" className="m-0 text-step--1 text-ink-2">Waiting</p>
      <Button type="button" variant="outline" className="w-fit" onClick={onClose}>Close</Button>
    </section>
  );
}
