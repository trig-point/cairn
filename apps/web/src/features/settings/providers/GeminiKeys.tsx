import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent, type Ref } from "react";
import {
  PERSON_CHECK_REFUSED, otherProvidersKey, paidKeyName, PROVIDER_KEYS_REASON_TEXT, providerKey, requestProviderKeys, SAVE_PROVIDER_KEY, type ProviderKeysRequest, type ProviderKeysResult,
  type ProviderKeysUnavailable,
} from "@cairn/contract";
import { Button } from "../../../shared/ui/button.tsx";
import { confirmPerson } from "../../person-check/index.ts";
import { Input } from "../../../shared/ui/input.tsx";
import { DocsLink } from "./CodexAccounts.tsx";

type Balancer = ProviderKeysRequest["balancer"];

/** The query of one balancer's keys, which the start page shares for Codex. */
export function providerKeysQueryKey(balancer: Balancer): readonly string[] {
  return ["settings", "provider-keys", balancer];
}

const views = {
  gemini: { title: "Gemini keys", field: "Google API key", add: "Add key", reasons: PROVIDER_KEYS_REASON_TEXT },
  // The command the Gemini text names would add an Anthropic key switched on, so it is not offered here.
  claude: { title: "Paid key", field: "Anthropic API key", add: "Add paid key",
    reasons: { ...PROVIDER_KEYS_REASON_TEXT, unsupported: "Gateway machine can't take a key" } },
  // Codex's paid key is kept in the Gemini balancer.
  codex: { title: "Paid key", field: "OpenAI API key", add: "Add paid key",
    reasons: { ...PROVIDER_KEYS_REASON_TEXT, "not-configured": "Needs a gateway that includes Gemini", unsupported: "Gateway machine can't take a key" } },
} satisfies Record<Balancer, { title: string; field: string; add: string; reasons: Record<ProviderKeysUnavailable, string> }>;

/** What a send came to. A lost reply reads as not confirmed: the page never infers "Added" or "Removed". */
export function providerKeyNotice(request: ProviderKeysRequest, result: (ProviderKeysResult & { message?: string }) | undefined,
  reasons: Record<ProviderKeysUnavailable, string>, enrolled?: boolean): string {
  if (enrolled && result?.status === "unavailable") {
    const refusal = result.message ?? ([PERSON_CHECK_REFUSED, "write-refused"].some(reason => reason === result.reason)
      ? "Provider key save cancelled." : reasons[result.reason]);
    return `Device key saved. ${refusal}`;
  }
  if (result?.message !== undefined) return result.message;
  if (result?.status === "added") return "Added";
  if (result?.status === "removed") return "Removed. Delete the key at OpenAI too";
  if (result?.status !== "unavailable") return "Not confirmed";
  return request.op === "remove" && (result.reason === "conflict" || result.reason === "write-refused") ? "Not removed" : reasons[result.reason];
}

/** The request the form asks for, or why it sends none. */
function addRequest(balancer: Balancer, name: string, key: string, reasons: Record<ProviderKeysUnavailable, string>): ProviderKeysRequest | string {
  if (balancer !== "gemini" && !paidKeyName.safeParse(name).success) return "Name: a-z, 0-9 and hyphens, up to 32";
  if (!providerKey.safeParse(key).success) return "Not a valid key";
  const wrong = otherProvidersKey(balancer, key);
  if (wrong !== undefined) return reasons[wrong];
  return balancer === "gemini" ? { balancer, op: "add", key } : { balancer, op: "add", name, key };
}

function Fingerprints({ fingerprints, offerKey }: { readonly fingerprints: readonly string[]; readonly offerKey: boolean }): React.JSX.Element | null {
  if (fingerprints.length === 0) return offerKey ? <p className="m-0 text-ink-2">No keys. Paste a Google API key to add one.</p> : null;
  return (
    <ul aria-label="Gemini key fingerprints" className="m-0 grid list-none gap-1 p-0">
      {fingerprints.map((fingerprint) => <li key={fingerprint}><code className="break-all">{fingerprint}</code></li>)}
    </ul>
  );
}

