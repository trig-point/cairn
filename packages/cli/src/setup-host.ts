import { parseArgs } from "node:util";
import { posix, win32 } from "node:path";
import type { HostInstallRequest } from "./install-types.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import { SETUP_STEP_CEILING_MS, type SetupContext, type SetupStep } from "./setup-runner.ts";
import { SETUP_RESTART_STEP_CEILING_MS } from "./setup-restart-ceiling.ts";
import { HERDR_RESTORE_CEILING_MILLISECONDS } from "./member-herdr-restore.ts";
import { GATEWAY_KEY_WAIT_MILLISECONDS } from "./model-gateway-dashboard.ts";
import { GATEWAY_IMAGE_DOWNLOAD_MILLISECONDS } from "./outside-command-limits.ts";
import { createSetupHostRuntime, HOST_NAME_WAIT_MILLISECONDS } from "./setup-host-runtime.ts";
import { SetupStepFailed, setupCommandName } from "./setup-types.ts";
import type { SetupRuntimeChoice } from "./setup-gateway-runtime.ts";
import { HumanStepRequired, type SetupHandoffs } from "./setup-handoffs.ts";
import { createSetupReadinessSteps, setupReadinessSelection } from "./setup-readiness.ts";
import { installPhases } from "./install-progress.ts";
import { LEGACY_CORPUS_CHANGED, type LegacySetup } from "./corpus-older-install.ts";
import { preflightLegacyCorpus } from "./corpus-preflight.ts";
import { quotePowerShell } from "./setup-tool-platform.ts";

import type { SetupHostRuntime, HostCloudflareArguments } from "./setup-host-types.ts";
export type { HostCloudflareArguments } from "./setup-host-types.ts";

/** `undefined` arguments are the install part's request: the host install runs with no tunnel or Access values. */
export function setupHostRequest(answers: SetupAnswers, argumentsList: readonly string[] | undefined): HostInstallRequest {
  if (answers.role !== "host" || answers.cloudflare === undefined) throw new Error("Host answers are required.");
  const { values } = parseArgs({ args: [...argumentsList ?? []], strict: true, allowPositionals: false, options: {
    "tunnel-id": { type: "string" }, "tunnel-credentials-file": { type: "string" },
    "access-team-domain": { type: "string" }, "access-audience-tag": { type: "string" },
  } });
  if (argumentsList !== undefined && (argumentsList.length !== 8 || Object.values(values).length !== 4 || Object.values(values).some((value) => typeof value !== "string" || value.length === 0))) throw new Error("Verify the Cloudflare install values.");
  return {
    role: "host", nodeId: answers.nodeId, overwrite: false,
    browserOrigin: `https://${answers.cloudflare.browserHostname}`, uplinkHostname: answers.cloudflare.uplinkHostname,
    reviewResearchHost: answers.destination.reviewResearchHost,
    ...(answers.corpus === undefined ? {} : { corpus: answers.corpus }),
    tunnelName: `cairn-${answers.nodeId}`,
    // Only the connect path, after the webhook route plan and the Access check, publishes a new webhook route.
    ...(argumentsList === undefined ? {} : { tunnelId: values["tunnel-id"]!, tunnelCredentialsFile: values["tunnel-credentials-file"]!,
      accessTeamDomain: values["access-team-domain"]!, accessAudienceTag: values["access-audience-tag"]!,
      accessOperatorEmail: answers.cloudflare.allowedEmail,
      ...(answers.cloudflare.webhookHostname === undefined ? {} : { webhookHostname: answers.cloudflare.webhookHostname }) }),
    ...(answers.destination.modelGatewayMachine === null ? {} : {
      modelGatewayMachine: answers.destination.modelGatewayMachine, relayHostname: answers.cloudflare.relayHostname!,
      modelGatewayKinds: answers.gatewayKinds,
      ...(answers.gatewayClientPorts === undefined ? {} : { gatewayClientPorts: answers.gatewayClientPorts }),
    }),
  };
}

/** The connect path's request with its webhook hostname, which the route plan checks before any write. */
export function setupWebhookRouteRequest(answers: SetupAnswers): HostInstallRequest {
  return { ...setupHostRequest(answers, undefined), ...(answers.cloudflare?.webhookHostname === undefined ? {} : { webhookHostname: answers.cloudflare.webhookHostname }) };
}

export function setupGatewayReadinessSteps(): SetupStep<SetupAnswers>[] {
  return createSetupReadinessSteps<SetupAnswers>(setupReadinessSelection);
}

