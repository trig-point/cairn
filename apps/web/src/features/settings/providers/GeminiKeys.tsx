import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import {
  otherProvidersKey, paidKeyName, PROVIDER_KEYS_REASON_TEXT, providerKey, requestProviderKeys, type ProviderKeysRequest, type ProviderKeysResult,
  type ProviderKeysUnavailable,
} from "@cairn/contract";
import { Button } from "../../../shared/ui/button.tsx";
import { Input } from "../../../shared/ui/input.tsx";

type Balancer = ProviderKeysRequest["balancer"];

const views = {
  gemini: { title: "Gemini keys", field: "Google API key", add: "Add key", reasons: PROVIDER_KEYS_REASON_TEXT },
  // The command the Gemini text names would add an Anthropic key switched on, so it is not offered here.
  claude: { title: "Paid key", field: "Anthropic API key", add: "Add paid key",
    reasons: { ...PROVIDER_KEYS_REASON_TEXT, unsupported: "Gateway machine can't take a key" } },
} satisfies Record<Balancer, { title: string; field: string; add: string; reasons: Record<ProviderKeysUnavailable, string> }>;

/** What a send came to. A lost reply reads as not confirmed: the page never infers "Added". */
function notice(result: ProviderKeysResult | undefined, reasons: Record<ProviderKeysUnavailable, string>): string {
  if (result?.status === "added") return "Added";
  return result?.status === "unavailable" ? reasons[result.reason] : "Not confirmed";
}

/** What the gateway holds, and the field for one more. */
function KeyList({ balancer, fingerprints, accountListed, onSubmit }: Readonly<{
  balancer: Balancer; fingerprints: readonly string[]; accountListed: boolean; onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}>): React.JSX.Element {
  const view = views[balancer];
  return (
    <>
          {balancer === "claude" ? <p className="m-0 text-step--1 text-ink-2">Set the spending limit at Anthropic</p>
            : fingerprints.length === 0 ? accountListed ? null : <p className="m-0 text-ink-2">No keys. Paste a Google API key to add one.</p> : (
            <ul aria-label="Gemini key fingerprints" className="m-0 grid list-none gap-1 p-0">
              {fingerprints.map((fingerprint) => <li key={fingerprint}><code className="break-all">{fingerprint}</code></li>)}
            </ul>
          )}
          {accountListed ? null : <form className="flex flex-wrap gap-2" onSubmit={onSubmit}>
            {balancer === "claude" ? <Input name="name" aria-label="Paid key name" autoComplete="off" placeholder="Name" required /> : null}
            <Input type="password" name="key" aria-label={view.field} autoComplete="new-password" required />
            <Button type="submit" variant="outline">{view.add}</Button>
          </form>}
    </>
  );
}

/**
 * A field that sends a key to one balancer, shown only once the host has said a key may be sent. The key lives only in
 * that field until then. Gemini's keys are listed here by fingerprint; paid keys are rows of the accounts list.
 */
export function GeminiKeys({ operator, balancer = "gemini", onSent, accountListed = false }: {
  readonly operator: boolean; readonly balancer?: Balancer; readonly onSent?: () => void;
  /** A Google account is listed: no key is offered, and with no key the section is not shown. */
  readonly accountListed?: boolean;
}): React.JSX.Element | null {
  const view = views[balancer];
  const queryKey = ["settings", "provider-keys", balancer];
  const [told, setTold] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // Set at the call, so a second click before the page redraws sends nothing.
  const sending = useRef(false);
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
    setPending(true);
    setTold(null);
    try {
      let result: ProviderKeysResult | undefined;
      try {
        result = await requestProviderKeys(request);
      } catch (error) {
        // A lost or unreadable reply leaves the result unset.
        if (!(error instanceof Error)) throw error;
      }
      setTold(notice(result, view.reasons));
      onSent?.();
      // Drops the list from before the send, and any read of it still under way.
      void client.resetQueries({ queryKey });
    } finally {
      setPending(false);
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
    if (balancer === "claude" && !paidKeyName.safeParse(name).success) return setTold("Name: a-z, 0-9 and hyphens, up to 32");
    if (!providerKey.safeParse(key).success) return setTold("Not a valid key");
    const wrong = otherProvidersKey(balancer, key);
    if (wrong !== undefined) return setTold(view.reasons[wrong]);
    void send(balancer === "claude" ? { balancer, op: "add", name, key } : { balancer, op: "add", key });
  };
  const read = live.isError ? undefined : live.data;
  if (!operator || (read?.status === "unavailable" && read.reason === "not-configured")) return null;
  const available = read?.status === "available" && !pending ? read : undefined;
  const reason = read?.status === "unavailable" ? view.reasons[read.reason] : live.isError ? "request refused" : null;
  if (accountListed && told === null && reason === null && (available?.fingerprints.length ?? 0) === 0) return null;
  return (
    <section aria-labelledby={`${balancer}-keys-heading`} className="grid gap-2 border-t border-border py-3">
      <h3 id={`${balancer}-keys-heading`} className="m-0 text-step-0 font-semibold">{view.title}</h3>
      {told === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{told}</p>}
      {pending ? <p role="status" className="m-0 text-step--1 text-ink-2">Adding</p> : null}
      {reason === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{reason}</p>}
      {available === undefined ? null
        : <KeyList balancer={balancer} fingerprints={available.fingerprints} accountListed={accountListed} onSubmit={submit} />}
    </section>
  );
}
