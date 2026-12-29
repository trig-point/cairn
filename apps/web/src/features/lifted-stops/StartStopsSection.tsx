import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { LiftedStops, StartStopsSwitch } from "@cairn/contract/lifted-stops";

import { formatEastern } from "../../shared/easternTime.ts";
import { START_STOPS_UNREADABLE_TEXT, liftKeys, readLiftedStops, setStartStops } from "./requests.ts";

function switchHistoryText(startStops: StartStopsSwitch): string {
  if (startStops.state === "not-read") return START_STOPS_UNREADABLE_TEXT;
  if (startStops.by !== null && startStops.at !== null) {
    const label = startStops.state === "on" ? "Switched on" : "Switched off";
    return `${label} by ${startStops.by}, ${formatEastern(startStops.at)}`;
  }
  return startStops.state === "on" ? "Switched on" : "Never switched on";
}

/** Shared mutation setup so Settings and Stops refresh from the same lifted-stops query. */
export function startStopsMutationOptions(
  queryClient: QueryClient,
  save: (enabled: boolean) => Promise<StartStopsSwitch> = setStartStops,
) {
  return {
    mutationFn: save,
    onSuccess: (startStops: StartStopsSwitch) => {
      queryClient.setQueryData<LiftedStops>(
        liftKeys.all(),
        (current) => current === undefined ? current : { ...current, startStops },
      );
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: liftKeys.all() }),
  };
}

type StartStopsSectionViewProps = Readonly<{
  startStops: StartStopsSwitch | undefined;
  listError: string | undefined;
  pending: boolean;
  changeError: string | undefined;
  onToggle: (enabled: boolean) => void;
}>;

export function StartStopsSectionView({
  startStops,
  listError,
  pending,
  changeError,
  onToggle,
}: StartStopsSectionViewProps): React.JSX.Element {
  const unreadableList = listError !== undefined && (startStops === undefined || changeError === undefined);
  return (
    <section className="grid min-w-0 gap-3 border border-border-strong p-5 sm:p-7">
      <h2 className="m-0 text-step-1 font-semibold">Starts that have to wait</h2>
      {unreadableList ? (
        <p className="m-0 break-words text-step--1 text-ink-2" role="alert">{listError}</p>
      ) : startStops === undefined ? (
        <p className="m-0 text-step--1 text-ink-2" role="status">Loading switch</p>
      ) : (
        <>
          <label className="flex min-h-12 pointer-coarse:min-h-[max(44px,3rem)] items-center gap-3 text-ink has-[:disabled]:text-ink-2">
            <input
              type="checkbox"
              role="switch"
              aria-label="Refuse starts that have to wait"
              checked={startStops.state === "on"}
              disabled={startStops.state === "not-read" || pending || listError !== undefined}
              onChange={(event) => onToggle(event.currentTarget.checked)}
            />
            <span>Refuse them</span>
          </label>
          <p
            className="m-0 break-words text-step--1 text-ink-2"
            role={startStops.state === "not-read" ? "alert" : undefined}
          >
            {switchHistoryText(startStops)}
          </p>
          {changeError !== undefined && (
            <p className="m-0 break-words text-step--1 text-ink-2" role="alert">{changeError}</p>
          )}
          {listError !== undefined && (
            <p className="m-0 break-words text-step--1 text-ink-2" role="alert">{listError}</p>
          )}
        </>
      )}
      <details className="text-step--1 text-ink-2">
        <summary className="cursor-pointer">When to switch it on</summary>
        <p className="m-0 pt-2">
          After 200 merges in a row that the ledger watched, with at most two wrong stops and every planted mistake caught
        </p>
      </details>
      <details className="text-step--1 text-ink-2">
        <summary className="cursor-pointer">What it covers</summary>
        <div className="grid gap-1 pt-2">
          <p className="m-0">New agents, and resumed ones that Cairn puts into a new pane</p>
          <p className="m-0">
            Not <code>cairn lane resume</code> on the machine, and not agents that come back after a Herdr restart
          </p>
        </div>
      </details>
    </section>
  );
}

export function StartStopsSection(): React.JSX.Element {
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: liftKeys.all(), queryFn: ({ signal }) => readLiftedStops(signal), retry: false });
  const toggle = useMutation(startStopsMutationOptions(queryClient));
  return (
    <StartStopsSectionView
      startStops={list.data?.startStops}
      listError={list.isError ? list.error.message : undefined}
      pending={toggle.isPending}
      changeError={toggle.isError ? toggle.error.message : undefined}
      onToggle={(enabled) => toggle.mutate(enabled)}
    />
  );
}
