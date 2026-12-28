import type { RepositoryRow } from "@cairn/contract";
import { CAIRN_SOURCE_REPOSITORY } from "@cairn/contract/config-values";

import { formatEastern } from "../../shared/easternTime.ts";
import { ArchitectureMap } from "./ArchitectureMap.tsx";
import { cairnArchitecture } from "./cairnArchitecture.ts";
import { fileAtCommit, type ArchitectureSearch } from "./levels.ts";
import { fileOnMain } from "../../shared/repositoryFiles.ts";
import { useLayoutSetting, useRepositoryMap, type HostAccess, type ListedRepository } from "./repositoryQueries.ts";

type MapProps = {
  readonly search: ArchitectureSearch;
  readonly onNavigate: (search: ArchitectureSearch) => void;
};

function LayoutSelect({ layout, choose, failed }: ReturnType<typeof useLayoutSetting>): React.JSX.Element {
  return (
    <div className="ml-auto flex items-center gap-2">
      {failed ? <span role="status">Layout not saved</span> : null}
      <select aria-label="Repository layout" className="border border-border-strong bg-bg px-2 py-1 text-ink" value={layout} onChange={(event) => { choose(event.target.value === "force" ? "force" : "layered"); }}>
        <option value="layered">Layered</option>
        <option value="force">Force</option>
      </select>
    </div>
  );
}

function missingMapLine(status: RepositoryRow["map"] | undefined, refreshing: boolean): string {
  switch (status?.state) {
    case "no-map": return "This repository has no map.";
    case "invalid": return "This map has a fault.";
    case "could-not-check": return "GitHub could not be read.";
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
  const setting = useLayoutSetting(repository, access.accessToken, data?.layout);
  const drawn = { search, onNavigate, layout: setting.layout, controls: <LayoutSelect {...setting} /> };
  const bundled = repository === CAIRN_SOURCE_REPOSITORY;
  // Nothing is drawn before the host names the layout; with no host to ask, Cairn's map is Layered.
  if (data === undefined && !isError && (access.enabled || !bundled)) return <p>Loading the map.</p>;
  if (data === undefined || data.model === null) {
    // The host holds only a marker for Cairn's map, which ships with the page.
    if (bundled) return <ArchitectureMap model={cairnArchitecture} fileHref={fileOnMain} {...drawn} />;
    // A failed repeat keeps the last reply, which still says that the host is reading.
    if (data === undefined || isError) return <p>Map unavailable.</p>;
    return (
      <>
        <p>{missingMapLine(row?.map, data.refreshing)}</p>
        {row !== undefined && "reason" in row.map ? <details><summary>Reason</summary><span className="break-words">{row.map.reason}</span></details> : null}
      </>
    );
  }
  return (
    <div className="grid gap-2">
      {row === undefined || row.lastReadAt === null ? (isError ? <p className="m-0 text-ink-2">Latest check failed</p> : null) : (
        <p className="m-0 text-ink-2">
          Read {formatEastern(row.lastReadAt)}{isError || row.map.state === "could-not-check" || row.map.state === "invalid" ? ". Latest check failed" : ""}
        </p>
      )}
      <ArchitectureMap model={data.model} fileHref={fileAtCommit(repository, data.commit)} outdated={data.outdated} {...drawn} />
    </div>
  );
}
