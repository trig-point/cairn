import {
  LOCAL_SIGN_IN_COMMAND, PERSON_CHECK_WEB_KEY_MISSING, PERSON_CHECK_NO_AUTHENTICATOR, PERSON_CHECK_KEY_SAVED_SAVE_CANCELLED, PERSON_CHECK_SETUP_MS, PERSON_CHECK_RECOVERY_FLAG, PERSON_CHECK_UNCHANGED,
  personCheckContent, requestPersonCheck, type PersonCheckAnswer, type PersonCheckReply,
} from "@cairn/contract";
import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { formatEastern } from "../../shared/easternTime.ts";
import { Button } from "../../shared/ui/button.tsx";

type Result = { kind: "passed"; proof?: string; notice?: string; enrolled?: boolean } | { kind: "cancelled"; notice: string };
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

async function enrollKey(request: { permit: string } | { action: "register-web-key" }, signal: AbortSignal, pending: (value: boolean) => void): Promise<string | undefined> {
  const reply = await requestPersonCheck(request, signal);
  const registration = question(reply);
  if (signal.aborted) return undefined;
  if (registration === undefined) return reply.message ?? ("permit" in request ? "Setup permit refused." : "Device key setup refused.");
  const proof = await credential(registration, true, signal);
  if (signal.aborted) return undefined;
  if (proof === undefined) return PERSON_CHECK_UNCHANGED;
  pending(true);
  const saved = await requestPersonCheck({ ...request, proof }, signal);
  if (saved.outcome === "verified" || saved.outcome === "refused") pending(false);
  return saved.outcome === "verified" ? undefined : saved.message ?? "Device key setup refused.";
}

