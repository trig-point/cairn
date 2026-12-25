import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import { PROVIDER_KEYS_REASON_TEXT as reasonText, providerKey, requestProviderKeys, type ProviderKeysResult } from "@cairn/contract";
import { Button } from "../../../shared/ui/button.tsx";
import { Input } from "../../../shared/ui/input.tsx";

const queryKey = ["settings", "provider-keys", "gemini"];

/** What a send came to. A lost reply reads as not confirmed: the page never infers "Added". */
function notice(result: ProviderKeysResult | undefined): string {
  if (result?.status === "added") return "Added";
  return result?.status === "unavailable" ? reasonText[result.reason] : "Not confirmed";
}

/** The gateway's Gemini keys by fingerprint, and a field that sends one. The key lives only in that field until then. */
export function GeminiKeys({ operator }: { readonly operator: boolean }): React.JSX.Element | null {
  const [told, setTold] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // Set at the call, so a second click before the page redraws sends nothing.
  const sending = useRef(false);
  const client = useQueryClient();
  const live = useQuery({
    queryKey,
    queryFn: ({ signal }) => requestProviderKeys({ balancer: "gemini", op: "list" }, signal),
    enabled: operator,
    retry: false,
    gcTime: 0,
    refetchInterval: 60_000,
  });
  // Sent without React Query, which would keep the key among its variables.
  const send = async (key: string) => {
    sending.current = true;
    setPending(true);
    setTold(null);
    try {
      let result: ProviderKeysResult | undefined;
      try {
        result = await requestProviderKeys({ balancer: "gemini", op: "add", key });
      } catch (error) {
        // A lost or unreadable reply leaves the result unset.
        if (!(error instanceof Error)) throw error;
      }
      setTold(notice(result));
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
    const value = new FormData(event.currentTarget).get("key");
    const key = typeof value === "string" ? value.trim() : "";
    event.currentTarget.reset();
    if (!providerKey.safeParse(key).success) return setTold("Not a valid key");
    void send(key);
  };
  const read = live.isError ? undefined : live.data;
  if (!operator || (read?.status === "unavailable" && read.reason === "not-configured")) return null;
  const available = read?.status === "available" && !pending ? read : undefined;
  const reason = read?.status === "unavailable" ? reasonText[read.reason] : live.isError ? "request refused" : null;
  return (
    <section aria-labelledby="gemini-keys-heading" className="grid gap-2 border-t border-border py-3">
      <h3 id="gemini-keys-heading" className="m-0 text-step-0 font-semibold">Gemini keys</h3>
      {told === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{told}</p>}
      {pending ? <p role="status" className="m-0 text-step--1 text-ink-2">Adding</p> : null}
      {reason === null ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{reason}</p>}
      {available === undefined ? null : (
        <>
          {available.fingerprints.length === 0 ? <p className="m-0 text-ink-2">No keys. Paste a Google API key to add one.</p> : (
            <ul aria-label="Gemini key fingerprints" className="m-0 grid list-none gap-1 p-0">
              {available.fingerprints.map((fingerprint) => <li key={fingerprint}><code className="break-all">{fingerprint}</code></li>)}
            </ul>
          )}
          <form className="flex flex-wrap gap-2" onSubmit={submit}>
            <Input type="password" name="key" aria-label="Google API key" autoComplete="new-password" required />
            <Button type="submit" variant="outline">Add key</Button>
          </form>
        </>
      )}
    </section>
  );
}
