import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type { AgentSpawnReleaseResultMessage, AgentSpawnStuckListedMessage } from "@cairn/contract";
import type { StuckStartsClient } from "../../../shared/fleet/stuck-starts.ts";
import { ageLabel } from "../health/model.ts";

const StuckStartsContext = createContext<StuckStartsClient | undefined>(undefined);
export const StuckStartsProvider = StuckStartsContext.Provider;

type Starts = AgentSpawnStuckListedMessage["starts"];
const RELOAD_MS = 30_000;
type Preview = Pick<AgentSpawnReleaseResultMessage, "startAttemptId" | "message"> & { token: string };

export function StuckStarts({ machines }: { machines: readonly { machine: string }[] }): React.JSX.Element | null {
  const request = useContext(StuckStartsContext);
  const [connectedOnce, setConnectedOnce] = useState(false);
  const [open, setOpen] = useState(false);
  const show = useCallback(() => setOpen(true), []);
  if (request !== undefined && !connectedOnce) setConnectedOnce(true);
  // Stays mounted through a disconnect, so an open Release question is not lost.
  if ((request === undefined && !connectedOnce) || machines.length === 0) return null;
  return (
    <details className="px-4" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer content-center py-1">Stuck starts</summary>
      {machines.map(({ machine }) => <MachineStarts key={machine} nodeId={machine} request={request} onEntries={show} />)}
    </details>
  );
}

function MachineStarts({ nodeId, request, onEntries }: { nodeId: string; request: StuckStartsClient | undefined; onEntries: () => void }): React.JSX.Element {
  const [starts, setStarts] = useState<Starts>();
  const [preview, setPreview] = useState<Preview>();
  // A reload clears only its own error, never that of a Release or a Check pane.
  const [errors, setError] = useState<{ load?: string | undefined; run?: string | undefined }>({});
  const error = errors.run ?? errors.load;
  const [busy, setBusy] = useState(false);

  const hasEntries = starts?.some(start => start.settled !== true) === true;
  useEffect(() => { if (hasEntries) onEntries(); }, [hasEntries, onEntries]);

  // A reload changes only the list: it leaves an open Release question and its buttons alone.
  useEffect(() => {
    if (request === undefined) return undefined;
    let current = true;
    const load = async (): Promise<void> => {
      try {
        const reply = await request({ type: "agent.spawn.stuck.list", nodeId });
        if (!current || reply.type !== "agent.spawn.stuck.listed") return;
        setStarts(reply.starts);
        setError(({ run }) => ({ run }));
      } catch (cause) {
        if (current) setError(({ run }) => ({ run, load: cause instanceof Error ? cause.message : "Stuck starts request failed" }));
      }
    };
    void load();
    const timer = setInterval(() => void load(), RELOAD_MS);
    return () => { current = false; clearInterval(timer); };
  }, [request, nodeId]);

  async function run(command: Parameters<StuckStartsClient>[0]): Promise<void> {
    if (request === undefined) return;
    setBusy(true);
    setError({});
    setPreview(undefined);
    try {
      const reply = await request(command);
      if (command.type === "agent.spawn.stuck.list" && reply.type === "agent.spawn.stuck.listed") {
        setStarts(reply.starts);
      } else if (command.type === "agent.spawn.release" && reply.type === "agent.spawn.release.result"
        && command.confirmed && reply.outcome === "operator-release") {
        // A message on the release reply means the launch slot was not freed.
        setStarts((current) => current?.flatMap((start) => {
          if (start.startAttemptId !== reply.startAttemptId) return [start];
          return reply.message === undefined ? [] : [{ ...start, held: true }];
        }));
      } else if (command.type === "agent.spawn.release" && reply.type === "agent.spawn.release.result"
        && !command.confirmed && reply.outcome === "confirm" && reply.confirmationToken) {
        setPreview({ startAttemptId: reply.startAttemptId, token: reply.confirmationToken, message: reply.message });
      } else throw new Error("Unexpected stuck starts reply");
    } catch (cause) {
      setError({ run: cause instanceof Error ? cause.message : "Stuck starts request failed" });
    } finally {
      setBusy(false);
    }
  }

  const offline = busy || request === undefined;
  const buttonClass = "ml-2 text-accent underline disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:min-w-11";
  return (
    <section className="py-1" aria-label={`Stuck starts on ${nodeId}`}>
      <span>{nodeId}</span>
      <button className={buttonClass} type="button" disabled={offline} onClick={() => void run({
        type: "agent.spawn.stuck.list", nodeId,
      })}>{starts === undefined ? "Check starts" : "Refresh"}</button>
      {busy && <p role="status">Checking start</p>}
      {error && <p role="alert">{error}</p>}
      {starts?.length === 0 && <p>No stuck starts</p>}
      {starts !== undefined && starts.length > 0 && <ul>
        {starts.map(({ startAttemptId, name, paneId, createdAt, held, reason, settled }) => <li key={startAttemptId} className="py-1">
          {name} · {paneId ?? "Pane unknown"}{createdAt === undefined ? "" : ` · started ${ageLabel(Date.now() - Date.parse(createdAt))}`}
          {reason === undefined ? "" : ` · ${reason}`}
          {settled === true ? " · ended" : held === true ? <span className="ml-2" role="status">Launch slot is still held</span>
          : preview?.startAttemptId === startAttemptId ? <>
            <span className="ml-2" role="status">{preview.message}</span>
            <button className={buttonClass} type="button" disabled={offline} onClick={() => void run({
              type: "agent.spawn.release", nodeId, startAttemptId, confirmed: true, confirmationToken: preview.token,
            })}>Release</button>
            <button className={buttonClass} type="button" onClick={() => setPreview(undefined)}>Cancel</button>
          </> : <button className={buttonClass} type="button" disabled={offline} onClick={() => void run({
            type: "agent.spawn.release", nodeId, startAttemptId, confirmed: false,
          })}>Check pane</button>}
        </li>)}
      </ul>}
    </section>
  );
}
