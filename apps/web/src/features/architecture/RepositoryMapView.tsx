import type { RepositoryRow } from "@cairn/contract";
import { CAIRN_SOURCE_REPOSITORY } from "@cairn/contract/config-values";

import { formatEastern } from "../../shared/easternTime.ts";
import { ArchitectureMap } from "./ArchitectureMap.tsx";
import { cairnArchitecture } from "./cairnArchitecture.ts";
import { fileAtCommit, fileOnMain, type ArchitectureSearch } from "./levels.ts";
import { useRepositoryMap, type HostAccess, type ListedRepository } from "./repositoryQueries.ts";

type MapProps = {
  readonly search: ArchitectureSearch;
  readonly onNavigate: (search: ArchitectureSearch) => void;
};

export function CairnMap({ search, onNavigate }: MapProps): React.JSX.Element {
  return <ArchitectureMap model={cairnArchitecture} search={search} onNavigate={onNavigate} fileHref={fileOnMain} />;
}

function missingMapLine(status: RepositoryRow["map"] | undefined, refreshing: boolean): string {
  switch (status?.state) {
    case "no-map": return "This repository has no map.";
    case "invalid": return "This map is invalid.";
    case "could-not-check": return "The map could not be checked.";
    case "unread": return refreshing ? "Reading the map." : "The map is not read yet.";
    default: return refreshing ? "Reading the map." : "No map to show.";
  }
}

/** One repository's stored map, or the line saying why there is none to draw. */
export function RepositoryMapView({ repository, row, access, onReply, search, onNavigate }: MapProps & {
  readonly repository: string;
  readonly row: ListedRepository | undefined;
  readonly access: HostAccess;
  readonly onReply: () => void;
}): React.JSX.Element {
  const { data, isError } = useRepositoryMap(repository, access, onReply);
  if (data === undefined && !isError) return <p>Loading the map.</p>;
  if (data === undefined || data.model === null) {
    // The host holds only a marker for Cairn's map, which ships with the page.
    if (repository === CAIRN_SOURCE_REPOSITORY) return <CairnMap search={search} onNavigate={onNavigate} />;
    if (data === undefined) return <p>Map unavailable.</p>;
    return (
      <>
        <p>{missingMapLine(row?.map, data.refreshing)}</p>
        {row?.map.state === "invalid" ? <details><summary>Reason</summary>{row.map.reason}</details> : null}
      </>
    );
  }
  return (
    <div className="grid gap-2">
      {row === undefined || row.lastReadAt === null ? null : (
        <p className="m-0 text-ink-2">
          Read {formatEastern(row.lastReadAt)}{row.map.state === "could-not-check" || row.map.state === "invalid" ? ". Latest check failed" : ""}
        </p>
      )}
      <ArchitectureMap model={data.model} search={search} onNavigate={onNavigate} fileHref={fileAtCommit(repository, data.commit)} />
    </div>
  );
}