type SetupHostStepOptions = {
  legacySetup?: LegacySetup;
  /** Consent to restart Herdr; setup sets the install request's field from it. */
  restartHerdr?: boolean;
  deferLauncher?: boolean;
  hostInstallArguments: HostCloudflareArguments;
  repairCloudflare?: (context: SetupContext<SetupAnswers>, handoffs: SetupHandoffs, signal: AbortSignal) => Promise<void>;
  /** The install part's host install, which never asks for the Cloudflare values. */
  withoutCloudflare?: true;
  print: (line: string) => void;
  /** Receives the host install's per-phase `[timing]` lines. */
  timing?: (line: string) => void;
} & SetupRuntimeChoice<SetupHostRuntime>;

/** The gateway step reads the gateways before and after the install, and can start a last key check at the end of the wait. */
const GATEWAY_READINGS_MILLISECONDS = 60_000;

const hasLocalGateway = ({ answers }: SetupContext<SetupAnswers>) => answers.destination.modelGatewayMachine === answers.nodeId;

function hostStepParts(options: SetupHostStepOptions) {
  const runtimes = new WeakMap<SetupContext<SetupAnswers>, SetupHostRuntime>();
  const runtime = (context: SetupContext<SetupAnswers>): SetupHostRuntime => {
    let current = runtimes.get(context);
    if (current === undefined) { current = (options.runtime ?? ((input) => createSetupHostRuntime({ ...input, docker: options.docker, deferLauncher: options.deferLauncher === true }, options.print, {}, options.legacySetup)))(context); runtimes.set(context, current); }
    return current;
  };
  const applies = ({ answers }: SetupContext<SetupAnswers>) => answers.role === "host";
  const request = async (context: SetupContext<SetupAnswers>, signal: AbortSignal): Promise<HostInstallRequest> => ({
    ...setupHostRequest(context.answers, options.withoutCloudflare === true ? undefined : await options.hostInstallArguments(signal)),
    ...(options.restartHerdr === true ? { restartHerdr: true } : {}),
  });
  // The read-back sees files, services and containers, so it would pass a gateway install that refused.
  const gatewayFailures = new WeakMap<SetupContext<SetupAnswers>, Error>();
  const requireNoRefusal = (context: SetupContext<SetupAnswers>): void => {
    const failure = gatewayFailures.get(context);
    if (failure !== undefined) throw failure;
  };
  const install = async (id: string, context: SetupContext<SetupAnswers>, selected: HostInstallRequest, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    const phases = options.timing === undefined ? undefined : installPhases(`setup ${id}:`, options.timing);
    let exit = "error";
    try {
      await runtime(context).install(selected, () => { signal.throwIfAborted(); }, signal, phases);
      exit = "0";
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("Host install did not finish.", { cause: error });
      if (hasLocalGateway(context)) gatewayFailures.set(context, failure);
      throw failure;
    } finally { phases?.end(exit); }
  };
  const ceiling = (context: SetupContext<SetupAnswers>) => (options.restartHerdr === true ? SETUP_RESTART_STEP_CEILING_MS : SETUP_STEP_CEILING_MS)
    + (hasLocalGateway(context) ? GATEWAY_IMAGE_DOWNLOAD_MILLISECONDS : 0);
  return { runtime, applies, request, timing: options.timing, install, requireNoRefusal, ceiling };
}

function hostInstallStep(id: string, parts: ReturnType<typeof hostStepParts>): SetupStep<SetupAnswers> {
  const { runtime, applies, request, timing, ceiling } = parts;
  return {
    id, applies, actionCeilingMs: ceiling,
    check: async (context, signal) => {
      parts.requireNoRefusal(context);
      const phases = timing === undefined ? undefined : installPhases(`setup ${id}:`, timing);
      return runtime(context).check(await request(context, signal), signal, phases);
    },
    // The runner starts an action only after this step's check read absent, so the action does not check again.
    action: async (context, _handoffs, signal) => parts.install(id, context, await request(context, signal), signal),
  };
}

export function setupHostConfigStep(options: SetupHostStepOptions): SetupStep<SetupAnswers> {
  return hostConfigStep(hostStepParts(options));
}
function hostConfigStep(parts: ReturnType<typeof hostStepParts>): SetupStep<SetupAnswers> {
  const { runtime, applies, request, timing } = parts;
  return {
    id: "host-config", applies,
    check: async (context, signal) => runtime(context).checkConfig?.(await request(context, signal), signal)
      ?? { state: "unknown", reason: "Cannot verify the host config." },
    action: async (context, _handoffs, signal) => {
      const host = runtime(context);
      if (host.prepare === undefined) throw new Error("Host config preparation is unavailable.");
      const phases = timing === undefined ? undefined : installPhases("setup host-config:", timing);
      let exit = "error";
      try { await host.prepare(await request(context, signal), signal, phases); exit = "0"; }
      finally { phases?.end(exit); }
    },
  };
}

