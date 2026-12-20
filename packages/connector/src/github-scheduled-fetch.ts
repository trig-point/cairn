import { randomBytes } from "node:crypto";
import { get } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { GITHUB_HOST, loadConfig } from "@cairn/contract/config";
import {
  GIT_RELAY_AUTH_REFUSAL, GIT_RELAY_CHALLENGE, GIT_RELAY_PATH, gitRelayAccess, matchesGitRelayProof, scheduledGitTarget, schedulerRelayProof,
} from "./github-git-relay.ts";
import { findRelayGit, originRemote, originUrlKey, readGitRelayRoute, repairPrimaryGitRelayInclude } from "./github-lane-environment.ts";
import { invokeRelayGit, relayGitEnvironment } from "./github-relay-git.ts";
import { loadSpawnRelayKey } from "./spawn-relay-client.ts";

class ScheduledFetchError extends Error {}

function refuse(classification: string, detail: string): never {
  throw new ScheduledFetchError(`${classification}: ${detail}`);
}

async function checkedInstallation(environment: NodeJS.ProcessEnv) {
  try {
    const config = (await loadConfig({ environment, onWarning: () => undefined })).connector;
    if (config === undefined) return refuse("relay-unavailable", "Cairn connector is not configured.");
    const { stateRoot } = config.paths;
    const include = join(stateRoot, "lane-bin", "gitconfig");
    return { stateRoot, include, credentialPath: config.uplink.credentialPath, reviewRuntimeRepository: config.scheduledReviewRepository };
  } catch (error) {
    if (error instanceof ScheduledFetchError) throw error;
    return refuse("relay-unavailable", "Cannot read the Cairn installation.");
  }
}

async function verifyRelay(port: number, access: string): Promise<void> {
  const challenge = randomBytes(16).toString("hex");
  const verified = await new Promise<boolean>(resolve => {
    get(`http://127.0.0.1:${port}${GIT_RELAY_CHALLENGE}${challenge}`, { signal: AbortSignal.timeout(5000), agent: false }, response => {
      if (response.statusCode !== 200 || response.headers["content-length"] !== "65") {
        response.destroy();
        resolve(false);
        return;
      }
      void text(response).then(body => resolve(matchesGitRelayProof(body.trim(), schedulerRelayProof(access, port, challenge))), () => resolve(false));
    }).once("error", () => resolve(false));
  });
  if (!verified) refuse("relay-unavailable", "Cairn GitHub relay did not verify its route.");
}

function fetchFailure(stderr: string): never {
  if (stderr.includes(GIT_RELAY_AUTH_REFUSAL)) refuse("local-authorization-refused", "Cairn GitHub relay refused this fetch.");
  if (/GitHub (?:Git relay unavailable|relay unavailable)|Failed to connect|Could not connect/iu.test(stderr)) {
    refuse("relay-unavailable", "Cairn GitHub relay is unavailable.");
  }
  if (/No GitHub token for|GitHub (?:token unavailable|rejected the Git request|transport unavailable)/u.test(stderr)) {
    refuse("upstream-git-error", "GitHub credentials or request failed.");
  }
  return refuse("git-fetch-error", "Git could not complete the scheduled fetch.");
}

