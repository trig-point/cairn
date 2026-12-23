import { createContext, useContext, useState } from "react";
import type { AgentSpawnReleaseResultMessage, AgentSpawnStuckListedMessage } from "@cairn/contract";
import type { StuckStartsClient } from "../../../shared/fleet/stuck-starts.ts";
import { ageLabel } from "../health/model.ts";

const StuckStartsContext = createContext<StuckStartsClient | undefined>(undefined);
export const StuckStartsProvider = StuckStartsContext.Provider;

type Starts = AgentSpawnStuckListedMessage["starts"];
type HeldStart = { start: Starts[number]; message: string };
type Preview = Pick<AgentSpawnReleaseResultMessage, "startAttemptId" | "message"> & { token: string };

export function StuckStarts({ machines }: { machines: readonly { machine: string }[] }): React.JSX.Element | null {
  const request = useContext(StuckStartsContext);
  if (request === undefined || machines.length === 0) return null;
  return (
    <details className="px-4">
      <summary className="cursor-pointer content-center py-1">Stuck starts</summary>
      {machines.map(({ machine }) => <MachineStarts key={machine} nodeId={machine} request={request} />)}
    </details>
  );
}

function MachineStarts({ nodeId, request }: { nodeId: string; request: StuckStartsClient }): React.JSX.Element {
  const [starts, setStarts] = useState<Starts>();
  const [preview, setPreview] = useState<Preview>();
  // The plane stops listing a released start even when its launch slot stays held, so keep it here.
  const [held, setHeld] = useState<ReadonlyMap<string, HeldStart>>(new Map());
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function run(command: Parameters<StuckStartsClient>[0]): Promise<void> {
    setBusy(true);
    setError(undefined);
    setPreview(undefined);
    if (command.type === "agent.spawn.stuck.list") setStarts(undefined);
    try {
      const reply = await request(command);
      if (command.type === "agent.spawn.stuck.list" && reply.type === "agent.spawn.stuck.listed") {
        setStarts(reply.starts);
      } else if (command.type === "agent.spawn.release" && reply.type === "agent.spawn.release.result"
        && command.confirmed && reply.outcome === "operator-release") {
        const released = rows.find(({ startAttemptId }) => startAttemptId === reply.startAttemptId);
        const next = new Map(held);
        if (reply.message !== undefined && released !== undefined) {
          next.set(reply.startAttemptId, { start: released, message: reply.message });
        } else {
          next.delete(reply.startAttemptId);
          setStarts((current) => current?.filter(({ startAttemptId }) => startAttemptId !== reply.startAttemptId));
        }
        setHeld(next);
      } else if (command.type === "agent.spawn.release" && reply.type === "agent.spawn.release.result"
        && !command.confirmed && reply.outcome === "confirm" && reply.confirmationToken) {
        setPreview({ startAttemptId: reply.startAttemptId, token: reply.confirmationToken, message: reply.message });
      } else throw new Error("Unexpected stuck starts reply");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Stuck starts request failed");
    } finally {
      setBusy(false);
    }
  }

  const rows = [
    ...starts ?? [],
    ...[...held.values()].map(({ start }) => start)
      .filter(({ startAttemptId }) => !starts?.some((listed) => listed.startAttemptId === startAttemptId)),
  ];

  const buttonClass = "ml-2 text-accent underline disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:min-w-11";
  return (
    <section className="py-1" aria-label={`Stuck starts on ${nodeId}`}>
      <span>{nodeId}</span>
      <button className={buttonClass} type="button" disabled={busy} onClick={() => void run({
        type: "agent.spawn.stuck.list", nodeId,
      })}>{starts === undefined ? "Check starts" : "Refresh"}</button>
      {busy && <p role="status">Checking start</p>}
      {error && <p role="alert">{error}</p>}
      {starts !== undefined && rows.length === 0 && <p>No stuck starts</p>}
      {rows.length > 0 && <ul>
        {rows.map(({ startAttemptId, name, paneId, createdAt }) => <li key={startAttemptId} className="py-1">
          {name} · {paneId ?? "Pane unknown"}{createdAt === undefined ? "" : ` · started ${ageLabel(Date.now() - Date.parse(createdAt))}`}
          {held.has(startAttemptId) && <span className="ml-2" role="status">{held.get(startAttemptId)!.message}</span>}
          {preview?.startAttemptId === startAttemptId ? <>
            <span className="ml-2" role="status">{preview.message}</span>
            <button className={buttonClass} type="button" disabled={busy} onClick={() => void run({
              type: "agent.spawn.release", nodeId, startAttemptId, confirmed: true, confirmationToken: preview.token,
            })}>Release</button>
            <button className={buttonClass} type="button" onClick={() => setPreview(undefined)}>Cancel</button>
          </> : <button className={buttonClass} type="button" disabled={busy} onClick={() => void run({
            type: "agent.spawn.release", nodeId, startAttemptId, confirmed: false,
          })}>Check pane</button>}
        </li>)}
      </ul>}
    </section>
  );
}
