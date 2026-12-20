import { useQuery } from "@tanstack/react-query";
import { SIDECAR_HEALTHZ_PATH } from "@cairn/contract";

import { versionStamp } from "./versionStamp.ts";

export function VersionFooter(): React.JSX.Element | null {
  const health = useQuery({
    queryKey: ["settings", "host-version"],
    queryFn: async ({ signal }) => {
      const response = await fetch(SIDECAR_HEALTHZ_PATH, { cache: "no-store", credentials: "same-origin", signal });
      if (!response.ok) throw new Error("Host version unavailable");
      return versionStamp(await response.json());
    },
    retry: false,
  });
  const stamp = health.data;
  if (health.isError || stamp === undefined || stamp === null) return null;
  return (
    <footer className="text-step--1 text-ink-2" data-version-stamp title={stamp.build}>
      {stamp.label}
    </footer>
  );
}
