import { createHmac, randomBytes } from "node:crypto";
import type { ProviderAccountsResult, ProviderAccountsUnavailable } from "@cairn/contract";
import { MAX_PROVIDER_USAGE_ACCOUNTS, MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import type { DockerRunner } from "../model-gateway/docker-exec.ts";
import { TEAMCLAUDE_ACCOUNTS_SCRIPT } from "../model-gateway/scripts/teamclaude-accounts.ts";
import type { ProviderAccountsPort } from "./codex-lb-accounts.ts";
import { teamClaudeAccountRow } from "./teamclaude-usage.ts";
import { record, sortByDisplayLabel, usageDisplayLabel } from "./usage-source.ts";

type ClaudeAccountsPort = Pick<ProviderAccountsPort, "list">;
/** The accounts this gateway serves, by balancer. */
export type BalancerAccounts = Readonly<{ claude?: ClaudeAccountsPort; codex?: ProviderAccountsPort }>;

const DOCKER_CAP_MILLISECONDS = 5_000;
const SCRIPT_CAP_MILLISECONDS = 15_000;
const SCRIPT_INPUT = {
  configModule: "/app/src/config.js", configPath: "/data/teamclaude.json", statusUrl: "http://127.0.0.1:3456/teamclaude/status",
};

const unavailable = (reason: ProviderAccountsUnavailable): ProviderAccountsResult => ({ status: "unavailable", reason });

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * The Claude accounts of the TeamClaude this machine's gateway runs, read inside its container. A handle is an HMAC of
 * the config entry's stored id under a key that lives as long as this process.
 */
export function createClaudeAccounts({ docker, onDiagnostic, now = Date.now }: Readonly<{
  docker: DockerRunner; onDiagnostic: (message: string) => void; now?: () => number;
}>): ClaudeAccountsPort {
  const handleKey = randomBytes(32);

  /** The running container's ID, or why its accounts cannot be read. Only the current pin takes the script. */
  async function container(signal: AbortSignal): Promise<string | ProviderAccountsResult> {
    const inspect = async (argumentsList: readonly string[]) => await docker(argumentsList, undefined, DOCKER_CAP_MILLISECONDS, signal);
    const found = await inspect(["container", "inspect", "--format", "{{.Id}} {{.State.Running}} {{.Image}}", MODEL_GATEWAY_CONTAINER_NAMES.claude]);
    const [id, running, image] = found.stdout.trim().split(" ");
    // 124 and 127: Docker was killed at its cap or could not be reached, which says nothing about TeamClaude.
    if (found.exitCode === 124 || found.exitCode === 127) return unavailable("read-failed");
    if (found.exitCode !== 0 || running !== "true" || !/^[a-f0-9]{64}$/u.test(id ?? "")) return unavailable("not-teamclaude");
    const digests = await inspect(["image", "inspect", "--format", "{{json .RepoDigests}}", image!]);
    const list = parsed(digests.stdout);
    if (digests.exitCode !== 0 || !Array.isArray(list)) return unavailable("read-failed");
    if (list.includes(MODEL_GATEWAY_IMAGES.claude.repoDigest)) return id!;
    return unavailable(MODEL_GATEWAY_IMAGES.claude.earlier.some((pin) => list.includes(pin.repoDigest)) ? "unsupported" : "not-teamclaude");
  }

  async function read(signal: AbortSignal): Promise<ProviderAccountsResult> {
    const id = await container(signal);
    if (typeof id !== "string") return id;
    const run = await docker(["exec", "-i", "--user", "1000:1000", id, "node", "--input-type=module", "-"],
      `const INPUT = ${JSON.stringify(SCRIPT_INPUT)};\n${TEAMCLAUDE_ACCOUNTS_SCRIPT}`, SCRIPT_CAP_MILLISECONDS, signal);
    const reply = record(parsed(run.stdout));
    if (run.exitCode !== 0 || reply === undefined) return unavailable("read-failed");
    const refused = reply.refused;
    if (refused === "not-teamclaude" || refused === "authentication-failed") return unavailable(refused);
    const { accounts, rows } = reply;
    if (refused !== undefined || !Array.isArray(accounts) || !Array.isArray(rows)) return unavailable("read-failed");
    if (accounts.length > MAX_PROVIDER_USAGE_ACCOUNTS) return unavailable("too-large");
    const observedAt = now();
    const stored = accounts.map((account) => record(account) ?? {});
    const listed = stored.map((account, index) => {
      // Status rows carry no id, so a row joins its entry only by a name no other entry or row holds.
      const named = rows.map(record).filter((row) => row?.name === account.name);
      const alone = account.name !== "" && stored.filter((other) => other.name === account.name).length === 1 && named.length === 1;
      const identity = typeof account.id === "string" ? account.id : `${index}\0${String(account.name)}`;
      return {
        handle: createHmac("sha256", handleKey).update(identity).digest("base64url"),
        displayLabel: usageDisplayLabel(account.name, Array.isArray(account.identities) ? account.identities : [], []),
        ...(alone ? teamClaudeAccountRow(named[0]!, observedAt)
          : { accountState: "unknown", fiveHour: { status: "unavailable" }, weekly: { status: "unavailable" } } as const),
      };
    });
    sortByDisplayLabel(listed);
    return { status: "available", observedAt: new Date(observedAt).toISOString(), accounts: listed };
  }

  return {
    async list(signal) {
      let outcome = "failed";
      try {
        const result = await read(signal);
        outcome = result.status === "available" ? "ok" : result.status === "unavailable" ? result.reason : result.status;
        return result;
      } finally {
        onDiagnostic(`provider accounts: claude list ended: ${outcome}`);
      }
    },
  };
}
