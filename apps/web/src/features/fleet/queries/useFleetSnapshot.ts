import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";

import {
  applyInputUnknownDismissals,
  inputUnknownDismissalStore,
  useInputUnknownDismissals,
} from "../../../shared/fleet/inputUnknownDismissals.ts";
import { useFleetSource } from "../../../shared/fleet/source.js";
import type { FleetSnapshot } from "../../../shared/fleet/model.js";
import { fleetQueryKeys } from "./queryKeys.js";

export function useFleetSnapshot(): UseQueryResult<FleetSnapshot, Error> {
  const source = useFleetSource();
  const queryClient = useQueryClient();
  const dismissals = useInputUnknownDismissals();
  const publishSnapshot = useCallback((): void => {
    const snapshot = source.snapshot();
    inputUnknownDismissalStore.prune(snapshot);
    queryClient.setQueryData(fleetQueryKeys.snapshot, snapshot);
  }, [queryClient, source]);
  const withDismissals = useCallback(
    (snapshot: FleetSnapshot): FleetSnapshot => applyInputUnknownDismissals(snapshot, dismissals),
    [dismissals],
  );

  useEffect(() => source.subscribe(publishSnapshot), [publishSnapshot, source]);

  useEffect(() => {
    const timer = setInterval(() => {
      publishSnapshot();
    }, 1_000);
    return () => clearInterval(timer);
  }, [publishSnapshot]);

  return useQuery({
    queryKey: fleetQueryKeys.snapshot,
    queryFn: () => source.snapshot(),
    select: withDismissals,
  });
}
