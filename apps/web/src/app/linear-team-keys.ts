import { useQuery } from "@tanstack/react-query";
import { requestLinearTeamKeys, type LinearTeamKeysResponse } from "@cairn/contract";

import { linearAccessKeys } from "../features/settings/linear-access/queries/queryKeys.ts";
import { isAuthenticatedContext, useOptionalAuth } from "./auth.ts";

const UNSETTLED_POLL_MILLISECONDS = 15_000;
const SETTLED_POLL_MILLISECONDS = 5 * 60_000;

/** The host's Linear team keys for a signed-in page; a failed read keeps the last list. */
export function useLinearTeamKeys(): LinearTeamKeysResponse | undefined {
  const auth = useOptionalAuth();
  const accessToken = auth?.accessSession ? undefined : auth?.token;
  return useQuery<LinearTeamKeysResponse>({
    queryKey: linearAccessKeys.teamKeys(),
    enabled: auth !== null && isAuthenticatedContext(auth),
    retry: false,
    refetchInterval: (query) => {
      const list = query.state.data;
      return list === undefined || list.incomplete === "loading" || list.incomplete === "unread" ? UNSETTLED_POLL_MILLISECONDS : SETTLED_POLL_MILLISECONDS;
    },
    queryFn: ({ signal }) => requestLinearTeamKeys({ accessToken, signal }),
  }).data;
}
