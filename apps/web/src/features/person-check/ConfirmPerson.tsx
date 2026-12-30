import {
  LOCAL_SIGN_IN_COMMAND, PERSON_CHECK_NO_AUTHENTICATOR, PERSON_CHECK_RECOVERY_FLAG, PERSON_CHECK_UNCHANGED,
  personCheckContent, requestPersonCheck, type PersonCheckAnswer, type PersonCheckReply,
} from "@cairn/contract";
import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../shared/ui/button.tsx";

type Result = { kind: "passed"; proof?: string; notice?: string } | { kind: "cancelled"; notice: string };
type Question = { id: string; options: object };
const cancelled: Result = { kind: "cancelled", notice: PERSON_CHECK_UNCHANGED };

function question(reply: PersonCheckReply): Question | undefined {
  return reply.outcome === "challenge" && typeof reply.id === "string" && typeof reply.options === "object" && reply.options !== null
    ? { id: reply.id, options: reply.options } : undefined;
}

async function credential(prompt: Question, enroll: boolean, signal: AbortSignal): Promise<PersonCheckAnswer | undefined> {
  const result = enroll
    ? await navigator.credentials.create({ signal, publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(prompt.options as PublicKeyCredentialCreationOptionsJSON) })
    : await navigator.credentials.get({ signal, publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(prompt.options as PublicKeyCredentialRequestOptionsJSON) });
  return result instanceof PublicKeyCredential ? { id: prompt.id, response: result.toJSON() as object } : undefined;
}

async function enrollKey(permit: string, signal: AbortSignal): Promise<string | undefined> {
  const registration = question(await requestPersonCheck({ permit }));
  if (signal.aborted) return undefined;
  if (registration === undefined) return "Setup permit refused.";
  const proof = await credential(registration, true, signal);
  if (signal.aborted) return undefined;
  if (proof === undefined) return PERSON_CHECK_UNCHANGED;
  const saved = await requestPersonCheck({ permit, proof });
  return saved.outcome === "verified" ? undefined : "Device key setup refused.";
}

function ConfirmPerson({ text, first, start, finish }: Readonly<{
  text: string; first: PersonCheckReply; start: () => Promise<PersonCheckReply>; finish: (result: Result) => void;
}>) {
  const dialog = useRef<HTMLDialogElement>(null);
  const controller = useRef<AbortController | null>(null);
  const [reply, setReply] = useState(first);
  const [busy, setBusy] = useState(false);
  const [permit, setPermit] = useState("");
  const [error, setError] = useState<string>();

  useEffect(() => {
    const panel = dialog.current;
    panel?.showModal();
    return () => { controller.current?.abort(); panel?.close(); };
  }, []);

  const enroll = reply.outcome === "no-key";
  const unchecked = reply.outcome === "no-authenticator";
  const assertion = question(reply);

  async function verify() {
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setError(undefined);
    try {
      if (enroll) {
        const refusal = await enrollKey(permit, abort.signal);
        if (abort.signal.aborted) return;
        if (refusal !== undefined) { setError(refusal); return; }
        setPermit("");
        setReply(await start());
      } else if (assertion !== undefined) {
        const proof = await credential(assertion, false, abort.signal);
        if (!abort.signal.aborted) finish(proof === undefined ? cancelled : { kind: "passed", proof: JSON.stringify(proof) });
      }
    } catch (cause) {
      console.warn("Could not confirm with the device key", cause);
      if (!abort.signal.aborted) finish(cancelled);
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} aria-label={text} onCancel={(event) => { event.preventDefault(); finish(cancelled); }}
      className="m-auto max-w-sm space-y-3 rounded-lg bg-surface p-6 text-ink backdrop:bg-black/60">
      <p>{text}</p>
      {enroll ? <>
        <p>Use the setup permit from installation or run <code>{LOCAL_SIGN_IN_COMMAND} {PERSON_CHECK_RECOVERY_FLAG}</code>.</p>
        <label className="grid gap-1">Setup permit <input type="password" autoComplete="off" value={permit}
          className="rounded border border-border-strong bg-surface px-2 py-1" onChange={(event) => setPermit(event.currentTarget.value)} /></label>
      </> : null}
      {unchecked ? <p>{PERSON_CHECK_NO_AUTHENTICATOR}</p> : null}
      {!enroll && !unchecked && assertion === undefined ? <p role="status">{PERSON_CHECK_UNCHANGED}</p> : null}
      {error === undefined ? null : <p role="alert">{error}</p>}
      <div className="flex gap-2">
        {unchecked ? <Button onClick={() => finish({ kind: "passed", notice: PERSON_CHECK_NO_AUTHENTICATOR })}>Continue</Button> : null}
        {enroll || assertion !== undefined ? <Button disabled={busy || (enroll && permit.trim() === "")}
          onClick={() => { void verify(); }}>{enroll ? "Set up device key" : "Verify"}</Button> : null}
        <Button variant="outline" onClick={() => finish(cancelled)}>Cancel</Button>
      </div>
    </dialog>
  );
}

export async function confirmPerson(text: string, action: string, fields: object): Promise<Result> {
  try {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(personCheckContent(fields)));
    const content = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
    const start = () => requestPersonCheck({ action, content });
    const first = await start();
    if (first.outcome === "not-local") return { kind: "passed" };
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    return await new Promise<Result>(resolve => {
      let finished = false;
      root.render(<ConfirmPerson text={text} first={first} start={start} finish={result => {
        if (finished) return;
        finished = true;
        resolve(result);
        queueMicrotask(() => { root.unmount(); container.remove(); });
      }} />);
    });
  } catch (cause) {
    console.warn("Could not load person confirmation", cause);
    return cancelled;
  }
}
