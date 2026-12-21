import { useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback } from "react";

import { ArchitectureMap } from "../../features/architecture/ArchitectureMap.tsx";
import { cairnArchitecture } from "../../features/architecture/cairnArchitecture.ts";
import type { ArchitectureSearch } from "../../features/architecture/levels.ts";
import { useLayoutRange } from "../../shared/layoutRange.ts";
import { Shell } from "../layout/Shell.tsx";

export function ArchitecturePage(): React.JSX.Element {
  const layoutRange = useLayoutRange();
  const search = useSearch({ from: "/_authenticated/architecture" });
  const navigate = useNavigate({ from: "/architecture" });
  const onNavigate = useCallback((next: ArchitectureSearch) => { void navigate({ search: next }); }, [navigate]);
  return (
    <Shell
      backToAgents
      railless
      headerContent={<span className="font-semibold">Architecture</span>}
      center={<div className="p-4">{layoutRange === "phone"
        ? <p>Open this page on a larger screen.</p>
        : <ArchitectureMap model={cairnArchitecture} search={search} onNavigate={onNavigate} />}</div>}
    />
  );
}
