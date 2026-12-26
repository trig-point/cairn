import { bindInstallProgress, installWait } from "../install-progress.ts";
import { admissionClock } from "../admission-probe.ts";
import type { SetupStep, SetupCheck, SetupContext } from "../setup-runner.ts";
import { SETUP_STEP_CEILING_MS } from "../setup-runner.ts";
import type { ToolClock } from "../herdr-signing/mac-tools.ts";
import { setupHostnames, type SetupAnswers } from "../setup-answer-schema.ts";
import type { SetupPrompt, SetupCloudflareQuestions } from "../setup-questions.ts";
import { HumanStepRequired, type SetupHandoffs } from "../setup-handoffs.ts";
import { CloudflareTokenFileError, createCloudflareClient, readCloudflareToken, type CloudflareClient } from "./cloudflare-client.ts";
import { OutsideCommandFailure, runOutsideCommand, withOutsideCommands, withOutsideCommandStepFallback } from "../outside-command.ts";
import { SetupCancelled, SetupStepFailed } from "../setup-types.ts";
import { checkCloudflareToken, checkCloudflareAccount, listCloudflareAccounts, checkCloudflareZone, checkCloudflareZoneLayout, checkCloudflareOrganization, createCloudflareOrganization, checkCloudflareIdentityProvider, createCloudflareIdentityProvider, cloudflareTokenLink, cloudflareTokenInstructions, cloudflareTokenCleanup, listCloudflareZones } from "./cloudflare-account.ts";

export interface CloudflareReadiness {
  client: CloudflareClient;
  accountId: string;
  zoneId: string;
  zoneName: string;
  identityProviderId: string;
  teamDomain: string;
}

