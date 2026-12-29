import { LOCAL_SIGN_IN_END_OTHER_PATH, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_LIST_PATH, type LocalSignInList, type LocalSignInRow } from "@cairn/contract";
import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useOptionalFleetSource } from "../shared/fleet/source.js";
import { useOptionalAuth } from "./auth.js";

const SEEN_KEY = "cairn.local-sign-ins-seen";
const time = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function storedMark(): number {
  try {
    return Number(localStorage.getItem(SEEN_KEY)) || 0;
  } catch (error) {
    console.warn("Could not read sign-in notices", error);
    return 0;
  }
}

type SignIns = {
  list: LocalSignInList | undefined;
  failed: boolean;
  pending: string | undefined;
  end: (ownerId: string) => Promise<boolean>;
};
const signInsContext = createContext<SignIns | null>(null);

function useSignInRevision(): string {
  const source = useOptionalFleetSource();
  const subscribe = useCallback((listener: () => void) => source?.subscribe(listener) ?? (() => undefined), [source]);
  const read = useCallback(() => {
    const snapshot = source?.snapshot();
    return `${snapshot?.transport.state ?? "down"}:${snapshot?.localSignInRevision ?? 0}`;
  }, [source]);
  return useSyncExternalStore(subscribe, read, read);
}

function request(path: string, signIn: string, signal: AbortSignal, ownerId?: string): Promise<Response> {
  return fetch(path, {
    method: "POST", cache: "no-store", redirect: "error", signal,
    headers: { [LOCAL_SIGN_IN_HEADER]: signIn, ...(ownerId === undefined ? {} : { "content-type": "application/json" }) },
    ...(ownerId === undefined ? {} : { body: JSON.stringify({ ownerId }) }),
  });
}

export function LocalSignInsProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const auth = useOptionalAuth();
  const signIn = auth?.signInMode === "local" ? auth.localSignIn : undefined;
  return <LocalSignInsSession signIn={signIn}>{children}</LocalSignInsSession>;
}

function LocalSignInsSession({ signIn, children }: { signIn: string | undefined; children: ReactNode }): React.JSX.Element {
  const revision = useSignInRevision();
  const [refresh, setRefresh] = useState(0);
  const [loaded, setLoaded] = useState<{ signIn: string; list: LocalSignInList }>();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState<string>();
  const [mark, setMark] = useState(storedMark);
  const list = loaded !== undefined && loaded.signIn === signIn ? loaded.list : undefined;
  useEffect(() => {
    if (signIn === undefined) return undefined;
    const credential = signIn;
    const controller = new AbortController();
    async function load(): Promise<void> {
      try {
        const response = await request(LOCAL_SIGN_IN_LIST_PATH, credential, controller.signal);
        if (response.status === 404) return;
        if (response.status === 401) return;
        if (!response.ok) throw new Error(`Sign-in list returned ${response.status}`);
        const list = await response.json() as LocalSignInList;
        if (!Array.isArray(list.signIns) || typeof list.currentOwnerId !== "string") throw new Error("Invalid sign-in list");
        if (!controller.signal.aborted) {
          setLoaded({ signIn: credential, list });
          setFailed(false);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.warn("Could not read local sign-ins", error);
          setFailed(true);
        }
      }
    }
    void load();
    return () => controller.abort();
  }, [refresh, revision, signIn]);
  useEffect(() => {
    const follow = (event: StorageEvent): void => { if (event.key === SEEN_KEY) setMark(storedMark()); };
    window.addEventListener("storage", follow);
    return () => window.removeEventListener("storage", follow);
  }, []);

  const end = async (ownerId: string): Promise<boolean> => {
    if (signIn === undefined) return false;
    setPending(ownerId);
    try {
      const response = await request(LOCAL_SIGN_IN_END_OTHER_PATH, signIn, AbortSignal.timeout(5_000), ownerId);
      if (!response.ok) throw new Error(`End sign-in returned ${response.status}`);
      setFailed(false);
      return true;
    } catch (error) {
      console.warn("Could not end local sign-in", error);
      setFailed(true);
      return false;
    } finally {
      setPending(undefined);
      setRefresh(value => value + 1);
    }
  };
  const dismiss = (row: LocalSignInRow): void => {
    const next = Math.max(mark, storedMark(), row.createdAt);
    setMark(next);
    try {
      localStorage.setItem(SEEN_KEY, String(next));
    } catch (error) {
      console.warn("Could not save the sign-in notice", error);
    }
  };
  const ownStart = list?.signIns.find(row => row.ownerId === list.currentOwnerId)?.createdAt;
  const notices = list?.signIns.filter(row => row.ownerId !== list.currentOwnerId && row.endedAt === undefined
    && ownStart !== undefined && row.createdAt > Math.max(ownStart, mark)) ?? [];
  return (
    <signInsContext.Provider value={signIn === undefined ? null : { list, failed, pending, end }}>
      {notices.length === 0 ? null : (
        <aside aria-label="New local sign-ins" aria-live="polite" className="border-b border-caution bg-bg-sunk px-5 py-2 text-ink">
          <p>A program on this computer can sign in too.</p>
          {notices.map(row => (
            <div key={row.ownerId} className="flex flex-wrap items-center gap-3">
              <span>New sign-in · {row.browser}</span>
              <button type="button" disabled={pending !== undefined} onClick={() => { void end(row.ownerId).then(ended => { if (ended) dismiss(row); }); }}>End it</button>
              <button type="button" onClick={() => dismiss(row)}>Dismiss</button>
            </div>
          ))}
          {failed ? <p role="status">Could not update sign-ins</p> : null}
        </aside>
      )}
      {children}
    </signInsContext.Provider>
  );
}

export function LocalSignInsSection(): React.JSX.Element | null {
  const state = useContext(signInsContext);
  if (state === null || (state.list === undefined && !state.failed)) return null;
  return (
    <section aria-label="Local sign-ins" className="grid gap-3 border-b border-border pb-6">
      <h2 className="m-0 text-step-1 font-semibold">Local sign-ins</h2>
      {state.failed ? <p role="status">Could not update sign-ins</p> : null}
      <ul className="grid gap-2">
        {state.list?.signIns.map(row => (
          <li key={row.ownerId} className="grid gap-1 rounded border border-border p-3">
            <div className="flex flex-wrap items-center gap-3">
              <strong>{row.browser}</strong>
              {row.ownerId === state.list?.currentOwnerId ? <span>This browser</span> : null}
              {row.endedAt === undefined
                ? <button type="button" disabled={state.pending !== undefined} onClick={() => { void state.end(row.ownerId); }}>End sign-in</button>
                : <span>Ended {time.format(row.endedAt)}</span>}
            </div>
            <span>Began {time.format(row.createdAt)}</span>
            <span>Last used {time.format(row.usedAt)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
