import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { useOptionalFleetSource } from "../../../shared/fleet/source.ts";

type Notice<Key> = Readonly<{ key: Key; text: "Not connected" | "Not ready" }>;

export function useConnectionMessage<Key>(unavailable: boolean) {
  const [notice, setNotice] = useState<Notice<Key> | null>(null);
  const source = useOptionalFleetSource();
  const subscribe = useCallback((listener: () => void) => {
    if (source === null) return () => undefined;
    let previous = source.snapshot().transport.state === "live";
    return source.subscribe((snapshot) => {
      const current = snapshot.transport.state === "live";
      if (current !== previous) {
        previous = current;
        setNotice(null);
      }
      listener();
    });
  }, [source]);
  const isConnected = useCallback(() => source === null || source.snapshot().transport.state === "live", [source]);
  const connected = useSyncExternalStore(subscribe, isConnected, isConnected);
  useEffect(() => {
    if (connected && !unavailable) setNotice(null);
  }, [connected, unavailable]);
  const allow = (key: Key): boolean => {
    if (!isConnected()) {
      setNotice({ key, text: "Not connected" });
      return false;
    }
    if (unavailable) {
      setNotice({ key, text: "Not ready" });
      return false;
    }
    return true;
  };
  const visible = notice?.text === "Not connected" ? !connected : connected && unavailable;
  return { notice: visible ? notice : null, allow };
}
