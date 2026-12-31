import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useState } from "react";
import { PersonConfirmationCancelled } from "../../person-check/index.ts";
import { Button } from "../../../shared/ui/button.tsx";
import { RELOAD_BEFORE_SAVING, SAVE_UNCONFIRMED, saveOutcome, type SaveOutcomeErrors } from "../saveOutcome.ts";

/** The layout, editor and change handling that GitHub access and Linear access share. */
export const inputClass = "min-h-11 pointer-coarse:min-h-[44px] w-full border border-border-strong bg-bg px-2 text-ink";
const actionsClass = "flex flex-wrap gap-2";

/** Throws a refusal the section shows as it reads; any other failure is left to the caller. */
export async function throwKnownRefusal(response: Response, known: Readonly<{ has(error: string): boolean }>): Promise<void> {
  if (response.ok) return;
  const error = (await response.json().catch(() => null) as { error?: unknown } | null)?.error;
  if (typeof error === "string" && known.has(error)) throw new Error(error);
}

export function CredentialSection({ id, title, add, children }: {
  readonly id: string;
  readonly title: string;
  readonly add?: Readonly<{ label: string; disabled: boolean; onClick: () => void }> | undefined;
  readonly children: React.ReactNode;
}): React.JSX.Element {
  return (
    <section id={id} className="grid gap-4 border border-border-strong p-5 sm:p-7" aria-labelledby={`${id}-heading`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={`${id}-heading`} className="m-0 text-step-1 font-semibold">{title}</h2>
        {add === undefined ? null : <Button type="button" variant="outline" disabled={add.disabled} onClick={add.onClick}>{add.label}</Button>}
      </div>
      {children}
    </section>
  );
}

export function CredentialSignIn({ id, title, notice, children }: {
  readonly id: string; readonly title: string; readonly notice: string; readonly children?: React.ReactNode;
}): React.JSX.Element {
  return <CredentialSection id={id} title={title}><p className="m-0 text-ink-2">{notice}</p>{children}</CredentialSection>;
}

/** One saved change at a time; a success replaces the listing with the reply and closes the editor and removal. */
export function useCredentialChanges<View, Editing, Removing>({ queryKey, known, fallback, reload, outcomes }: Readonly<{
  queryKey: QueryKey; known: Readonly<{ has(error: string): boolean }>; fallback: string; reload: string; outcomes?: SaveOutcomeErrors | undefined;
}>) {
  const queryClient = useQueryClient();
  const [editor, setEditor] = useState<Editing>();
  const [removing, setRemoving] = useState<Removing>();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string>();

  async function save(removal: boolean, send: () => Promise<View>): Promise<void> {
    if (pending) return;
    setPending(true);
    setNotice(undefined);
    try {
      const saved = await send();
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, saved);
      setEditor(undefined);
      setRemoving(undefined);
      setNotice(removal ? "Removed" : "Saved");
    } catch (error) {
      const text = error instanceof Error ? error.message : "";
      const message = (outcomes === undefined ? undefined : saveOutcome(text, outcomes)) ?? (error instanceof PersonConfirmationCancelled || known.has(text) ? text : fallback);
      setNotice(message);
      if (message === reload || message === SAVE_UNCONFIRMED) { setEditor(undefined); setRemoving(undefined); }
    } finally {
      setPending(false);
    }
  }

  /** An unconfirmed save keeps its notice and the lock on every action until a refetch succeeds. */
  async function reloadListing(refetch: () => Promise<Readonly<{ isSuccess: boolean }>>): Promise<void> {
    if ((await refetch()).isSuccess) setNotice(current => current === notice ? undefined : current);
  }

  return { editor, setEditor, removing, setRemoving, pending, locked: pending || notice === SAVE_UNCONFIRMED, notice, setNotice, save, reloadListing };
}

export function RowActions({ confirming, pending, replaceLabel, onReplace, onRemove, onConfirm, onCancel }: Readonly<{
  confirming: boolean; pending: boolean; replaceLabel: string;
  onReplace?: (() => void) | undefined; onRemove: () => void; onConfirm: () => void; onCancel: () => void;
}>): React.JSX.Element {
  return (
    <div className={actionsClass}>
      {confirming ? (
        <>
          <Button type="button" variant="outline" disabled={pending} onClick={onConfirm}>Confirm removal</Button>
          <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>Cancel</Button>
        </>
      ) : (
        <>
          {onReplace === undefined ? null : <Button type="button" variant="outline" disabled={pending} onClick={onReplace}>{replaceLabel}</Button>}
          <Button type="button" variant="outline" disabled={pending} onClick={onRemove}>Remove</Button>
        </>
      )}
    </div>
  );
}

export function EditorButtons({ pending, onCancel }: { readonly pending: boolean; readonly onCancel: () => void }): React.JSX.Element {
  return (
    <div className={actionsClass}>
      <Button type="submit" disabled={pending}>Save</Button>
      <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>Cancel</Button>
    </div>
  );
}

/** The notice line, with Reload after anything but a save or a removal. */
export function ChangeNotice({ notice, listNotice, pending, onReload }: { readonly notice: string | undefined; readonly listNotice?: string | undefined; readonly pending: boolean; readonly onReload: () => void }): React.JSX.Element | null {
  if (notice === undefined && listNotice === undefined) return null;
  return (
    <>
      {notice === undefined ? null : <NoticeLine text={notice} />}
      {listNotice === undefined || listNotice === notice ? null : <NoticeLine text={listNotice} />}
      {notice === SAVE_UNCONFIRMED ? <p className="m-0 text-step--1 text-ink-2">{RELOAD_BEFORE_SAVING}</p> : null}
      {listNotice === undefined && (notice === "Saved" || notice === "Removed") ? null : (
        <Button type="button" variant="outline" className="w-fit" disabled={pending} onClick={onReload}>Reload</Button>
      )}
    </>
  );
}

function NoticeLine({ text }: { readonly text: string }): React.JSX.Element {
  return <p className="m-0 min-w-0 break-words text-step--1 text-ink-2" role="status">{text}</p>;
}
