import { BACKUP_GITHUB_META_URL, BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { anonymousInfoRefsUrl, type GithubRepository } from "./git.ts";

/**
 * Anonymous visibility has three answers: 200 is public, 401 is not public (private or missing; a
 * successful SSH `ls-remote` with the job's key then proves it exists), and anything else, including
 * no response, is unknown. Only `private` lets a run continue.
 */
type Visibility = "public" | "private" | "unknown";
/** `localRemote` is the job's test seam; a local bare repository is published nowhere. */
export type VisibilityClassifier = (repository: GithubRepository, localRemote: string | null) => Promise<Visibility>;

type Fetch = (url: string, init: RequestInit) => Promise<Pick<Response, "status" | "text">>;

const NETWORK_BUDGET_MILLISECONDS = 30_000;

function visibilityFromStatus(status: number): Visibility {
  if (status === 200) return "public";
  if (status === 401) return "private";
  return "unknown";
}

export function createGithubVisibilityClassifier(fetchImpl: Fetch = fetch): VisibilityClassifier {
  return async (repository, localRemote) => {
    if (localRemote !== null) return "private";
    try {
      const response = await fetchImpl(anonymousInfoRefsUrl(repository), {
        redirect: "manual",
        signal: AbortSignal.timeout(NETWORK_BUDGET_MILLISECONDS),
      });
      return visibilityFromStatus(response.status);
    } catch {
      return "unknown";
    }
  };
}

export type KnownHostsSource = () => Promise<string>;

const HOST_KEY_PATTERN = /^(?:ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) [A-Za-z0-9+/]+={0,2}$/u;

/** GitHub's published SSH host keys as a known-hosts file; refuses a body that yields no key. */
function knownHostsFromMeta(body: string, requireEd25519: boolean): string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Error("the GitHub meta response is not JSON");
  }
  const keys = typeof value === "object" && value !== null ? (value as { ssh_keys?: unknown }).ssh_keys : undefined;
  if (!Array.isArray(keys)) throw new Error("the GitHub meta response lists no ssh_keys");
  const lines = keys.filter((key): key is string => typeof key === "string" && HOST_KEY_PATTERN.test(key));
  if (lines.length === 0 || lines.length !== keys.length) {
    throw new Error("the GitHub meta response has a missing or unrecognized ssh host key");
  }
  if (requireEd25519 && !lines.some((key) => key.startsWith("ssh-ed25519 "))) throw new Error("the GitHub meta response has no ed25519 host key");
  return `${lines.map((key) => `${BACKUP_GITHUB_SSH_HOST} ${key}`).join("\n")}\n`;
}

export function createGithubKnownHostsSource(fetchImpl: Fetch = fetch, requireEd25519 = false): KnownHostsSource {
  return async () => {
    const response = await fetchImpl(BACKUP_GITHUB_META_URL, { signal: AbortSignal.timeout(NETWORK_BUDGET_MILLISECONDS) });
    if (response.status !== 200) throw new Error(`the GitHub meta endpoint answered ${String(response.status)}`);
    return knownHostsFromMeta(await response.text(), requireEd25519);
  };
}
