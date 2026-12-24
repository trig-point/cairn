import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { DEVICE_SIGN_IN_LONGEST_SECONDS, providerSignInEnded, requestProviderAccounts, type ProviderAccountsResult } from "@cairn/contract";
import { Button } from "../../../shared/ui/button.tsx";

/** A sign-in whose code is on the page. The connector's flow id never reaches it. */
export type Flow = Extract<ProviderAccountsResult, { status: "code" }> & Readonly<{ op: "add" | "sign-in"; name: string }>;

const POLL_MS = 3_000;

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
    refetchInterval: (query) => query.state.data !== undefined && providerSignInEnded(query.state.data) ? false : POLL_MS,
    refetchIntervalInBackground: true,
  });
  const result = status.data;
  useEffect(() => {
    if (result !== undefined && providerSignInEnded(result)) onEnd(result);
  }, [result, onEnd]);
  // No code outlives this, whatever the polls get back.
  useEffect(() => {
    const over = setTimeout(() => onEnd({ status: "unconfirmed" }), DEVICE_SIGN_IN_LONGEST_SECONDS * 1000);
    return () => clearTimeout(over);
  }, [onEnd]);
  // The last poll had no answer: it failed, or what it asks could not be read.
  const unanswered = status.errorUpdatedAt > status.dataUpdatedAt || result?.status === "unavailable";
  const line = unanswered ? "Cannot check" : result?.status === "pending" ? "Waiting" : null;
  return (
    <section aria-label="Sign in" className="grid justify-items-start gap-2">
      <p className="m-0 break-words">{flow.op === "add" ? "Add account" : `Sign in again: ${flow.name}`}</p>
      <a className="break-all underline" href={flow.url} target="_blank" rel="noreferrer noopener">{flow.url}</a>
      <p className="m-0 font-mono text-step-1">{flow.code}</p>
      {line === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{line}</p>}
      <Button type="button" variant="outline" className="w-fit" onClick={onClose}>Close</Button>
    </section>
  );
}
