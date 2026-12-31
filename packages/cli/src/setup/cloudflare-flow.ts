import { admissionClock } from "../admission-probe.ts";
import { bindInstallProgress, installPhases, installWait } from "../install-progress.ts";
import { dirname, join } from "node:path";
import { ConfigPublicationError, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import type { CairnConfig, ConfigEnvironment } from "@cairn/contract/config";
import { CONNECTOR_UPLINK_PATH } from "@cairn/contract/config-values";
import { resolveSetupLockPath } from "@cairn/contract/install-config";
import { parseSetupAnswers, requireSetup, setupHostname, type SetupAnswers } from "../setup-answer-schema.ts";
import { isDeepStrictEqual } from "node:util";
import { tunnelFiles, tunnelId, accountId, tunnelSecret } from "./cloudflare-tunnel-files.ts";
import { record } from "./cloudflare-client.ts";
import { SetupStepFailed } from "../setup-types.ts";
import type { SetupHandoffs } from "../setup-handoffs.ts";
import type { SetupContext, SetupStep } from "../setup-runner.ts";
import type { cloudflareSetup } from "./cloudflare-steps.ts";
import { setupCloudflareTunnel } from "./cloudflare-tunnel.ts";
import { cloudflareResourceSetup } from "./cloudflare-resource-steps.ts";
import { webhookRouteStep, type PlannedWebhookRoute } from "./webhook-route.ts";

const cloudflareDirectory = (environment: ConfigEnvironment, nodeId: string) => join(dirname(resolveSetupLockPath(environment)), "setup-cloudflare", nodeId);
const completionPath = (directory: string) => join(directory, "completed.json");

export async function recoverConnectAnswers(local: Extract<SetupAnswers, { hostMode: "local" }>, config: CairnConfig,
  environment: ConfigEnvironment, read: (path: string) => Promise<unknown>): Promise<SetupAnswers> {
  const path = completionPath(cloudflareDirectory(environment, local.nodeId));
  const refusal = `Cannot recover Cloudflare setup from ${path}.`;
  const complete = await read(path).catch((error: unknown) => { throw new SetupStepFailed(refusal, { cause: error }); });
  const { browserHostname, uplinkHostname, webhookHostname, id, credentialsFile } = config.tunnel;
  const access = config.sidecar.access;
  requireSetup(id !== undefined && credentialsFile !== undefined && access?.operatorEmail !== undefined &&
    record(complete) && complete.version === 1 && complete.nodeId === local.nodeId && record(complete.cloudflare) &&
    isDeepStrictEqual(complete.arguments, ["--tunnel-id", id, "--tunnel-credentials-file", credentialsFile,
      "--access-team-domain", access.teamDomain, "--access-audience-tag", access.audienceTag]) &&
    complete.cloudflare.browserHostname === browserHostname && complete.cloudflare.uplinkHostname === uplinkHostname &&
    complete.cloudflare.webhookHostname === webhookHostname && complete.cloudflare.allowedEmail === access.operatorEmail, refusal);
  return parseSetupAnswers({ ...local, hostMode: "web-address", cloudflare: complete.cloudflare,
    destination: { ...local.destination, browserOrigin: `https://${browserHostname}`, uplinkUrl: `wss://${uplinkHostname}${CONNECTOR_UPLINK_PATH}` } });
}

export function cloudflareSetupFlow(options: {
  answers: SetupAnswers;
  environment: ConfigEnvironment;
  platform: NodeJS.Platform;
  timing?: (line: string) => void;
  beforeWrite?: () => Promise<unknown>;
  verifyLive?: boolean;
  writeOperations?: ConfigWriteOperations;
  readiness: Pick<ReturnType<typeof cloudflareSetup>, "steps" | "getReadiness">;
  plannedWebhookRoute: PlannedWebhookRoute;
}) {
  const { answers, readiness } = options;
  if (answers.role === "member") return { steps: readiness.steps,
    hostInstallArguments: (): Promise<string[]> => Promise.reject(new Error("Host Cloudflare answers are required.")) };
  if (answers.cloudflare === undefined) throw new Error("Host Cloudflare answers are required.");
  const directory = cloudflareDirectory(options.environment, answers.nodeId);
  const files = tunnelFiles(directory, options.platform, options.beforeWrite, options.writeOperations);
  const progress = bindInstallProgress();
  const completedPath = completionPath(directory);
  let resumed = false;
  let saved: string[] | undefined;
  let initialized = false;
  async function readRecorded(path: string, signal?: AbortSignal): Promise<unknown> {
    try { return await installWait({ progress, signal }, "reading Cloudflare setup state", admissionClock, () => files.read(path)); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; return {}; }
  }
  async function recordedArguments(signal?: AbortSignal): Promise<string[] | undefined> {
    if (initialized || options.verifyLive === true) return saved;
    initialized = true;
    const complete = await readRecorded(completedPath, signal);
    if (record(complete) && complete.version === 1 && isDeepStrictEqual(complete.cloudflare, answers.cloudflare)
      && complete.nodeId === answers.nodeId && Array.isArray(complete.arguments)
      && complete.arguments.length === 8 && complete.arguments.every(value => typeof value === "string")) {
      const values = complete.arguments;
      if (values[0] === "--tunnel-id" && tunnelId(values[1]) && values[2] === "--tunnel-credentials-file"
        && values[3] === join(directory, "credentials.json") && values[4] === "--access-team-domain"
        && setupHostname(values[5]) && values[6] === "--access-audience-tag" && /^[a-f0-9]{64}$/i.test(values[7]!)) saved = values;
    }
    if (saved !== undefined) {
      const credentials = await readRecorded(join(directory, "credentials.json"), signal);
      if (!record(credentials) || credentials.TunnelID !== saved[1] || !accountId(credentials.AccountTag) || !tunnelSecret(credentials.TunnelSecret)) saved = undefined;
    }
    if (complete !== undefined && complete !== null && saved === undefined) await installWait({ progress, signal }, "saving Cloudflare setup state", admissionClock, () => files.write(completedPath, null, true));
    resumed = saved !== undefined;
    return saved;
  }
  const tunnel = setupCloudflareTunnel(readiness.getReadiness, {
    zoneName: answers.cloudflare.domain, nodeId: answers.nodeId, platform: options.platform,
    directory,
    ...(options.beforeWrite === undefined ? {} : { beforeWrite: options.beforeWrite }),
    ...(options.writeOperations === undefined ? {} : { writeOperations: options.writeOperations }),
  });
  const resources = cloudflareResourceSetup({ readiness: readiness.getReadiness, tunnel: tunnel.result });
  const hostInstallArguments = async (signal?: AbortSignal) => {
    const phases = options.timing === undefined ? undefined : installPhases("setup", options.timing);
    phases?.mark("cloudflare argument preparation");
    let exit = "error";
    try {
      const previous = await recordedArguments(signal);
      if (previous !== undefined) { exit = "0"; return previous; }
      const result = await verifyAndSave(signal);
      exit = "0"; return result;
    }
    finally { phases?.end(exit); }
  };
  async function verifyAndSave(signal?: AbortSignal): Promise<string[]> {
    const result = await resources.hostInstallArguments(answers, signal);
    try { await installWait({ progress, signal }, "saving Cloudflare setup state", admissionClock, () => files.write(completedPath, { version: 1, nodeId: answers.nodeId, cloudflare: answers.cloudflare, arguments: result }, true)); }
    catch (error) {
      if (error instanceof ConfigPublicationError) throw error;
      throw new SetupStepFailed("Cannot save Cloudflare setup completion.", { cause: error });
    }
    saved = result;
    return result;
  }
  const handoff: SetupStep<SetupAnswers> = {
    id: "cloudflare-install-arguments", applies: () => true,
    check: async (_context, signal) => { await verifyAndSave(signal); return { state: "done-and-ours" }; },
    action: () => Promise.reject(new Error("Verify Cloudflare resources before installing.")),
  };
  const route = webhookRouteStep(readiness.getReadiness, options.plannedWebhookRoute);
  const original = [...readiness.steps, route, tunnel.step, ...resources.steps, handoff];
  // A completion record skips Cloudflare work already done, never the webhook route check or the reads it needs.
  const alwaysChecked: readonly SetupStep<SetupAnswers>[] = answers.cloudflare.webhookHostname === undefined ? [] : [...readiness.steps, route];
  const steps = original.map(step => alwaysChecked.includes(step) ? step : { ...step, check: async (context: SetupContext<SetupAnswers>, signal: AbortSignal) =>
    await recordedArguments(signal) === undefined ? step.check(context, signal) : { state: "done-and-ours" as const } });
  async function repair(context: SetupContext<SetupAnswers>, handoffs: SetupHandoffs, signal: AbortSignal): Promise<void> {
    if (!resumed) return;
    resumed = false;
    await installWait({ progress, signal }, "saving Cloudflare setup state", admissionClock, () => files.write(completedPath, null, true));
    for (const step of original) {
      if (!step.applies(context)) continue;
      let reading = await step.check(context, signal);
      if (reading.state === "absent") { await step.action(context, handoffs, signal); reading = await step.check(context, signal); }
      if (reading.state !== "done-and-ours") throw new Error("reason" in reading ? reading.reason : "Cloudflare repair did not finish.");
    }
  }
  return { steps, hostInstallArguments, repair };
}