function ConfirmPerson({ text, first, start, finish }: Readonly<{
  text: string; first: PersonCheckReply; start: () => Promise<PersonCheckReply>; finish: (result: Result) => void;
}>) {
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const [reply, setReply] = useState(first);
  const [busy, setBusy] = useState(false);
  const [permit, setPermit] = useState("");
  const [error, setError] = useState<string>();
  const enrolled = useRef(false);
  const setupPending = useRef(false);
  const cancellationNotice = () => {
    if (enrolled.current) return PERSON_CHECK_KEY_SAVED_SAVE_CANCELLED;
    if (setupPending.current) return "Change cancelled. Device key setup may have finished.";
    return reply.message ?? PERSON_CHECK_UNCHANGED;
  };
  const cancel = () => {
    controller.current?.abort();
    finish({ kind: "cancelled", notice: cancellationNotice() });
  };

  const enroll = reply.outcome === "no-key";
  const webMissing = reply.outcome === "no-web-key";
  const unchecked = webMissing || reply.outcome === "no-authenticator";
  const missing = webMissing ? PERSON_CHECK_WEB_KEY_MISSING : PERSON_CHECK_NO_AUTHENTICATOR;
  const activatesAt = reply.pending?.activatesAt;
  const notice = activatesAt === undefined ? missing : `A device key is waiting to take effect at ${formatEastern(new Date(activatesAt).toISOString())}.`;
  const assertion = question(reply);

  async function setUpKey(signal: AbortSignal) {
    const setup = enroll ? { permit: permit.trim() } : { action: "register-web-key" } as const;
    const refusal = await enrollKey(setup, signal, pending => { setupPending.current = pending; });
    if (signal.aborted) return;
    if (refusal !== undefined) { setError(refusal); return; }
    enrolled.current = true;
    setPermit("");
    const next = await start();
    if (signal.aborted) return;
    if (next.message === "Sign in again") finish({ kind: "cancelled", notice: next.message });
    else setReply(next);
  }

  async function verify() {
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setError(undefined);
    try {
      if (enroll || webMissing) {
        await setUpKey(abort.signal);
      } else if (assertion !== undefined) {
        const proof = await credential(assertion, false, abort.signal);
        if (abort.signal.aborted) return;
        if (proof === undefined) cancel();
        else finish({ kind: "passed", proof: JSON.stringify(proof), enrolled: enrolled.current });
      }
    } catch (cause) {
      console.warn("Could not confirm with the device key", cause);
      if (!abort.signal.aborted) cancel();
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) cancel(); }}>
      <Dialog.Overlay className="fixed inset-0 z-[60] bg-backdrop-strong" />
      <Dialog.Content aria-describedby={undefined} onCloseAutoFocus={event => event.preventDefault()}
        onInteractOutside={event => event.preventDefault()} onPointerDownOutside={event => event.preventDefault()}
        className="fixed left-1/2 top-1/2 z-[60] w-max max-w-sm -translate-x-1/2 -translate-y-1/2 space-y-3 rounded-lg bg-surface p-6 text-ink">
      <Dialog.Title>{text}</Dialog.Title>
      {enroll ? <>
        <p>Run <code>{LOCAL_SIGN_IN_COMMAND} {PERSON_CHECK_RECOVERY_FLAG}</code> on the host.</p>
        <p>After setup, close this dialog and try again.</p>
        <p>Already have a setup permit? Use it within {PERSON_CHECK_SETUP_MS / 60_000} minutes.</p>
        <label className="grid gap-1">Setup permit <input type="password" autoComplete="off" value={permit}
          className="rounded border border-border-strong bg-surface px-2 py-1" onChange={(event) => setPermit(event.currentTarget.value)} /></label>
      </> : null}
      {unchecked ? <p role="status">{enrolled.current && webMissing ? "Device key saved. " : ""}{notice}</p> : null}
      {!enroll && !unchecked && assertion === undefined ? <p role="status">{reply.message ?? PERSON_CHECK_UNCHANGED}</p> : null}
      {error === undefined ? null : <p role="alert">{error}</p>}
      <div className="flex gap-2">
        {unchecked ? <Button disabled={busy} onClick={() => finish({ kind: "passed", notice, enrolled: enrolled.current })}>Continue</Button> : null}
        {enroll || (webMissing && activatesAt === undefined) || assertion !== undefined ? <Button disabled={busy || (enroll && permit.trim() === "")}
          onClick={() => { void verify(); }}>{enroll || webMissing ? "Set up device key" : "Verify"}</Button> : null}
        <Button variant="outline" onClick={cancel}>Cancel</Button>
      </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function restoreFocusWhenEnabled(element: HTMLElement) {
  const observer = new MutationObserver(restore);
  function restore() {
    const focused = document.activeElement;
    if (focused === document.body && element.isConnected && element.matches(":disabled")) return;
    observer.disconnect();
    if (focused === document.body && element.isConnected) element.focus();
  }
  observer.observe(document.body, { attributes: true, attributeFilter: ["disabled"], childList: true, subtree: true });
  requestAnimationFrame(restore);
}

export async function confirmPerson(text: string, action: string, fields: object, restoreWhenEnabled = false, signal?: AbortSignal): Promise<Result> {
  const focused = document.activeElement;
  const restore = () => {
    if (restoreWhenEnabled && focused instanceof HTMLElement) restoreFocusWhenEnabled(focused);
  };
  try {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(personCheckContent(fields)));
    const content = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
    const start = () => requestPersonCheck({ action, content }, signal);
    const first = await start();
    if (signal?.aborted) return cancelled;
    if (first.message === "Sign in again") {
      restore();
      return { kind: "cancelled", notice: first.message };
    }
    if (first.outcome === "not-local") return { kind: "passed" };
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    return await new Promise<Result>(resolve => {
      let finished = false;
      const abort = () => finish(cancelled);
      function finish(result: Result) {
        if (finished) return;
        finished = true;
        signal?.removeEventListener("abort", abort);
        queueMicrotask(() => {
          root.unmount();
          container.remove();
          resolve(result);
          restore();
        });
      }
      signal?.addEventListener("abort", abort, { once: true });
      root.render(<ConfirmPerson text={text} first={first} start={start} finish={finish} />);
    });
  } catch (cause) {
    if (!signal?.aborted) console.warn("Could not load person confirmation", cause);
    return cancelled;
  }
}
