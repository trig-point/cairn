import { useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { saveRepositoryLayout, type RepositoryLayout, type RepositoryRow } from "@cairn/contract";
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

/** The chosen layout applies at once; a save that fails puts back the last one the host took. */
function useLayoutSetting(repository: string, accessToken: string | undefined, stored: RepositoryLayout | undefined) {
  const [chosen, setChosen] = useState<RepositoryLayout>();
  const confirmed = useRef<RepositoryLayout>(undefined);
  const save = useMutation({
    // Saves of one repository are sent in the order chosen.
    scope: { id: `repository-layout ${repository}` },
    mutationFn: (layout: RepositoryLayout) => saveRepositoryLayout({ repository, layout, accessToken }),
    onSuccess: (_reply, layout) => { confirmed.current = layout; },
  });
  const choose = (layout: RepositoryLayout) => {
    setChosen(layout);
    save.mutate(layout, { onError: () => { setChosen(confirmed.current); } });
  };
  return { layout: chosen ?? stored ?? "layered", choose, failed: save.isError };
}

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
  const setting = useLayoutSetting(repository, access.accessToken, data?.layout);
  const drawn = { search, onNavigate, layout: setting.layout, controls: <LayoutSelect {...setting} /> };
  const bundled = repository === CAIRN_SOURCE_REPOSITORY;
  // Nothing is drawn before the host says which layout; with no host to ask, Cairn's map is Layered.
  if (data === undefined && !isError && (access.enabled || !bundled)) return <p>Loading the map.</p>;
  if (data === undefined || data.model === null) {
    // The host holds only a marker for Cairn's map, which ships with the page.
    if (bundled) return <ArchitectureMap model={cairnArchitecture} fileHref={fileOnMain} {...drawn} />;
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
      <ArchitectureMap model={data.model} fileHref={fileAtCommit(repository, data.commit)} {...drawn} />
    </div>
  );
}
