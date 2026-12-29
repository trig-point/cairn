import { LOCAL_SIGN_IN_END_OTHER_PATH, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_LIST_PATH, type LocalSignInList, type LocalSignInRow } from "@cairn/contract";
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useOptionalFleetSource } from "../shared/fleet/source.js";
import { useOptionalAuth } from "./auth.js";

const KNOWN_KEY = "cairn.known-local-sign-ins";
const time = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function storedKnown(): string[] | undefined {
  try {
    const raw = localStorage.getItem(KNOWN_KEY);
    if (raw === null) return undefined;
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : undefined;
  } catch (error) {
    console.warn("Could not read known local sign-ins", error);
    return undefined;
  }
}

function saveKnown(ids: string[]): void {
  try {
    const value = JSON.stringify(ids);
    if (localStorage.getItem(KNOWN_KEY) !== value) localStorage.setItem(KNOWN_KEY, value);
  } catch (error) {
    console.warn("Could not save known local sign-ins", error);
  }
}

function knownAfterRead(list: LocalSignInList, fallback: string[] | undefined): string[] {
  const ids = new Set(list.signIns.map(row => row.ownerId));
  const known = storedKnown() ?? fallback ?? [...ids];
  return [...new Set([...known.filter(id => ids.has(id)), list.currentOwnerId])];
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
  const [known, setKnown] = useState(storedKnown);
  const knownHere = useRef(known);
  const updateKnown = useCallback((next: string[] | undefined): void => {
    knownHere.current = next;
    setKnown(next);
  }, []);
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
          const next = knownAfterRead(list, knownHere.current);
          saveKnown(next);
          updateKnown(next);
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
  }, [refresh, revision, signIn, updateKnown]);
  useEffect(() => {
    const follow = (event: StorageEvent): void => { if (event.key === KNOWN_KEY || event.key === null) updateKnown(storedKnown()); };
    window.addEventListener("storage", follow);
    return () => window.removeEventListener("storage", follow);
  }, [updateKnown]);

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
    const next = [...new Set([...(storedKnown() ?? known ?? []), row.ownerId])];
    updateKnown(next);
    saveKnown(next);
  };
  const notices = known === undefined ? [] : list?.signIns.filter(row => row.ownerId !== list.currentOwnerId
    && row.endedAt === undefined && !known.includes(row.ownerId)) ?? [];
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
