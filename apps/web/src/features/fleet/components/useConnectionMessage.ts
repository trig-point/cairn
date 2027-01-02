import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { useOptionalFleetSource } from "../../../shared/fleet/source.ts";

type Notice<Key> = Readonly<{ key: Key; text: "Not connected" }>;

export function useConnectionMessage<Key>(unavailable: boolean, canSend: () => boolean) {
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
  const ready = !unavailable && canSend();
  useEffect(() => {
    if (connected && ready) setNotice(null);
  }, [connected, ready]);
  const allow = (key: Key): boolean => {
    if (!isConnected() || unavailable || !canSend()) {
      setNotice({ key, text: "Not connected" });
      return false;
    }
    return true;
  };
  const visible = !connected || !ready;
  return { notice: visible ? notice : null, allow };
}
