import { createContext, useContext, useEffect, useRef, useState } from "react";

import { useOptionalAuth } from "../../../app/auth.ts";
import { NeedsWebAddress } from "../../../shared/components/NeedsWebAddress.tsx";
import { PinnedMarker } from "../../../shared/components/PinnedMarker.tsx";
import { DriftMarker } from "../../../shared/components/DriftMarker.tsx";
import { UpdateCairn } from "../../../shared/components/UpdateCairn.tsx";
import type { SaveMachineName } from "../../../shared/fleet/model.ts";
import type { HarnessView } from "../../../shared/fleet/harness.ts";
import {
  defaultsSourceLabel,
  fleetDefaultRows,
  groupByRole,
  machineSettingRows,
  machineStateLabels,
  machineValuesKnown,
  pinnedCountLabel,
  type FleetDefaultRow,
  type FleetSettingsMachine,
  type FleetSettingsView,
  type MachineSettingRow,
} from "./model.ts";
import { Input } from "../../../shared/ui/input.tsx";
import "./FleetSettingsSection.css";

export const MachineNameSaveContext = createContext<SaveMachineName | undefined>(undefined);

const NOT_KNOWN_LABEL = "Not known";
const buttonClassName = "fleet-settings__action";
const cautionButtonClassName = "fleet-settings__action fleet-settings__action--caution";

export interface FleetSettingsSectionProps {
  readonly view: FleetSettingsView;
  /** The machine shown first; falls back to the fleet defaults when absent or null. */
  readonly initialScope?: string | null;
  readonly onScopeChange?: ((machineLabel: string | null) => void) | undefined;
}

function StateLabel({ text }: { readonly text: string }): React.JSX.Element {
  return (
    <span className="border border-caution px-2 py-0.5 text-step--1 text-caution">{text}</span>
  );
}

function SettingValue({ value }: { readonly value: string | null }): React.JSX.Element {
  return value === null
    ? <span className="text-step--1 text-ink-3">{NOT_KNOWN_LABEL}</span>
    : <span className="break-all font-mono text-step--1 text-ink">{value}</span>;
}

interface ValueEditorProps {
  readonly label: string;
  readonly initialValue: string;
  readonly onSave: (value: string) => void;
  readonly onCancel: () => void;
}

function ValueEditor({ label, initialValue, onSave, onCancel }: ValueEditorProps): React.JSX.Element {
  const [draft, setDraft] = useState(initialValue);
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(draft.trim());
      }}
    >
      <input
        aria-label={label}
        className="min-h-9 min-w-0 flex-1 border border-border-strong bg-bg px-2 font-mono text-step--1 text-ink pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <button className={buttonClassName} disabled={draft.trim() === ""} type="submit">Save</button>
      <button className={buttonClassName} type="button" onClick={onCancel}>Cancel</button>
    </form>
  );
}

interface EditableActionProps {
  readonly buttonLabel: string;
  readonly editorLabel: string;
  readonly initialValue: string | null;
  readonly onSave: ((value: string) => void) | undefined;
}

/** A button that opens an inline editor; without a handler it stays in place, disabled. */
function EditableAction({
  buttonLabel,
  editorLabel,
  initialValue,
  onSave,
}: EditableActionProps): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  if (editing && onSave !== undefined) {
    return (
      <ValueEditor
        initialValue={initialValue ?? ""}
        label={editorLabel}
        onCancel={() => setEditing(false)}
        onSave={(value) => {
          onSave(value);
          setEditing(false);
        }}
      />
    );
  }
  return (
    <button
      aria-label={editorLabel}
      className={buttonClassName}
      disabled={onSave === undefined}
      type="button"
      onClick={() => setEditing(true)}
    >
      {buttonLabel}
    </button>
  );
}

interface PinnedBadgeProps {
  readonly machines: readonly string[];
  readonly onSelectMachine: (machine: string) => void;
}

