import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";

import { useOptionalSendTransport } from "../../send/index.ts";
import { recordConnectionReadings } from "../../../shared/fleet/display.ts";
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
  const sendTransport = useOptionalSendTransport();
  const queryClient = useQueryClient();
  const dismissals = useInputUnknownDismissals();
  const publishSnapshot = useCallback((): void => {
    const snapshot = source.snapshot();
    if (snapshot.transport.state === "live" && sendTransport !== null) recordConnectionReadings({
      takeover: sendTransport.takeoverAvailable?.() === true, effortKeys: sendTransport.effortKeysAvailable?.() === true,
      attachments: sendTransport.attachmentsNegotiated?.() === true, compact: sendTransport.compact?.available() === true,
      commands: Object.fromEntries(snapshot.feeds.map((feed) => [feed.machine, sendTransport.sessionCommandsAvailable?.(feed.machine) === true])),
      host: snapshot.feeds.find((feed) => feed.isHost === true)?.machine });
    inputUnknownDismissalStore.prune(snapshot);
    queryClient.setQueryData(fleetQueryKeys.snapshot, snapshot);
  }, [queryClient, sendTransport, source]);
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
