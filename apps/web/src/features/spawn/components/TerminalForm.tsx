import { useEffect, useMemo, useState, type FormEvent } from "react";

import type { FleetSnapshot, MachineFeed } from "../../../shared/fleet/model.js";
import { useTerminalClient } from "../../../shared/fleet/terminals.ts";
import { machineSupportsDirectoryListing, missingDirectoryCapability } from "../capabilities.js";
import { listSpawnMachineOptions } from "../state.js";
import { createTerminalAttempt, type TerminalDraft } from "../terminalAttempt.ts";
import { WorkingDirectoryPicker } from "./WorkingDirectoryPicker.js";

export interface TerminalFormProps {
  readonly snapshot: FleetSnapshot;
  readonly initialDraft?: Partial<TerminalDraft>;
}

/** A machine that has listed no action yet has not said whether it takes terminals. */
function needsUpdate(feed: MachineFeed | undefined): boolean {
  return feed?.feed === "live" && (feed.actionCapabilities?.length ?? 0) > 0 && feed.terminals !== true;
}

const inputClass = "border border-border-strong bg-bg px-3 py-2 text-ink outline-accent";
const labelClass = "grid grid-cols-[minmax(0,1fr)] gap-2 text-step--1 text-ink-2";

export function TerminalForm({ snapshot, initialDraft }: TerminalFormProps): React.JSX.Element {
  const client = useTerminalClient();
  const attempt = useMemo(() => client === undefined ? undefined : createTerminalAttempt(client), [client]);
  const [draft, setDraft] = useState<TerminalDraft>({ nodeId: "", workingDirectory: "", label: "", ...initialDraft });
  const [status, setStatus] = useState<"idle" | "opening" | "opened" | Readonly<{ problem: string }>>("idle");
  const machines = useMemo(() => listSpawnMachineOptions(snapshot), [snapshot]);
  const feed = machines.find((option) => option.machine === draft.nodeId)?.feed;
  const opening = status === "opening";
  const ready = feed?.feed === "live" && feed.terminals === true;

  useEffect(() => attempt?.watch((label) => {
    setDraft((current) => current.label.trim() === label ? { ...current, label: "" } : current);
    setStatus("opened");
  }), [attempt]);

  const update = (fields: Partial<TerminalDraft>): void => {
    setDraft((current) => ({ ...current, ...fields }));
    setStatus("idle");
  };
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (attempt === undefined || !ready || opening) return;
    setStatus("opening");
    const problem = await attempt.open(draft);
    if (problem === null) setDraft((current) => ({ ...current, label: "" }));
    setStatus(problem === null ? "opened" : { problem });
  };

  return (
    <section className="mx-auto grid w-full max-w-xl gap-5 p-5" aria-label="Open terminal">
      <h1 className="m-0 text-step-3 font-semibold tracking-tight text-ink">Open a terminal</h1>
      {status === "opened" ? <p className="m-0 text-step--1 text-ok" role="status">Terminal opened</p> : null}
      {typeof status === "object" ? <p className="m-0 text-step--1 text-caution" role="alert">{status.problem}</p> : null}
      <form className="grid grid-cols-[minmax(0,1fr)] gap-4" onSubmit={(event) => void submit(event)}>
        <label className={labelClass}>
          machine
          <select className={inputClass} value={draft.nodeId} disabled={opening}
            onChange={(event) => update({ nodeId: event.currentTarget.value, workingDirectory: "" })}>
            <option value="">select a machine</option>
            {machines.map((option) => (
              <option key={option.machine} value={option.machine} disabled={option.feed?.feed !== "live"}>
                {option.feed?.machineName ?? option.machine}{option.feed?.feed === "live" ? "" : ` (${option.statusText})`}
              </option>
            ))}
          </select>
          {needsUpdate(feed) ? <span className="text-caution" role="status">Update Cairn on {feed?.machineName ?? feed?.machine}</span> : null}
        </label>
        <WorkingDirectoryPicker
          machine={draft.nodeId}
          value={draft.workingDirectory}
          disabled={opening}
          canBrowse={machineSupportsDirectoryListing(feed)}
          unavailableReason={draft.nodeId === "" ? null : missingDirectoryCapability(feed)}
          onChange={(workingDirectory) => update({ workingDirectory })}
          error={null}
          fieldId="terminal-folder"
        />
        <label className={labelClass}>
          label (optional)
          <input className={inputClass} value={draft.label} maxLength={120} disabled={opening}
            onChange={(event) => update({ label: event.currentTarget.value })} />
        </label>
        <button className="button-primary justify-self-start disabled:opacity-50" type="submit"
          disabled={!ready || opening || draft.workingDirectory.trim() === ""}>
          {opening ? "Opening" : "Open terminal"}
        </button>
      </form>
    </section>
  );
}