/** Codex's paid keys by name, each removed after asking. */
function PaidNames({ names, onRemove }: {
  readonly names: readonly string[]; readonly onRemove: (name: string) => Promise<void>;
}): React.JSX.Element | null {
  const [confirming, setConfirming] = useState<string>();
  if (names.length === 0) return null;
  return (
    <ul aria-label="Paid OpenAI keys" className="m-0 grid list-none gap-2 p-0">
      {names.map((name) => (
        <li key={name} className="grid justify-items-start gap-2 rounded border border-border p-4">
          <h4 className="m-0 break-words text-step-0 font-semibold">{name}</h4>
          <p className="m-0 text-step--1 text-ink-2">Paid key</p>
          {confirming === name ? (
            <>
              <p className="m-0 break-words">Remove {name}? Delete the key at OpenAI too.</p>
              <div className="flex gap-2">
                <Button type="button" variant="outline" onClick={() => void onRemove(name)}>Confirm remove</Button>
                <Button type="button" variant="outline" onClick={() => setConfirming(undefined)}>Cancel</Button>
              </div>
            </>
          ) : <Button type="button" variant="outline" onClick={() => setConfirming(name)}>Remove</Button>}
        </li>
      ))}
    </ul>
  );
}

/** What stands above the form: Gemini's fingerprints, or a paid key's spending limit and Codex's names. */
function HeldKeys({ balancer, list, offerKey, onRemove }: {
  readonly balancer: Balancer; readonly list: ProviderKeysResult; readonly offerKey: boolean; readonly onRemove: (name: string) => Promise<void>;
}): React.JSX.Element | null {
  if (balancer === "gemini") return list.status === "available" ? <Fingerprints fingerprints={list.fingerprints} offerKey={offerKey} /> : null;
  return (
    <>
      <p className="m-0 text-step--1 text-ink-2">Set the spending limit at {balancer === "claude" ? "Anthropic" : "OpenAI"}</p>
      {list.status === "paid" ? <PaidNames names={list.names} onRemove={onRemove} /> : null}
    </>
  );
}

function KeyForm({ balancer, onSubmit, input }: Readonly<{ balancer: Balancer; input: Ref<HTMLInputElement>; onSubmit: (event: FormEvent<HTMLFormElement>) => void }>): React.JSX.Element {
  return (
    <form className="flex flex-wrap gap-2" onSubmit={onSubmit}>
      {balancer !== "gemini" ? <Input name="name" aria-label="Paid key name" autoComplete="off" placeholder="Name" required /> : null}
      <Input ref={input} type="password" name="key" aria-label={views[balancer].field} autoComplete="new-password" required />
      <Button type="submit" variant="outline">{views[balancer].add}</Button>
    </form>
  );
}

/**
 * A field that sends a key to one balancer, shown only once the host has said a key may be sent. The key lives only in
 * that field until then. Gemini's keys are listed here by fingerprint and Codex's paid
 * keys by name; Claude's paid keys are rows of the accounts list.
 */
