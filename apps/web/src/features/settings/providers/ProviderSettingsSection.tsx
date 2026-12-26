import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { providerModeChangeSchema, requestProviderModes, type ProviderModeChange } from "@cairn/contract";
import { Button } from "../../../shared/ui/button.tsx";
import type { UsageReader } from "../../transport/index.ts";
import { ProviderAccounts, usageStatusText, useUsageReading } from "../../usage/index.tsx";
import { RELOAD_BEFORE_SAVING, SAVE_UNCONFIRMED, saveOutcome } from "../saveOutcome.ts";
import { ClaudeAccounts } from "./ClaudeAccounts.tsx";
import { CodexAccounts } from "./CodexAccounts.tsx";
import { GatewayEndpoints } from "./GatewayEndpoints.tsx";
import { GeminiKeys } from "./GeminiKeys.tsx";
import { GeminiRow } from "./GoogleAccounts.tsx";

const queryKey = ["settings", "providers"] as const;
const providerNames: Record<ProviderModeChange["provider"], string> = {
  claude: "Claude",
  codex: "Codex",
  muse: "Muse",
  antigravity: "Antigravity",
};
const saveOutcomes = { refused: "Provider settings not saved", unconfirmed: "Provider settings save unconfirmed" };

export function ProviderSettingsSection({ accessToken, accessSession = false, usage, fleetLive }: {
  readonly accessToken: string | undefined;
  readonly accessSession?: boolean;
  readonly usage: UsageReader | undefined;
  readonly fleetLive: boolean;
}): React.JSX.Element {
  const reading = useUsageReading(usage);
  const queryClient = useQueryClient();
  const modes = useQuery({
    queryKey,
    queryFn: ({ signal }) => requestProviderModes({ accessToken, signal }),
    retry: false,
    gcTime: 0,
  });
  const save = useMutation({
    mutationFn: (change: ProviderModeChange) => requestProviderModes({ accessToken, change }),
    onSuccess: async (saved) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, saved);
    },
    onError: (failure) => {
      if (saveOutcome(failure.message, saveOutcomes) !== SAVE_UNCONFIRMED) void queryClient.invalidateQueries({ queryKey });
    },
  });

  const savedModes = modes.data;
  const outcome = save.error === null ? undefined : saveOutcome(save.error.message, saveOutcomes);
  const unconfirmed = outcome === SAVE_UNCONFIRMED;
  const error = save.isError ? outcome ?? "Could not save provider mode" : modes.isError ? "Could not load providers" : undefined;
  const status = modes.isPending ? "Loading providers" : save.isPending ? "Saving" : save.isSuccess ? "Saved" : undefined;

  return (
    <section className="grid gap-3 border border-border-strong p-5 sm:p-7" aria-labelledby="providers-heading">
      <h2 id="providers-heading" className="m-0 text-step-1 font-semibold">Providers</h2>
      {savedModes === undefined ? null : (
        <ul className="m-0 grid list-none p-0">
          {providerModeChangeSchema.shape.provider.options.map((provider) => {
            const mode = savedModes[provider];
            const selectId = `provider-mode-${provider}`;
            const noteId = `${selectId}-note`;
            // Antigravity's key row is below, so it takes no note.
            const note = mode === "api" && provider !== "antigravity";
            const accounts = reading.kind === "ready" && (provider === "claude" || provider === "codex")
              ? reading.providers[provider] : undefined;
            return (
              <li key={provider} className="grid gap-2 border-t border-border py-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <label htmlFor={selectId}>{providerNames[provider]}</label>
                  <select
                    id={selectId}
                    aria-describedby={note ? noteId : undefined}
                    className="min-h-11 min-w-20 border border-border-strong bg-bg px-2 text-ink disabled:opacity-60"
                    disabled={save.isPending || unconfirmed}
                    value={mode}
                    onChange={(event) => {
                      const change = providerModeChangeSchema.safeParse({ provider, mode: event.currentTarget.value });
                      if (change.success) save.mutate(change.data);
                    }}
                  >
                    <option value="cli">CLI</option>
                    <option value="api">API</option>
                  </select>
                </div>
                {note ? <p id={noteId} className="m-0 text-step--1 text-ink-2">Key entry comes in a later update.</p> : null}
                {provider === "codex" ? (
                  <>
                    <CodexAccounts operator={accessSession} snapshot={accounts} listLabel="Codex accounts" />
                    <GeminiKeys operator={accessSession} balancer="codex" />
                  </>
                )
                  : provider === "claude" ? <ClaudeAccounts operator={accessSession} snapshot={accounts} listLabel="Claude accounts" />
                  : accounts === undefined ? null : <ProviderAccounts provider={accounts} listLabel={`${providerNames[provider]} accounts`} />}
              </li>
            );
          })}
        </ul>
      )}
      <GeminiRow operator={accessSession} />
      <GatewayEndpoints operator={accessSession} />
      {reading.kind === "ready" ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{usageStatusText(reading, fleetLive)}</p>}
      {error === undefined ? null : <p role="alert" className="m-0 text-caution">{error}</p>}
      {unconfirmed ? (
        <>
          <p className="m-0 text-step--1 text-ink-2">{RELOAD_BEFORE_SAVING}</p>
          <Button type="button" variant="outline" className="w-fit" onClick={() => { void modes.refetch().then((result) => { if (result.isSuccess) save.reset(); }); }}>Reload</Button>
        </>
      ) : null}
      {status === undefined ? null : <p role="status" className="m-0 text-step--1 text-ink-2">{status}</p>}
    </section>
  );
}
