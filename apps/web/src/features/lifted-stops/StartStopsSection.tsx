import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { useMutation, useMutationState, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { LiftedStops, StartStopsSwitch } from "@cairn/contract/lifted-stops";

import { formatEastern } from "../../shared/easternTime.ts";
import {
  START_STOPS_UNREADABLE_TEXT, liftKeys, liftedStopsQueryOptions, setStartStops, startStopsMutationKey,
} from "./requests.ts";

function switchHistoryText(startStops: StartStopsSwitch): string {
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
    mutationKey: startStopsMutationKey,
    networkMode: "always" as const,
    mutationFn: (enabled: boolean) => save(enabled),
    onSuccess: (startStops: StartStopsSwitch) => {
      queryClient.setQueryData<LiftedStops>(
        liftKeys.all(),
        (current) => current === undefined ? current : { ...current, startStops },
      );
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: liftKeys.all() });
    },
  };
}

type StartStopsSectionViewProps = Readonly<{
  startStops: StartStopsSwitch | undefined;
  listError: string | undefined;
  disabled: boolean;
  changeError: string | undefined;
  onToggle: (enabled: boolean) => void;
}>;

function StartStopsBody({
  startStops,
  listError,
  disabled,
  changeError,
  onToggle,
}: StartStopsSectionViewProps): React.JSX.Element {
  if (listError !== undefined && (startStops === undefined || changeError === undefined)) {
    return <p className="m-0 break-words text-step--1 text-ink-2" role="alert">{listError}</p>;
  }
  if (startStops === undefined) {
    return <p className="m-0 text-step--1 text-ink-2" role="status">Loading switch</p>;
  }
  const errors = (
    <>
      {changeError !== undefined && (
        <p className="m-0 break-words text-step--1 text-ink-2" role="alert">{changeError}</p>
      )}
      {listError !== undefined && (
        <p className="m-0 break-words text-step--1 text-ink-2" role="alert">{listError}</p>
      )}
    </>
  );
  if (startStops.state === "not-read") {
    return (
      <>
        <p className="m-0 break-words text-step--1 text-ink-2" role="alert">{START_STOPS_UNREADABLE_TEXT}</p>
        {errors}
      </>
    );
  }
  return (
    <>
      <label className="flex min-h-12 pointer-coarse:min-h-[max(44px,3rem)] items-center gap-3 text-ink has-[:disabled]:text-ink-2">
        <input
          type="checkbox"
          role="switch"
          aria-label="Refuse starts that have to wait"
          checked={startStops.state === "on"}
          disabled={disabled}
          onChange={(event) => onToggle(event.currentTarget.checked)}
        />
        <span>Refuse them</span>
      </label>
      <p className="m-0 break-words text-step--1 text-ink-2">{switchHistoryText(startStops)}</p>
      <p className="m-0 text-step--1 text-ink-2">This switch controls ordinary start stops.</p>
      {errors}
    </>
  );
}

export function StartStopsSectionView(props: StartStopsSectionViewProps): React.JSX.Element {
  return (
    <section className="grid min-w-0 gap-3 border border-border-strong p-5 sm:p-7">
      <h2 className="m-0 text-step-1 font-semibold">Starts that have to wait</h2>
      <StartStopsBody {...props} />
      <details className="text-step--1 text-ink-2">
        <summary className="cursor-pointer pointer-coarse:min-h-[44px]">When to switch it on</summary>
        <p className="m-0 pt-2">
          After 200 merges in a row that the ledger watched, with at most two wrong stops and every planted mistake caught
        </p>
      </details>
      <details className="text-step--1 text-ink-2">
        <summary className="cursor-pointer pointer-coarse:min-h-[44px]">What it covers</summary>
        <div className="grid gap-1 pt-2">
          <p className="m-0">New agents, and resumed ones that {PRODUCT_NAME} puts into a new pane</p>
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
  const list = useQuery(liftedStopsQueryOptions());
  const toggle = useMutation(startStopsMutationOptions(queryClient));
  const mutations = useMutationState({
    filters: { mutationKey: startStopsMutationKey },
    select: (mutation) => ({
      status: mutation.state.status,
      error: mutation.state.error,
      submittedAt: mutation.state.submittedAt,
    }),
  });
  const latest = mutations.at(-1);
  const pending = latest?.status === "pending";
  const failed = latest !== undefined && latest.status === "error" ? latest : undefined;
  const changeError = failed === undefined ? undefined : (failed.error?.message ?? "Change not confirmed");
  const waitingForRefresh = failed !== undefined && (list.dataUpdatedAt <= failed.submittedAt || list.isError);
  return (
    <StartStopsSectionView
      startStops={list.data?.startStops}
      listError={list.isError ? list.error.message : undefined}
      disabled={pending || waitingForRefresh || list.isError}
      changeError={changeError}
      onToggle={(enabled) => toggle.mutate(enabled)}
    />
  );
}
