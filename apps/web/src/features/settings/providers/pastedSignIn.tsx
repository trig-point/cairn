import { useQuery } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import {
  providerSignInEnded, requestProviderAccounts, type ClaudeAccountsSignIn, type ProviderAccountsResult,
  type ProviderAccountsUnavailable, type ProviderAccountsWrite,
} from "@cairn/contract";
import { Button } from "../../../shared/ui/button.tsx";
import { Input } from "../../../shared/ui/input.tsx";
import { useUnsentWork } from "../../../shared/unsentWork.ts";
import { useListAfterChange, writeNotice, type Open } from "./CodexAccounts.tsx";

export type Flow = Readonly<{ attemptId: string; url: string; title: string; handle?: string }>;

type Balancer = Extract<ClaudeAccountsSignIn["balancer"], "claude" | "gemini">;

export type Words = Readonly<{
  reasons: Record<ProviderAccountsUnavailable, string | null>;
  link: string; field: string; placeholder?: string; send: string; notes: readonly string[];
  /** `listed` holds the handles listed when the step was sent. */
  done: (request: ClaudeAccountsSignIn, flow: Flow | undefined, result: Extract<ProviderAccountsResult, { status: "done" }>, listed: readonly string[]) => string;
}>;

/** Outcome of a sign-in step. A lost reply reads as not confirmed. */
function notice(
  words: Words, request: ClaudeAccountsSignIn, flow: Flow | undefined, result: ProviderAccountsResult | undefined, listed: readonly string[],
): string | null {
  if (result?.status === "link") return result.wrongAccount ? "Wrong account" : null;
  if (result?.status === "done") return words.done(request, flow, result, listed);
  return result?.status === "unavailable" ? words.reasons[result.reason] ?? "Not set up" : "Not confirmed, check the list";
}

/** Whether a step's answer means the connector no longer holds the sign-in. */
const ended = (request: ClaudeAccountsSignIn, result: ProviderAccountsResult | undefined): boolean => result !== undefined
  && (providerSignInEnded(result) || (request.op === "sign-in-code" && result.status === "unavailable" && result.reason === "unknown-account"));

/**
 * One balancer's live list, its link sign-in and its removals, for a row whose sign-in is finished by pasting.
 * `readBeforeNext` keeps the buttons off until the list has been read after a paste.
 */
export function usePastedSignIn({ balancer, queryKey, words, operator, readBeforeNext = false, onChanged }: Readonly<{
  balancer: Balancer; queryKey: readonly string[]; words: Words; operator: boolean; readBeforeNext?: boolean; onChanged?: () => void;
}>) {
  const [flow, setFlow] = useState<Flow>();
  const [told, setTold] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState(false);
  const [open, setOpen] = useState<Open>();
  useUnsentWork(open?.op === "rename" || flow !== undefined || pending);
  // Set at the call, so a second click before the page redraws sends nothing.
  const sending = useRef(false);
  const live = useQuery({
    queryKey,
    queryFn: ({ signal }) => requestProviderAccounts({ balancer, op: "list" }, signal),
    enabled: operator,
    retry: false,
    gcTime: 0,
    refetchInterval: 60_000,
  });
  const { unread, readAgain } = useListAfterChange(queryKey, live);
  // Sent without React Query, which would keep a pasted code among its variables.
  const send = async (request: ClaudeAccountsSignIn, title: string, handle?: string) => {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    setTold(null);
    let result: ProviderAccountsResult | undefined;
    try {
      result = await requestProviderAccounts(request);
    } catch (error) {
      // A lost or unreadable reply leaves the result unset, which reads "Not confirmed".
      if (!(error instanceof Error)) throw error;
    }
    if (result?.status === "link") setFlow({ attemptId: result.attemptId, url: result.url, title, ...(handle === undefined ? {} : { handle }) });
    else if (ended(request, result)) setFlow(undefined);
    // Before the outcome shows, so it never stands beside the older list.
    const reading = request.op === "sign-in-code" ? readAgain() : undefined;
    if (request.op === "sign-in-code") onChanged?.();
    const listed = live.data?.status === "available" ? live.data.accounts.map((account) => account.handle) : [];
    // No success word before the list it speaks of was read.
    if (readBeforeNext && result?.status === "done") await reading;
    setTold(notice(words, request, flow, result, listed));
    setAdding(false);
    if (readBeforeNext) await reading;
    setPending(false);
    sending.current = false;
  };
  const change = async (request: ProviderAccountsWrite) => {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    setTold(null);
    let result: ProviderAccountsResult | undefined;
    try {
      result = await requestProviderAccounts(request);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
    }
    // The connector may have ended this account's sign-in, whatever it answered.
    setFlow((held) => held?.handle === request.handle ? undefined : held);
    // The list is read again whatever the change came to, and the outcome shows after it.
    onChanged?.();
    await readAgain();
    setTold(writeNotice(request, result));
    setOpen(undefined);
    setPending(false);
    sending.current = false;
  };
  const close = () => { setFlow(undefined); setTold(null); };
  return { live, unread, readAgain, flow, told, setTold, adding, setAdding, pending, open, setOpen, send, change, close };
}

/** The link and the pasted answer. It lives only in its field until it is sent. */
export function PastedSignIn({ flow, words, pending, onCode, onClose }: Readonly<{
  flow: Flow; words: Words; pending: boolean; onCode: (code: string) => void; onClose: () => void;
}>): React.JSX.Element {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = new FormData(event.currentTarget).get("code");
    const code = typeof value === "string" ? value.trim() : "";
    event.currentTarget.reset();
    if (code !== "") onCode(code);
  };
  return (
    <section aria-label="Sign in" className="grid justify-items-start gap-2">
      <p className="m-0 break-words">{flow.title}</p>
      <a className="break-all underline" href={flow.url} target="_blank" rel="noreferrer noopener">{words.link}</a>
      {words.notes.map((note) => <p key={note} className="m-0 text-step--1 text-ink-2">{note}</p>)}
      <form className="flex flex-wrap gap-2" onSubmit={submit}>
        <Input key={flow.url} type="password" name="code" aria-label={words.field} placeholder={words.placeholder} autoComplete="new-password" maxLength={2048} required />
        <Button type="submit" variant="outline" disabled={pending}>{words.send}</Button>
        <Button type="button" variant="outline" onClick={onClose}>Close</Button>
      </form>
    </section>
  );
}
