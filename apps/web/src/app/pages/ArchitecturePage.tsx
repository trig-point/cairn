import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo } from "react";
import { normalizeRepositoryKey } from "@cairn/contract";
import { CAIRN_SOURCE_REPOSITORY, isCairnSourceRepository } from "@cairn/contract/config-values";

import { validateArchitectureSearch, type ArchitectureSearch } from "../../features/architecture/levels.ts";
import { RepositoryList } from "../../features/architecture/RepositoryList.tsx";
import { RepositoryMapView } from "../../features/architecture/RepositoryMapView.tsx";
import { useRenamedRepository, useRepositoryList } from "../../features/architecture/repositoryQueries.ts";
import { useLayoutRange } from "../../shared/layoutRange.ts";
import { isAuthenticatedContext, useOptionalAuth } from "../auth.ts";
import { Shell } from "../layout/Shell.tsx";

const ignoreReply = () => {};

/** The host's answer about a name its list lacks. Cairn's next address has the bundled map whatever it says. */
function useUnheldName(key: string | undefined, access: Parameters<typeof useRenamedRepository>[1]) {
  const renamed = useRenamedRepository(key === CAIRN_SOURCE_REPOSITORY ? undefined : key, access);
  return key !== undefined && isCairnSourceRepository(key) ? { ...renamed, unknown: false, failed: false } : renamed;
}

export function ArchitecturePage(): React.JSX.Element {
  const phone = useLayoutRange() === "phone";
  const rawSearch = useSearch({ from: "/_authenticated/architecture" });
  // The route's search also carries the raw URL values, which may not be strings.
  const search = useMemo(() => validateArchitectureSearch(rawSearch), [rawSearch]);
  const navigate = useNavigate({ from: "/architecture" });
  const auth = useOptionalAuth();
  const access = {
    enabled: !phone && auth !== null && isAuthenticatedContext(auth),
    accessToken: auth?.accessSession ? undefined : auth?.token,
  };
  // The one place `repo` joins an address a map asks for.
  const onNavigate = useCallback((next: ArchitectureSearch) => {
    void navigate({ search: { ...(search.repo === undefined ? {} : { repo: search.repo }), ...next } });
  }, [search.repo, navigate]);
  const oldLink = search.repo === undefined && (search.level !== undefined || search.box !== undefined);
  const list = useRepositoryList({ ...access, enabled: access.enabled && !oldLink });
  const { refetch } = list;
  const readList = useCallback(() => { void refetch(); }, [refetch]);

  const key = search.repo === undefined ? undefined : normalizeRepositoryKey(search.repo);
  const cairn = key !== undefined && isCairnSourceRepository(key);
  const row = list.data?.find((entry) => entry.repository === key);
  const missing = search.repo !== undefined && row === undefined && (list.data !== undefined || key === undefined);
  // The list holds present names only, so the host is asked before an unlisted name is called unknown.
  const renamed = useUnheldName(missing ? key : undefined, access);
  useEffect(() => {
    if (renamed.name === undefined) return;
    void navigate({ search: { ...search, repo: renamed.name }, replace: true });
  }, [renamed.name, search, navigate]);
  // Cairn's present name is never asked about. Its next one is, so that a recorded rename leads back.
  const unlisted = missing && (key === undefined || key === CAIRN_SOURCE_REPOSITORY || renamed.unknown);
  const awaited = missing && (renamed.asking || renamed.name !== undefined);
  const map = (): React.JSX.Element => {
    if (unlisted) return <p role="status">Repository not listed.</p>;
    // Cairn's map still asks the host for Cairn's layout; the list ignores that reply.
    if (oldLink) return <RepositoryMapView key={CAIRN_SOURCE_REPOSITORY} repository={CAIRN_SOURCE_REPOSITORY} row={undefined} access={access} onReply={ignoreReply} search={search} onNavigate={onNavigate} />;
    // Until the list says whether it has this repository, the host is not asked for its map.
    if (missing && renamed.failed) return <p>Map unavailable.</p>;
    if (key === undefined || (row === undefined && !cairn && (!list.isFetched || awaited))) return <p>Loading the map.</p>;
    return <RepositoryMapView key={key} repository={key} row={row} access={access} onReply={readList} search={search} onNavigate={onNavigate} />;
  };
  const showsList = search.repo === undefined && !oldLink;
  // Cairn's map ships with the page, so its address is named and drawn before a list is read.
  const shown = row?.repository ?? (cairn && !unlisted ? key : undefined);

  return (
    <Shell
      backToAgents
      railless
      headerContent={
        <span className="flex min-w-0 max-w-full items-center gap-3">
          <span className="font-semibold">Architecture</span>
          {phone || showsList ? null : <Link className="text-accent underline underline-offset-4" to="/architecture" search={{}}>Repositories</Link>}
          {phone || showsList || shown === undefined ? null : <span className="min-w-0 truncate font-mono text-ink-2" title={shown}>{shown}</span>}
        </span>
      }
      center={<div className="p-4">
        {phone ? <p>Open this page on a larger screen.</p> : null}
        {/* Only hidden on a phone: a window made narrow must not drop an open dialog. */}
        {showsList ? <div hidden={phone}><RepositoryList access={access} /></div> : phone ? null : map()}
      </div>}
    />
  );
}