export async function scheduledGitFetch(target: string | undefined, cwd = process.cwd(), environment = process.env): Promise<void> {
  if (target !== "agent-config" && target !== "review-runtime") refuse("usage", "cairn-connector scheduled-fetch <agent-config|review-runtime>");
  const { stateRoot, include, credentialPath, reviewRuntimeRepository } = await checkedInstallation(environment);
  const scheduled = scheduledGitTarget(target, reviewRuntimeRepository);
  if (scheduled === undefined) refuse("review-repository-unconfigured", "Set connector.scheduledReviewRepository in the Cairn installation.");
  const { repository, branch } = scheduled;
  const program = await findRelayGit(stateRoot, environment);
  if (program === undefined) return refuse("git-unavailable", "Git is required on PATH.");
  const clean = Object.fromEntries(Object.entries(environment).filter(([name]) =>
    !/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|EXEC_PATH|ALLOW_PROTOCOL|PROTOCOL_FROM_USER|SSH_COMMAND|CONFIG_PARAMETERS)$/iu.test(name)));
  const run = async (args: readonly string[], env: NodeJS.ProcessEnv) => {
    const child = invokeRelayGit(program, args, env, cwd, "ignore");
    const [stdout, stderr, status] = await Promise.all([text(child.stdout), text(child.stderr), child.closed]);
    return { stdout, stderr, status };
  };
  const base = relayGitEnvironment(clean, []);
  const checked = async (args: readonly string[], missingStatus?: number, env = base) => {
    const result = await run(args, env).catch(() => refuse("git-unavailable", "Cannot run Git."));
    if (result.status === 0) return result.stdout;
    if (result.status === missingStatus) return undefined;
    return refuse("git-config-error", "Cannot read or repair checkout Git configuration.");
  };
  await repairPrimaryGitRelayInclude(include, checked).catch((error: unknown) => {
    if (error instanceof ScheduledFetchError) throw error;
    refuse("relay-unavailable", "Cannot read the Cairn GitHub relay route.");
  });
  const port = await readGitRelayRoute(include).catch(() => refuse("relay-unavailable", "Cannot read the Cairn GitHub relay route."));
  if (port === "retired") return refuse("relay-retired", "Cairn GitHub relay is retired.");
  if (port === undefined) return refuse("relay-unavailable", "Cairn GitHub relay route is missing or invalid.");
  const relay = `http://127.0.0.1:${port}${GIT_RELAY_PATH}`;
  const origin = (await checked(["config", "--includes", "--null", "--get-all", originUrlKey], 1))?.split("\0");
  const upstream = `https://${GITHUB_HOST}/`;
  const raw = origin?.length === 2 && origin[1] === "" ? origin[0] : undefined;
  const normalized = raw?.toLowerCase();
  if (raw === undefined || normalized !== upstream + repository && normalized !== upstream + repository + ".git") {
    return refuse("unexpected-origin", "Set origin to the approved HTTPS GitHub repository.");
  }
  const destination = relay + raw.slice(upstream.length);
  const settings = [
    [`url.${relay}.insteadOf`, upstream],
    [`url.${destination}.insteadOf`, destination],
    ["credential.helper", ""], ["credential.interactive", "false"],
    [`http.${destination}.proxy`, ""], [`http.${destination}.followRedirects`, "false"],
    [`http.${destination}.extraHeader`, ""],
    ["protocol.allow", "never"], ["protocol.http.allow", "always"],
    ["core.hooksPath", process.platform === "win32" ? "NUL" : "/dev/null"], ["core.fsmonitor", "false"],
  ] as const;
  const routed = relayGitEnvironment(clean, settings);
  const effective = await checked(["remote", "get-url", "--all", originRemote], undefined, routed);
  const explicit = await checked(["ls-remote", "--get-url", destination], undefined, routed);
  if (effective?.trim() !== destination || explicit?.trim() !== destination) {
    return refuse("conflicting-rewrite", "Remove the conflicting GitHub URL rewrite.");
  }
  const access = await loadSpawnRelayKey(credentialPath, stateRoot).then(key => gitRelayAccess(key).scheduler,
    () => refuse("local-authorization-refused", "Cairn could not read the private machine credential."));
  await verifyRelay(port, access);
  const proof = schedulerRelayProof(access, port, "fetch");
  const env = relayGitEnvironment({ ...clean, GIT_ALLOW_PROTOCOL: "http" },
    [...settings, [`http.${destination}.extraHeader`, "Authorization: Cairn " + proof]]);
  // Fetch the checked URL directly to avoid origin-specific helpers and proxy settings.
  const result = await run([
    "-c", "transfer.bundleURI=false", "-c", "fetch.bundleURI=",
    "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-maintenance",
    destination, `+refs/heads/${branch}:refs/agent-config-sync/${branch}`,
  ], env).catch(() => refuse("git-unavailable", "Cannot run Git."));
  if (result.status !== 0) fetchFailure(result.stderr);
}
