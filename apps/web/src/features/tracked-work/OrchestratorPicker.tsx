import { useRef, useState } from "react";
import { roleForAgentName } from "@cairn/contract";
import { orchestratorNameSchema, type RailEntry } from "@cairn/contract/tracked-work-page";

import type { AgentRow } from "../../shared/fleet/model.ts";
import type { OrchestratorSave } from "../transport/index.ts";
import { ORCHESTRATOR_STATE_TEXT, SAVE_TEXT } from "./railText.ts";

type NamedRow = Pick<AgentRow, "name" | "publishedName" | "agentName" | "feed" | "isParentStub" | "liveness" | "role" | "rosterPending">;

/**
 * The names the operator can pick: every live group leader, plus agents a restart left without a role whose restored
 * name marks an orchestrator. Only real names count, so an unnamed agent offers nothing. Neither does a row
 * still starting, or one waiting for its roster after a reconnect, since its agent may have ended.
 */
export function orchestratorNames(leaders: readonly NamedRow[], agents: readonly NamedRow[]): readonly string[] {
  const restored = agents.filter((row) => row.publishedName !== undefined && row.role === undefined && row.feed === "live" && roleForAgentName(row.name) === "orchestrator");
  const names = [...leaders, ...restored]
    .filter((row) => row.isParentStub !== true && row.liveness !== "pending" && row.rosterPending !== true)
    .flatMap((row) => (row.publishedName === undefined ? row.agentName ?? [] : row.name))
    .filter((name) => orchestratorNameSchema.safeParse(name).success);
  return [...new Set(names)].sort(byName);
}

export interface OrchestratorChoice {
  readonly names: readonly string[];
  readonly onSet: (itemId: string, name: string | null) => Promise<OrchestratorSave>;
}

/** No agent can have an empty name, so this value never hides one. */
const NOT_SET = "";
const byName = (left: string, right: string) => left.localeCompare(right);

/** The last choice made here. `over` is the page it was saved over: a saved or uncertain choice counts only until the next page answers. */
export type OrchestratorPick =
  | { readonly kind: "none" }
  | { readonly kind: "saving"; readonly name: string | null }
  | { readonly kind: "saved" | "saved-role-missing" | "unknown"; readonly name: string | null; readonly over: RailEntry }
  | { readonly kind: "refused" };

/** What the menu shows; a save that was refused or not confirmed goes back to the stored name. */
export function orchestratorMenu(entry: RailEntry, names: readonly string[], pick: OrchestratorPick) {
  const { namedOrchestrator: named, orchestrator } = entry;
  const stored = named?.name ?? null;
  const value = pick.kind === "saving" || ((pick.kind === "saved" || pick.kind === "saved-role-missing") && pick.over === entry) ? pick.name : stored;
  const running = orchestrator?.node ?? null;
  return {
    value,
    names: [...new Set([...names, ...[stored, value].filter((name) => name !== null)])].sort(byName),
    notSet: named === undefined && orchestrator !== null ? `Not set: ${orchestrator.name} (from lanes)` : "Not set",
    state: value !== stored || named === undefined ? null : named.state === "running" ? running : ORCHESTRATOR_STATE_TEXT[named.state],
    problem: pick.kind === "refused"
      || (pick.kind === "unknown" && pick.over === entry)
      || (pick.kind === "saved-role-missing" && (pick.over === entry || stored === pick.name))
      ? SAVE_TEXT[pick.kind]
      : null,
  };
}

/** The project's orchestrator as a menu, disabled while a choice is being saved. */
export function OrchestratorPicker({ entry, choice }: { readonly entry: RailEntry; readonly choice: OrchestratorChoice }): React.JSX.Element {
  const [pick, setPick] = useState<OrchestratorPick>({ kind: "none" });
  const shown = useRef(entry);
  shown.current = entry;
  const menu = orchestratorMenu(entry, choice.names, pick);
  const save = (name: string | null) => {
    setPick({ kind: "saving", name });
    void choice.onSet(entry.itemId, name).then((outcome) => { setPick(outcome === "refused" ? { kind: outcome } : { kind: outcome, name, over: shown.current }); });
  };
  return (
    <span className="tracked-work-project__orchestrator">
      <label>
        Orchestrator{" "}
        <select value={menu.value ?? NOT_SET} disabled={pick.kind === "saving"} onChange={(event) => { save(event.target.value === NOT_SET ? null : event.target.value); }}>
          <option value={NOT_SET}>{menu.notSet}</option>
          {menu.names.map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
      </label>
      {menu.state === null ? null : <span data-orchestrator-state="">{menu.state}</span>}
      {menu.problem === null ? null : <span role="status">{menu.problem}</span>}
    </span>
  );
}