/**
 * `host-connect` reruns the host install with the Cloudflare values; only `cairn setup connect` runs it.
 * `printJoin` is the run's only join printer: setup prints the line at the end, or here when a gateway member must join first.
 */
export function setupHostSteps(options: SetupHostStepOptions & { printJoin: (answers: SetupAnswers) => void }): SetupStep<SetupAnswers>[] {
  const parts = hostStepParts(options);
  const { runtime, applies, request } = parts;
  // Reachability alone cannot prove repair publication and host installation finished.
  const repairFailures = new WeakMap<SetupContext<SetupAnswers>, Error>();
  return [hostInstallStep("host-install", parts), hostInstallStep("host-connect", parts), {
    id: "host-reachability", applies, actionCeilingMs: () => HOST_NAME_WAIT_MILLISECONDS + 300_000 + (options.restartHerdr === true ? HERDR_RESTORE_CEILING_MILLISECONDS : 0),
    check: async (context, signal) => {
      const failure = repairFailures.get(context);
      if (failure !== undefined) throw failure;
      return runtime(context).reachable(context.answers, await request(context, signal), signal);
    },
    action: async (context, handoffs, signal) => {
      const host = runtime(context);
      const reading = await host.reachable(context.answers, await request(context, signal), signal);
      if ("cloudflareMissing" in reading && reading.cloudflareMissing === true && options.repairCloudflare !== undefined) {
        try {
          if (options.legacySetup !== undefined) {
            try { await preflightLegacyCorpus(context, options.legacySetup); }
            catch (error) { throw new SetupStepFailed(LEGACY_CORPUS_CHANGED, { cause: error }); }
          }
          await options.repairCloudflare(context, handoffs, signal);
          await hostConfigStep(parts).action(context, handoffs, signal);
          await hostInstallStep("host-connect", parts).action(context, handoffs, signal);
        } catch (error) {
          const failure = error instanceof Error ? error : new Error("Cloudflare repair did not finish.", { cause: error });
          if (!(error instanceof HumanStepRequired)) repairFailures.set(context, failure);
          throw failure;
        }
      }
      if (await host.namesResolve?.(context.answers, signal) === false) {
        throw new SetupStepFailed(`Host names do not resolve yet. Rerun ${setupCommandName(context.platform, options.deferLauncher, "setup")} in a few minutes.`);
      }
      const selected = await request(context, signal);
      await handoffs.human("Wait for the host tunnel to connect.", () => host.reachable(context.answers, selected, signal));
    },
  }, {
    id: "host-gateway", actionCeilingMs: (context) => parts.ceiling(context) + GATEWAY_KEY_WAIT_MILLISECONDS + GATEWAY_READINGS_MILLISECONDS, applies: (context) => applies(context) && context.answers.destination.modelGatewayMachine !== null,
    check: async (context, signal) => {
      parts.requireNoRefusal(context);
      const host = runtime(context);
      const selected = await request(context, signal);
      const installed = await host.check(selected, signal);
      if (installed.state !== "done-and-ours") return installed;
      return host.gateway?.check(selected, signal) ?? { state: "unknown", reason: "Cannot check gateway readiness." };
    },
    action: async (context, handoffs, signal) => {
      const host = runtime(context);
      if (hasLocalGateway(context)) {
        if (host.gateway === undefined) throw new Error("Cannot check gateway readiness.");
        const selected = await request(context, signal);
        await host.gateway.finish(selected, () => parts.install("host-gateway", context, selected, signal), signal);
      } else {
        const selected = await request(context, signal);
        options.printJoin(context.answers);
        if (options.deferLauncher) {
          options.print("Replace 'cairn admit' with the command below.");
          options.print(stagedAdmitCommand(context));
        }
        await handoffs.human("Wait for the gateway member to sign in.", () => host.gateway?.check(selected, signal) ?? Promise.resolve({ state: "unknown", reason: "Cannot check gateway readiness." }));
      }
    },
  }];
}

function stagedAdmitCommand({ platform, repositoryRoot }: SetupContext<SetupAnswers>): string {
  const paths = platform === "win32" ? win32 : posix;
  const entry = paths.join(repositoryRoot, "packages", "cli", "dist", "bin.js");
  if (platform === "win32") return `& ${quotePowerShell(process.execPath)} ${quotePowerShell(entry)} admit`;
  const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
  return `${quote(process.execPath)} ${quote(entry)} admit`;
}