export function cloudflareSetup(options: { prompt: SetupPrompt; tokenFile?: string; fetcher?: typeof fetch; clock?: ToolClock; interactive: boolean; beforeWrite?: () => Promise<unknown> }) {
  const progress = bindInstallProgress();
  const wait = <Result>(label: string, signal: AbortSignal | undefined, operation: () => Promise<Result>) => installWait({ progress, signal }, label, admissionClock, operation);
  let client: CloudflareClient | undefined;
  let accountId: string | undefined;
  let used = false;
  let tokenActive: boolean | undefined;
  const current = (): CloudflareClient => { if (client === undefined) throw new Error("Check the Cloudflare token first."); return client; };
  const account = (): string => { if (accountId === undefined) throw new Error("Select a Cloudflare account first."); return accountId; };
  const ask: SetupPrompt = (question, fallback, signal) => {
    if (!options.interactive) throw new HumanStepRequired(question);
    return options.prompt(question, fallback, signal);
  };
  const applies: SetupStep<SetupAnswers>["applies"] = (context) => context.answers.role === "host";
  type TokenContext = Pick<SetupContext<SetupAnswers>, "platform" | "environment">;
  const tokenStatus = async (signal: AbortSignal) => {
    const result = await withOutsideCommandStepFallback(SETUP_STEP_CEILING_MS, deadline => wait("checking Cloudflare token", signal, () => checkCloudflareToken(current(), AbortSignal.any([signal, deadline]))), options.clock);
    if (result.state === "done-and-ours") tokenActive = true;
    else if (result.state === "conflicting") tokenActive = false;
    return result;
  };
  const tokenCheck = async (context: TokenContext, signal: AbortSignal): Promise<SetupCheck> => {
    if (client !== undefined) return tokenStatus(signal);
    if (options.tokenFile === undefined) return { state: "absent" };
    const file = options.tokenFile;
    let token: Buffer | undefined;
    let commandSignal: AbortSignal | undefined;
    try {
      await withOutsideCommands(context, async () => {
        try {
          await runOutsideCommand({ ...context, signal }, { tool: "Cloudflare token file", arguments: [file], kind: "local" }, async (readSignal, record) => {
            commandSignal = readSignal;
            token = await wait("reading Cloudflare token file", signal, () => readCloudflareToken(file));
            record({ exitCode: 0, stderr: "" });
          });
        } catch (error) {
          if (commandSignal?.aborted === false && error instanceof OutsideCommandFailure && error.cause instanceof CloudflareTokenFileError) throw new SetupStepFailed(error.cause.message, { cause: error });
          throw error;
        }
      });
      client = createCloudflareClient(token!, options.fetcher, options.clock, context, options.beforeWrite); used = true;
    } finally { token?.fill(0); }
    return tokenStatus(signal);
  };
  const tokenAction = (context: TokenContext, handoffs: SetupHandoffs, signal: AbortSignal): Promise<void> => {
    return handoffs.secret("Create the cairn-setup token, then paste it.", async (token) => {
      used = true;
      client?.dispose(); client = createCloudflareClient(token, options.fetcher, options.clock, context, options.beforeWrite);
      const result = await tokenStatus(signal);
      if (result.state !== "done-and-ours") throw new SetupStepFailed(result.reason);
    }, cloudflareTokenLink(), { label: "token", file: "cloudflare-token.txt" }, cloudflareTokenInstructions()).then(() => {
      if (!signal.aborted) used = true;
    }, (error: unknown) => {
      if (!(error instanceof SetupCancelled) && !signal.aborted) used = true;
      throw error;
    });
  };
  const steps: SetupStep<SetupAnswers>[] = [
    { id: "cloudflare-token", applies,
      check: tokenCheck, action: tokenAction },
    { id: "cloudflare-account", applies,
      check: async (_context, signal): Promise<SetupCheck> => {
        const result = await wait("checking Cloudflare account", signal, () => checkCloudflareAccount(current(), accountId, signal));
        if (result.state === "done-and-ours") { accountId = result.value.id; return result; }
        if (result.code === "token-rejected") tokenActive = false;
        if (result.code === "account-selection-required") return { state: "absent" };
        return result;
      },
      action: async (_context, _handoffs, signal) => {
        const choices = await wait("listing Cloudflare accounts", signal, () => listCloudflareAccounts(current(), signal));
        for (;;) {
          signal.throwIfAborted();
          const answer = (await ask(`Cloudflare account ID (${choices.map((choice) => `${choice.name}: ${choice.id}`).join(", ")})?`, "", signal)).trim();
          const selected = choices.find((choice) => choice.id === answer);
          if (selected !== undefined) { accountId = selected.id; return; }
        }
      } },
    { id: "cloudflare-zone", applies,
      check: async (context, signal) => {
        const cloud = context.answers.cloudflare!;
        const layout = checkCloudflareZoneLayout(cloud.domain, setupHostnames(cloud));
        return layout.state === "done-and-ours" ? wait("checking Cloudflare zone", signal, () => checkCloudflareZone(current(), account(), cloud.domain, signal)) : layout;
      },
      action: async (context, handoffs, signal) => {
        const check = () => wait("checking Cloudflare zone", signal, () => checkCloudflareZone(current(), account(), context.answers.cloudflare!.domain, signal));
        const result = await check();
        if (result.state === "absent") await handoffs.human(result.reason, check, result.url);
      } },
    { id: "cloudflare-organization", applies,
      check: (_context, signal) => wait("checking Cloudflare organization", signal, () => checkCloudflareOrganization(current(), account(), signal)),
      action: async (context, handoffs, signal) => {
        const check = () => wait("checking Cloudflare organization", signal, () => checkCloudflareOrganization(current(), account(), signal));
        const onboard = (page: string | undefined) => handoffs.human("Finish Zero Trust onboarding with the free plan.", check, page);
        const before = await check();
        if (before.state === "done-and-ours") return;
        if (before.state !== "absent") throw new Error(before.reason);
        if (before.url !== undefined) { await onboard(before.url); return; }
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const fallback = context.answers.cloudflare!.domain.split(".")[0]!;
          const team = (await ask("Zero Trust team name?", fallback, signal)).trim() || fallback;
          const result = await wait("creating Cloudflare organization", signal, () => createCloudflareOrganization(current(), account(), team, signal));
          if (result.state === "done-and-ours") return;
          if (result.state === "conflicting") continue;
          if (result.state === "absent") { await onboard(result.url); return; }
          throw new Error(result.reason);
        }
        throw new HumanStepRequired("Choose another Zero Trust team name, then rerun setup.");
      } },
    { id: "cloudflare-identity-provider", applies,
      check: (_context, signal) => wait("checking Cloudflare identity provider", signal, () => checkCloudflareIdentityProvider(current(), account(), signal)),
      action: async (_context, _handoffs, signal) => {
        const result = await wait("creating Cloudflare identity provider", signal, () => createCloudflareIdentityProvider(current(), account(), signal));
        if (result.state !== "done-and-ours") throw new Error(result.reason);
      } },
  ];
  async function getReadiness(zoneName: string, signal?: AbortSignal): Promise<CloudflareReadiness> {
    const connected = current();
    const selected = account();
    const observedAccount = await wait("checking Cloudflare account", signal, () => checkCloudflareAccount(connected, selected, signal));
    if (observedAccount.state !== "done-and-ours") {
      if (observedAccount.code === "token-rejected") tokenActive = false;
      throw new Error(observedAccount.reason);
    }
    const zone = await wait("checking Cloudflare zone", signal, () => checkCloudflareZone(connected, selected, zoneName, signal));
    if (zone.state !== "done-and-ours") throw new Error(zone.reason);
    const organization = await wait("checking Cloudflare organization", signal, () => checkCloudflareOrganization(connected, selected, signal));
    if (organization.state !== "done-and-ours") throw new Error(organization.reason);
    const provider = await wait("checking Cloudflare identity provider", signal, () => checkCloudflareIdentityProvider(connected, selected, signal));
    if (provider.state !== "done-and-ours") throw new Error(provider.reason);
    return { client: connected, accountId: selected, zoneId: zone.value.id, zoneName: zone.value.name,
      identityProviderId: provider.value.id, teamDomain: organization.value.auth_domain };
  }
  function questions(context: TokenContext, handoffs: SetupHandoffs): SetupCloudflareQuestions {
    let zones: Awaited<ReturnType<typeof listCloudflareZones>>;
    return {
      async zones(signal) {
        const token = await tokenCheck(context, signal);
        if (token.state === "absent") await tokenAction(context, handoffs, signal);
        else if (token.state !== "done-and-ours") throw new Error("reason" in token ? token.reason : "Cloudflare token could not be verified.");
        zones = await withOutsideCommandStepFallback(SETUP_STEP_CEILING_MS, deadline => wait("listing Cloudflare zones", signal, () => listCloudflareZones(current(), AbortSignal.any([signal, deadline]))), options.clock);
        return zones;
      },
      async hostnameDefault(domain, label, signal, savedName) {
        const zone = zones.find(zone => zone.name === domain);
        if (zone === undefined) throw new Error("Choose a domain from the list.");
        accountId = zone.account.id;
        if (savedName !== undefined) return savedName;
        return withOutsideCommandStepFallback(SETUP_STEP_CEILING_MS, async deadline => {
          const lookupSignal = AbortSignal.any([signal, deadline]);
          for (let variant = 1; variant <= 100; variant += 1) {
            const name = `${label}${variant === 1 ? "" : `-${variant}`}.${domain}`;
            const records = await wait("checking Cloudflare hostname", signal, () => current().list(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(name)}`, lookupSignal));
            if (records.length === 0) return name;
          }
          return "";
        }, options.clock);
      },
    };
  }
  return { steps, getReadiness, questions, dispose: (succeeded = true, retryCommand = "setup") => {
    client?.dispose();
    if (!used) return undefined;
    const cleanup = cloudflareTokenCleanup();
    return succeeded ? cleanup : { ...cleanup, instruction: tokenActive !== false && client !== undefined
      ? options.tokenFile === undefined ? `Keep the cairn-setup token; paste it again when you rerun ${retryCommand}.`
        : "Keep the cairn-setup token file for the rerun."
      : `Create a new cairn-setup token before rerunning ${retryCommand}.` };
  } };
}