export function GeminiKeys({ operator, balancer = "gemini", onSent, offerKey = true, refreshingAccounts = false }: {
  readonly operator: boolean; readonly balancer?: Balancer; readonly onSent?: () => void;
  /** False while a Google account may be there: no key is offered, and with no key the section is not shown. */
  readonly offerKey?: boolean;
  readonly refreshingAccounts?: boolean;
}): React.JSX.Element | null {
  const view = views[balancer];
  const queryKey = providerKeysQueryKey(balancer);
  const [told, setTold] = useState<string | null>(null);
  const [pending, setPending] = useState<"add" | "remove">();
  // Set at the call, so a second click before the page redraws sends nothing.
  const sending = useRef(false);
  const keyInput = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);
  const client = useQueryClient();
  const live = useQuery({
    queryKey,
    queryFn: ({ signal }) => requestProviderKeys({ balancer, op: "list" }, signal),
    enabled: operator,
    retry: false,
    gcTime: 0,
    refetchInterval: 60_000,
  });
  // Sent without React Query, which would keep the key among its variables.
  const send = async (request: ProviderKeysRequest) => {
    sending.current = true;
    setPending(request.op === "remove" ? "remove" : "add");
    setTold(null);
    try {
      const check = request.op === "add" ? await confirmPerson("Confirm saving this provider key.", SAVE_PROVIDER_KEY, request) : undefined;
      if (check?.kind === "cancelled") { setTold(check.notice); return; }
      let result: Awaited<ReturnType<typeof requestProviderKeys>> | undefined;
      try {
        result = await requestProviderKeys(request, undefined, check?.proof);
      } catch (error) {
        // A lost or unreadable reply leaves the result unset.
        if (!(error instanceof Error)) throw error;
      }
      const summary = providerKeyNotice(request, result, view.reasons, check?.enrolled);
      const refused = result?.status === "unavailable" && result.reason === PERSON_CHECK_REFUSED;
      const extra = refused || result?.message !== undefined || (check?.enrolled && result?.status === "unavailable") ? undefined : check?.notice;
      setTold(extra === undefined ? summary : `${summary.replace(/\.$/u, "")}. ${extra}`);
      if (refused) return;
      onSent?.();
      // Drops the list from before the send, and any read of it still under way.
      void client.resetQueries({ queryKey });
    } finally {
      setPending(undefined);
      sending.current = false;
    }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sending.current) return;
    const fields = new FormData(event.currentTarget);
    const text = (field: string) => { const value = fields.get(field); return typeof value === "string" ? value.trim() : ""; };
    const key = text("key");
    const name = text("name");
    // The name stays for a second try; the key never does.
    event.currentTarget.querySelector<HTMLInputElement>("input[type=password]")!.value = "";
    const request = addRequest(balancer, name, key, view.reasons);
    if (typeof request === "string") return setTold(request);
    restoreFocus.current = true;
    void send(request);
  };
  const read = live.isError ? undefined : live.data;
  useEffect(() => {
    if (!restoreFocus.current || pending !== undefined) return;
    if (operator && (refreshingAccounts || (keyInput.current === null && live.isFetching && offerKey))) return;
    restoreFocus.current = false;
    keyInput.current?.focus();
  }, [pending, live.data, live.isFetching, operator, offerKey, refreshingAccounts]);
  if (!operator || (balancer !== "codex" && read?.status === "unavailable" && read.reason === "not-configured")) return null;
  const available = (read?.status === "available" || read?.status === "paid") && pending === undefined ? read : undefined;
  const reason = read?.status === "unavailable" ? view.reasons[read.reason] : live.isError ? "request refused" : null;
  if (!offerKey && told === null && reason === null && (available?.status !== "available" || available.fingerprints.length === 0)) return null;
  return (
    <section aria-labelledby={`${balancer}-keys-heading`} className="grid gap-2 border-t border-border py-3">
      <h3 id={`${balancer}-keys-heading`} className="m-0 text-step-0 font-semibold">{view.title}</h3>
      {told === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{told}</p>}
      {pending === undefined ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{pending === "add" ? "Adding" : "Removing"}</p>}
      {reason === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{reason}</p>}
      {balancer === "codex" && read?.status === "unavailable" && read.reason === "not-configured"
        ? <DocsLink path="docs/gemini-keys-in-settings.md#paid-openai-key">Set up the gateway</DocsLink> : null}
      {available === undefined ? null : (
        <>
          <HeldKeys balancer={balancer} list={available} offerKey={offerKey} onRemove={(name) => send({ balancer: "codex", op: "remove", name })} />
          {offerKey ? <KeyForm balancer={balancer} onSubmit={submit} input={keyInput} /> : null}
        </>
      )}
    </section>
  );
}
