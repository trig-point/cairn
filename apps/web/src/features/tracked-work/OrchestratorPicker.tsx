import { useRef, useState } from "react";
import { roleForAgentName } from "@cairn/contract";
import { orchestratorNameSchema, type RailEntry } from "@cairn/contract/tracked-work-page";

import type { AgentRow } from "../../shared/fleet/model.ts";
import type { OrchestratorSave } from "../transport/index.ts";
import { ORCHESTRATOR_STATE_TEXT } from "./railText.ts";

type NamedRow = Pick<AgentRow, "name" | "publishedName" | "agentName" | "feed" | "isParentStub" | "liveness">;

/**
 * The names the operator can pick: every live group leader, plus agents a restart left without a role whose restored
 * name marks an orchestrator. Only real names count, so an unnamed agent or a row still starting offers nothing.
 */
export function orchestratorNames(leaders: readonly NamedRow[], agents: readonly NamedRow[]): readonly string[] {
  const restored = agents.filter((row) => row.publishedName !== undefined && row.feed === "live" && roleForAgentName(row.name) === "orchestrator");
  const names = [...leaders, ...restored]
    .filter((row) => row.isParentStub !== true && row.liveness !== "pending")
    .flatMap((row) => (row.publishedName === undefined ? row.agentName ?? [] : row.name))
    .filter((name) => orchestratorNameSchema.safeParse(name).success);
  return [...new Set(names)].sort((left, right) => left.localeCompare(right));
}

export interface OrchestratorChoice {
  readonly names: readonly string[];
  readonly onSet: (itemId: string, name: string | null) => Promise<OrchestratorSave>;
}

const SAVE_TEXT = { refused: "Could not save", unknown: "Not known if saved" } as const;
/** No agent can have an empty name, so this value never hides one. */
const NOT_SET = "";

/** The project's orchestrator as a menu. A saved choice stays shown until the next page answers, and a refused one goes back. */
export function OrchestratorPicker({ entry, choice }: { readonly entry: RailEntry; readonly choice: OrchestratorChoice }): React.JSX.Element {
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<keyof typeof SAVE_TEXT | null>(null);
  const [picked, setPicked] = useState<Readonly<{ name: string | null; over: RailEntry }> | null>(null);
  const shown = useRef(entry);
  shown.current = entry;
  const named = entry.namedOrchestrator;
  const stored = named?.name ?? null;
  const held = picked !== null && (saving || picked.over === entry) ? picked.name : stored;
  const guess = named === undefined ? entry.orchestrator : null;
  const names = [...new Set([...choice.names, ...[stored, held].filter((name) => name !== null)])].sort((left, right) => left.localeCompare(right));
  const save = (name: string | null) => {
    setSaving(true);
    setProblem(null);
    setPicked({ name, over: entry });
    void choice.onSet(entry.itemId, name).then((outcome) => {
      setSaving(false);
      setPicked(outcome === "saved" ? { name, over: shown.current } : null);
      setProblem(outcome === "saved" ? null : outcome);
    });
  };
  const state = held !== stored || named === undefined ? null
    : named.state === "running" ? entry.orchestrator?.node ?? null : ORCHESTRATOR_STATE_TEXT[named.state];
  return (
    <span className="tracked-work-project__orchestrator">
      <label>
        Orchestrator{" "}
        <select value={held ?? NOT_SET} disabled={saving} onChange={(event) => { save(event.target.value === NOT_SET ? null : event.target.value); }}>
          <option value={NOT_SET}>{guess === null ? "Not set" : `Not set: ${guess.name} (from lanes)`}</option>
          {names.map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
      </label>
      {state === null ? null : <span data-orchestrator-state="">{state}</span>}
      {problem === null ? null : <span role="status">{SAVE_TEXT[problem]}</span>}
    </span>
  );
}
