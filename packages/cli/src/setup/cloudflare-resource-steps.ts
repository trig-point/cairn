import { bindInstallProgress, installWait } from "../install-progress.ts";
import { admissionClock } from "../admission-probe.ts";
import { setupHostnames, type SetupAnswers } from "../setup-answer-schema.ts";
import type { SetupStep } from "../setup-runner.ts";
import type { CloudflareReadiness } from "./cloudflare-steps.ts";
import { checkCloudflareDns, createCloudflareDns, checkCloudflareAccess, createCloudflareAccess, type CloudflareResources, type SetupTunnel } from "./cloudflare-resources.ts";

export function cloudflareResourceSetup(options: {
  readiness: (zoneName: string, signal?: AbortSignal) => Promise<CloudflareReadiness>;
  tunnel: (readiness: CloudflareReadiness, signal?: AbortSignal) => Promise<SetupTunnel>;
}) {
  const progress = bindInstallProgress();
  async function input(answers: SetupAnswers, signal?: AbortSignal): Promise<CloudflareResources> {
    if (answers.role !== "host" || answers.cloudflare === undefined) throw new Error("Host Cloudflare answers are required.");
    const readiness = await options.readiness(answers.cloudflare.domain, signal);
    signal?.throwIfAborted();
    return { ...readiness, ...await options.tunnel(readiness, signal),
      ...answers.cloudflare, hostNode: answers.nodeId };
  }
  const applies: SetupStep<SetupAnswers>["applies"] = ({ answers }) => answers.role === "host";
  const steps: SetupStep<SetupAnswers>[] = (["browserHostname", "uplinkHostname", "relayHostname", "webhookHostname"] as const).map((key) => ({
    id: `cloudflare-dns-${key}`,
    applies: (context) => applies(context) && context.answers.cloudflare?.[key] !== undefined,
    check: async ({ answers }, signal) => {
      const values = await input(answers, signal);
      return installWait({ progress, signal }, "checking Cloudflare DNS", admissionClock, () => checkCloudflareDns(values, values[key]!, signal));
    },
    action: async ({ answers }, handoffs, signal) => {
      const values = await input(answers, signal);
      const result = await installWait({ progress, signal }, "creating Cloudflare DNS", admissionClock, endLine => createCloudflareDns(values, values[key]!, signal, (line) => { endLine(); handoffs.notice?.(`cloudflare-dns-${key}: ${line}`); }));
      if (result.state !== "done-and-ours") throw new Error(result.reason);
    },
  }));
  steps.push({ id: "cloudflare-access", applies,
    check: async ({ answers }, signal) => {
      const values = await input(answers, signal);
      return installWait({ progress, signal }, "checking Cloudflare Access", admissionClock, () => checkCloudflareAccess(values, signal));
    },
    action: async ({ answers }, _handoffs, signal) => {
      const values = await input(answers, signal);
      const result = await installWait({ progress, signal }, "creating Cloudflare Access", admissionClock, () => createCloudflareAccess(values, signal));
      if (result.state !== "done-and-ours") throw new Error(result.reason);
    },
  });
  async function hostInstallArguments(answers: SetupAnswers, signal?: AbortSignal): Promise<string[]> {
    const values = await input(answers, signal);
    for (const hostname of setupHostnames(values)) {
      const dns = await installWait({ progress, signal }, "checking Cloudflare DNS", admissionClock, () => checkCloudflareDns(values, hostname, signal));
      if (dns.state !== "done-and-ours") throw new Error(dns.reason);
    }
    const access = await installWait({ progress, signal }, "checking Cloudflare Access", admissionClock, () => checkCloudflareAccess(values, signal));
    if (access.state !== "done-and-ours") throw new Error(access.reason);
    return ["--tunnel-id", values.tunnelId, "--tunnel-credentials-file", values.credentialsPath,
      "--access-team-domain", access.value.teamDomain, "--access-audience-tag", access.value.audienceTag];
  }
  return { steps, hostInstallArguments };
}