function PinnedBadge({ machines, onSelectMachine }: PinnedBadgeProps): React.JSX.Element {
  return (
    <details className="relative">
      <summary
        className="inline-flex cursor-pointer list-none items-center gap-1 border border-accent px-2 py-0.5 text-step--1 text-accent"
        title={machines.join(", ")}
      >
        <PinnedMarker />
        {pinnedCountLabel(machines.length)}
      </summary>
      <ul className="m-0 mt-1 grid list-none gap-1 p-0">
        {machines.map((machine) => (
          <li key={machine}>
            <button
              className="fleet-settings__machine-link"
              type="button"
              onClick={() => onSelectMachine(machine)}
            >
              {machine}
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}

function RoleGroups<Row extends { readonly key: string }>({
  rows,
  renderRow,
}: {
  readonly rows: readonly Row[];
  readonly renderRow: (row: Row) => React.JSX.Element;
}): React.JSX.Element {
  return (
    <div className="grid gap-5">
      {groupByRole(rows, (row) => row.key).map((group) => (
        <div className="grid gap-1" key={group.label}>
          <h4 className="m-0 text-step--1 font-semibold text-ink-2">{group.label}</h4>
          <ul className="m-0 grid list-none p-0">
            {group.entries.map(renderRow)}
          </ul>
        </div>
      ))}
    </div>
  );
}

const rowClassName = "grid items-start gap-3 border-t border-border py-3 sm:grid-cols-[minmax(0,1fr)_auto]";

function SettingKey({ settingKey }: { readonly settingKey: string }): React.JSX.Element {
  return <span className="break-all font-mono text-step--1 text-ink-2">{settingKey}</span>;
}

interface FleetDefaultsScopeProps {
  readonly view: FleetSettingsView;
  readonly onSelectMachine: (machine: string) => void;
}

function FleetDefaultsScope({ view, onSelectMachine }: FleetDefaultsScopeProps): React.JSX.Element {
  const rows = fleetDefaultRows(view);
  if (rows.length === 0) {
    return <p className="m-0 text-step--1 text-ink-3">No settings</p>;
  }
  const onEditDefault = view.actions.onEditDefault;
  return (
    <RoleGroups
      rows={rows}
      renderRow={(row: FleetDefaultRow) => (
        <li className={rowClassName} data-setting-key={row.key} key={row.key}>
          <div className="grid min-w-0 gap-1">
            <SettingKey settingKey={row.key} />
            <SettingValue value={row.value} />
          </div>
          <div className="flex flex-wrap items-start gap-2">
            {row.pinnedBy.length === 0
              ? null
              : <PinnedBadge machines={row.pinnedBy} onSelectMachine={onSelectMachine} />}
            <EditableAction
              buttonLabel="Edit"
              editorLabel={`Default for ${row.key}`}
              initialValue={row.value}
              onSave={onEditDefault === undefined ? undefined : (value) => onEditDefault(row.key, value)}
            />
          </div>
        </li>
      )}
    />
  );
}

interface MachineScopeProps {
  readonly view: FleetSettingsView;
  readonly machine: FleetSettingsMachine;
}

function ResetMachine({ view, machine }: MachineScopeProps): React.JSX.Element {
  const [confirming, setConfirming] = useState(false);
  const onResetMachine = view.actions.onResetMachine;
  if (confirming && onResetMachine !== undefined) {
    return (
      <div className="flex flex-wrap gap-2" role="group" aria-label="Confirm reset">
        <button
          className={cautionButtonClassName}
          type="button"
          onClick={() => {
            onResetMachine(machine.machine);
            setConfirming(false);
          }}
        >
          Reset {pinnedCountLabel(machine.pins.length)}
        </button>
        <button className={buttonClassName} type="button" onClick={() => setConfirming(false)}>
          Cancel
        </button>
      </div>
    );
  }
  return (
    <button
      className={buttonClassName}
      disabled={onResetMachine === undefined || machine.pins.length === 0 || !machineValuesKnown(machine.settings)}
      type="button"
      onClick={() => setConfirming(true)}
    >
      Reset machine to defaults
    </button>
  );
}

function MachineSettingItem({
  view,
  machine,
  row,
}: MachineScopeProps & { readonly row: MachineSettingRow }): React.JSX.Element {
  const { onPin, onResetKey } = view.actions;
  const pinned = row.state === "pinned";
  const onSave = onPin === undefined || row.state === "unknown"
    ? undefined
    : (value: string) => onPin(machine.machine, row.key, value);
  return (
    <li className={rowClassName} data-row-state={row.state} data-setting-key={row.key}>
      <div className="grid min-w-0 gap-1">
        <SettingKey settingKey={row.key} />
        <SettingValue value={row.effective} />
        {pinned
          ? (
            <span className="flex flex-wrap items-center gap-2 text-step--1">
              <span className="inline-flex items-center gap-1 text-accent"><PinnedMarker />Pinned</span>
              <span className="text-ink-3">Default</span>
              <SettingValue value={row.default} />
            </span>
          )
          : null}
        {row.state === "default" ? <span className="text-step--1 text-ink-3">Default</span> : null}
      </div>
      <div className="flex flex-wrap items-start gap-2">
        <EditableAction
          buttonLabel={pinned ? "Edit" : "Pin"}
          editorLabel={`Pin ${row.key} on ${machine.machine}`}
          initialValue={row.effective}
          onSave={onSave}
        />
        {pinned
          ? (
            <button
              aria-label={`Reset ${row.key} on ${machine.machine}`}
              className={buttonClassName}
              disabled={onResetKey === undefined}
              type="button"
              onClick={() => onResetKey?.(machine.machine, row.key)}
            >
              Reset
            </button>
          )
          : null}
      </div>
    </li>
  );
}

function HarnessVersions({ harness }: { readonly harness: HarnessView }): React.JSX.Element {
  return (
    <section aria-labelledby="fleet-settings-versions-heading" className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-step-0 font-semibold" id="fleet-settings-versions-heading">Versions</h3>
        {harness.stale ? <StateLabel text="Stale" /> : null}
      </div>
      <div className="grid gap-1 text-step--1 text-ink-3">
        <p className="m-0">Pane readings use the default pane in the spawn root.</p>
        <p className="m-0">Each lane’s launch check confirms its CLI.</p>
      </div>
      <ul className="m-0 grid list-none gap-2 p-0" data-harness-versions="">
        {harness.rows.map((row) => (
          <li className="grid gap-1 border-t border-border pt-2" key={row.label}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-step--1 text-ink-2">{row.label}</span>
              {row.stateLabel === null || row.state === "current"
                ? (row.stateLabel === null ? null : <span className="text-step--1 text-ink-3">{row.stateLabel}</span>)
                : <StateLabel text={row.stateLabel} />}
            </div>
            <span className="break-all font-mono text-step--1 text-ink">{row.value}</span>
            {row.cli === undefined ? null : (
              <div className="grid gap-1 text-step--1 text-ink-3">
                <span>{row.cli.source}</span>
                {row.cli.path === undefined ? null : <span className="break-all font-mono">{row.cli.path}</span>}
                <span>{row.cli.alternatesLabel}</span>
                {row.cli.alternates.length === 0 ? null : (
                  <ul className="m-0 grid list-none gap-1 p-0">
                    {row.cli.alternates.map((copy) => (
                      <li className="flex flex-wrap gap-x-2" key={copy.path}>
                        <span className="break-all font-mono">{copy.path}</span>
                        <span>{copy.version}</span>
                        <span>{copy.origin}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function MachineScope({ view, machine }: MachineScopeProps): React.JSX.Element {
  const rows = machineSettingRows(view, machine);
  const labels = machineStateLabels(machine.settings);
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-step-0 text-ink">{machine.machine}</span>
          {machine.pins.length === 0
            ? null
            : <span className="text-step--1 text-ink-2">{pinnedCountLabel(machine.pins.length)}</span>}
          {labels.map((label) => <StateLabel key={label} text={label} />)}
          {machine.harness.drifted ? <DriftMarker headline={machine.harness.headline} summary={machine.harness.summary} /> : null}
          <UpdateCairn machine={machine.update} />
        </div>
        <ResetMachine machine={machine} view={view} />
      </div>
      {rows.length === 0
        ? <p className="m-0 text-step--1 text-ink-3">No settings</p>
        : (
          <RoleGroups
            rows={rows}
            renderRow={(row: MachineSettingRow) => (
              <MachineSettingItem key={row.key} machine={machine} row={row} view={view} />
            )}
          />
        )}
      <HarnessVersions harness={machine.harness} />
    </div>
  );
}

function MachineNameForm({ machine, saveName }: {
  readonly machine: FleetSettingsMachine;
  readonly saveName: SaveMachineName;
}): React.JSX.Element {
  const publishedName = machine.machineName ?? "";
  const [lastPublishedName, setLastPublishedName] = useState(publishedName);
  const [draft, setDraft] = useState(publishedName);
  const [submittedName, setSubmittedName] = useState<string>();
  const [clearSucceeded, setClearSucceeded] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const submission = useRef(0);
  if (clearSucceeded) {
    setClearSucceeded(false);
    if (draft.trim() === "") setDraft(publishedName);
  }
  if (publishedName !== lastPublishedName) {
    setLastPublishedName(publishedName);
    if (draft.trim() === publishedName || (submittedName === undefined && draft.trim() === lastPublishedName)) {
      setDraft(publishedName);
    }
    if (submittedName !== "" && publishedName === submittedName) setSubmittedName(undefined);
  }

  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
      event.preventDefault();
      const request = ++submission.current;
      const name = draft.trim();
      setSaveFailed(false);
      setSubmittedName(name !== "" && name === publishedName ? undefined : name);
      saveName(machine.machine, draft, saved => {
        if (submission.current !== request) return;
        setSubmittedName(undefined);
        setClearSucceeded(saved && name === "");
        setSaveFailed(!saved);
      });
    }}>
      <label className="grid gap-1">
        Display name
        <Input name="name" value={draft} onChange={event => setDraft(event.currentTarget.value)}
          placeholder={machine.machine} maxLength={64} />
      </label>
      <button className={buttonClassName} type="submit">Save</button>
      {saveFailed ? <span className="text-step--1 text-caution" role="alert">Name not saved</span> : null}
    </form>
  );
}

export function FleetSettingsSection({
  view,
  initialScope = null,
  onScopeChange,
}: FleetSettingsSectionProps): React.JSX.Element {
  const auth = useOptionalAuth();
  const saveName = useContext(MachineNameSaveContext);
  const [scope, setScope] = useState<string | null>(initialScope);
  const selectedMachine = view.machines.find((machine) => machine.machine === scope) ?? null;
  const selectedLabel = selectedMachine === null ? null : (selectedMachine.machineName ?? selectedMachine.machine);
  useEffect(() => { onScopeChange?.(selectedLabel); }, [onScopeChange, selectedLabel]);
  const selectScope = (next: string | null): void => {
    setScope(next);
    const machine = view.machines.find((entry) => entry.machine === next);
    onScopeChange?.(machine === undefined ? null : (machine.machineName ?? machine.machine));
  };
  const sourceLabel = defaultsSourceLabel(view.defaultsSource);
  const scopeOptions = [
    { value: null, label: "Fleet defaults", pinned: false },
    ...view.machines.map((machine) => ({
      value: machine.machine,
      label: machine.machineName ?? machine.machine,
      pinned: machine.pins.length > 0,
    })),
  ];

  return (
    <section
      aria-labelledby="fleet-settings-heading"
      className="grid grid-cols-[minmax(0,1fr)] gap-6 border border-border-strong p-5 sm:p-7"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="m-0 text-step-1 font-semibold" id="fleet-settings-heading">Fleet settings</h2>
        {sourceLabel === null ? null : <StateLabel text={sourceLabel} />}
      </div>
      {auth?.hostMode === "local" ? <NeedsWebAddress feature="Second computer" /> : null}
      <div
        aria-label="Scope"
        className="grid grid-cols-[repeat(auto-fill,minmax(min(11rem,100%),1fr))] gap-3"
        role="tablist"
      >
        {scopeOptions.map((option) => {
          const selected = (selectedMachine?.machine ?? null) === option.value;
          return (
            <button
              aria-controls="fleet-settings-panel"
              aria-selected={selected}
              className="fleet-settings__scope"
              key={option.value ?? ""}
              role="tab"
              title={option.value ?? undefined}
              type="button"
              onClick={() => selectScope(option.value)}
            >
              <span className={`min-w-0 truncate ${option.value === null ? "" : "font-mono"}`}>
                {option.label}
              </span>
              {option.pinned ? <PinnedMarker /> : null}
            </button>
          );
        })}
      </div>
      <div
        aria-label={selectedMachine?.machine ?? "Fleet defaults"}
        className="grid gap-4"
        id="fleet-settings-panel"
        role="tabpanel"
      >
        {selectedMachine === null || saveName === undefined ? null : (
          <MachineNameForm key={selectedMachine.machine} machine={selectedMachine} saveName={saveName} />
        )}
        <h3 className="m-0 text-step-0 font-semibold">Models</h3>
        {selectedMachine === null
          ? <FleetDefaultsScope view={view} onSelectMachine={selectScope} />
          : <MachineScope machine={selectedMachine} view={view} />}
      </div>
    </section>
  );
}
