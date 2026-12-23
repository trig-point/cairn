import { useRef, useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { repositoryOnboardingStartSchema, startRepositoryOnboarding, type RepositoryOnboardingStart } from "@cairn/contract";

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../shared/ui/dialog.tsx";
import { useFleetSnapshot } from "../fleet/index.ts";
import {
  availableAgentKinds, bypassAvailability, BypassConfirmation, BypassField, effortOptionsForKind, emptySpawnDraft, listSpawnMachineOptions,
  machineSupportsDirectoryListing, missingDirectoryCapability, ModelAndEffortFields, spawnSubmitStep, updateSpawnDraft, WorkingDirectoryPicker,
  type SpawnDraft, type SpawnDraftField,
} from "../spawn/index.tsx";

/** A lane that drafts a map works alone, so it starts without permission prompts where the machine allows that. */
const ONBOARDING_BYPASS_DEFAULT = true;

const ONBOARDING_KINDS = repositoryOnboardingStartSchema.shape.kind.options;

const LABEL = "grid grid-cols-[minmax(0,1fr)] gap-2 text-step--1 text-ink-2";
const SELECT = "border border-border-strong bg-bg px-3 py-2 text-ink outline-accent";

const focusCancel = (confirmation: HTMLDivElement | null) => { confirmation?.querySelector<HTMLButtonElement>("button:last-of-type")?.focus(); };

/** Asks for what one onboarding start needs. Only the host's own line, or its silence, keeps the dialog open after a send. */
export function OnboardDialog({ repository, accessToken, opener, onSettled, onClose }: {
  readonly repository: string;
  readonly accessToken: string | undefined;
  readonly opener: HTMLElement;
  readonly onSettled: () => void;
  readonly onClose: () => void;
}): React.JSX.Element {
  const fleet = useFleetSnapshot().data;
  const machines = fleet === undefined ? [] : listSpawnMachineOptions(fleet);
  const [draft, setDraft] = useState<SpawnDraft>({ ...emptySpawnDraft, bypass: ONBOARDING_BYPASS_DEFAULT });
  const [confirming, setConfirming] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const start = useMutation({
    mutationFn: (asked: RepositoryOnboardingStart) => startRepositoryOnboarding({ start: asked, accessToken }),
    // Offline it must fail now: a paused start would go out by itself once the browser is back online.
    networkMode: "always",
    onSettled,
  });

  const machine = machines.find((option) => option.machine === draft.machine);
  const feed = machine?.feed;
  const kinds = ONBOARDING_KINDS.filter((kind) => availableAgentKinds(feed).includes(kind));
  const kind = kinds.find((offered) => offered === draft.kind) ?? kinds[0];
  const effort = effortOptionsForKind(kind ?? "").find((level) => level === draft.effort);
  const availability = bypassAvailability(feed);
  const bypass = draft.bypass === true && availability.available;
  const folder = draft.workingDirectory.trim();
  const ready = machine?.disabled === false && kind !== undefined && folder !== "" && !start.isPending;
  const asksFirst = confirming && ready && bypass;
  const locked = start.isPending || asksFirst;

  const update = (field: SpawnDraftField, value: string): void => {
    // The spawn form drops the choice with the machine; here it holds for every machine that allows it.
    setDraft((current) => ({ ...updateSpawnDraft(current, field, value), bypass: current.bypass === true }));
  };
  const send = (): void => {
    setConfirming(false);
    if (!ready) return;
    const model = draft.model.trim();
    start.mutate({
      repository, machine: draft.machine, folder, kind,
      ...(model === "" ? {} : { model }), ...(effort === undefined ? {} : { effort }), ...(bypass ? { permissionMode: "bypass" } : {}),
    }, { onSuccess: (answer) => { if (answer.kind === "answered") onClose(); } });
  };
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!ready || asksFirst) return;
    if (spawnSubmitStep({ ...draft, bypass }, false) === "confirm") setConfirming(true);
    else send();
  };
  // Escape closes only what lies on top: the confirmation, then the open folder list, then the dialog.
  const escape = (event: KeyboardEvent): void => {
    if (asksFirst) setConfirming(false);
    else if (form.current?.querySelector('[aria-label="Choose working directory"]') == null) return;
    event.preventDefault();
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto"
        onEscapeKeyDown={escape}
        onInteractOutside={(event) => { event.preventDefault(); }}
        onCloseAutoFocus={(event) => { event.preventDefault(); opener.focus(); }}
      >
        <DialogTitle>Onboard</DialogTitle>
        <DialogDescription className="break-words">{repository}</DialogDescription>
        <form ref={form} className="grid grid-cols-[minmax(0,1fr)] gap-4" onSubmit={submit} aria-busy={start.isPending}>
          <fieldset className="contents" disabled={locked}>
            <label className={LABEL}>
              machine
              <select className={SELECT} value={draft.machine} onChange={(event) => { update("machine", event.currentTarget.value); }}>
                <option value="">select a machine</option>
                {machines.map((option) => (
                  <option key={option.machine} value={option.machine} disabled={option.disabled}>
                    {option.feed?.machineName ?? option.machine}{option.disabled ? ` (${option.statusText})` : ""}
                  </option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1">
              <WorkingDirectoryPicker
                key={draft.machine}
                machine={draft.machine}
                value={draft.workingDirectory}
                disabled={locked}
                canBrowse={machineSupportsDirectoryListing(feed)}
                unavailableReason={missingDirectoryCapability(feed)}
                onChange={(value) => { update("workingDirectory", value); }}
                error={null}
                fieldId="onboarding-folder"
              />
              <span className="break-words text-step--1 text-ink-3">A checkout of {repository} on this machine</span>
            </div>
            <label className={LABEL}>
              agent type
              <select className={SELECT} value={kind ?? ""} disabled={kinds.length === 0} onChange={(event) => { update("kind", event.currentTarget.value); }}>
                {kinds.length === 0 ? <option value="">{machine === undefined ? "choose a machine first" : "none installed"}</option> : null}
                {kinds.map((offered) => <option key={offered} value={offered}>{offered}</option>)}
              </select>
            </label>
            <ModelAndEffortFields kind={kind ?? ""} draft={{ model: draft.model, effort: effort ?? "" }} machineFeed={feed} disabled={locked} onChange={update} />
            <BypassField checked={bypass} availability={availability} isPending={locked} refusal={null} onChange={(checked) => { setDraft((current) => ({ ...current, bypass: checked })); }} />
          </fieldset>
          {start.data?.kind === "refused" ? <p className="m-0 text-caution" role="alert">{start.data.line}</p> : null}
          {start.data?.kind === "lost" ? <p className="m-0 text-caution" role="alert">No answer. The lane may have started.</p> : null}
          {asksFirst ? (
            <div ref={focusCancel}>
              <BypassConfirmation draft={{ name: "a lane", machine: feed?.machineName ?? draft.machine }} onConfirm={send} onCancel={() => { setConfirming(false); }} />
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <button className="button-primary disabled:opacity-50" type="submit" disabled={!ready}>{start.isPending ? "Starting" : "Start lane"}</button>
              <button className="button-quiet" type="button" onClick={onClose}>Cancel</button>
            </div>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
