import { GROK_ACCOUNT_NAME, PAID_KEY_PREFIX } from "@cairn/contract";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { forcePrefixes, guarded, paidKeyNames, prefixesForcedAt, read, setAutoGuard } from "./cliproxy-endpoints.ts";
import { CLIPROXY_CODEX_KEYS_PATH, cliproxyReadFailure, type CliproxyManagement } from "./cliproxy-management.ts";

type Entry = Record<string, unknown>;

/** No model list: the balancer uses its own list of Codex models. */
const paidEntry = (name: string, key: string): Entry => ({
  name: PAID_KEY_PREFIX + name, prefix: PAID_KEY_PREFIX + name, "base-url": "https://api.openai.com/v1",
  "disable-cooling": true, "request-retry": 0,
  // Otherwise the balancer adds an image tool, billed to this key, that Codex did not ask for.
  "disable-image-generation": "passthrough",
  keys: [{ "api-key": key, "proxy-url": "direct" }],
});

/** Compared by value, whatever order the balancer returns the fields in. */
const canonical = (value: unknown): string => JSON.stringify(value, (_, held: unknown) => held !== null && typeof held === "object"
  && !Array.isArray(held) ? Object.fromEntries(Object.entries(held).sort(([left], [right]) => left < right ? -1 : 1)) : held);

const storedKeys = (groups: readonly Entry[]): unknown[] => groups.flatMap(group => Array.isArray(group.keys) ? group.keys as unknown[] : [])
  .map(key => (key as Entry | null)?.["api-key"]);

/**
 * The paid OpenAI keys kept in the Gemini balancer, each reached only as `paid-<name>/<model>`.
 * Once a key is sent, the only answers are added and unconfirmed. `sent` is called as a removal's write leaves.
 */
export function createCliproxyPaidKeys(manage: CliproxyManagement, report: (reason: string) => void = () => undefined) {
  const list = async (signal?: AbortSignal): Promise<string[]> => paidKeyNames((await read(manage, signal)).codex!);

  /** A reply can be lost or wrong either way, so the list that follows is what counts. */
  async function put(body: readonly Entry[], etag: string, signal: AbortSignal | undefined, done: (groups: readonly Entry[]) => boolean): Promise<boolean> {
    // Fixed words only: an error from the balancer can quote what it was sent.
    const write = await manage({ method: "PUT", path: CLIPROXY_CODEX_KEYS_PATH, ifMatch: etag, body }, signal).then(
      reply => reply.status === 200 ? "write-answered" : `write-http-${String(reply.status)}`,
      (error: unknown) => `write-${cliproxyReadFailure(error)}`,
    );
    try {
      if (done((await read(manage, signal)).codex!)) return true;
      report(`${write}, not-listed`);
    } catch (error) {
      report(`${write}, read-${cliproxyReadFailure(error)}`);
    }
    return false;
  }

  return {
    list,
    add: async (name: string, key: string, signal: AbortSignal | undefined):
    Promise<"added" | "unconfirmed" | "name-taken" | "already-added" | "conflict"> => {
      if (name === GROK_ACCOUNT_NAME) return "name-taken";
      const first = await read(manage, signal);
      if (first.prefixes!.has(PAID_KEY_PREFIX + name)) return "name-taken";
      if (storedKeys(first.codex!).some(held => typeof held === "string" && machineSecretHash(held) === machineSecretHash(key))) return "already-added";
      // Both keep a model name without a prefix away from the key, so they stand before it does.
      await forcePrefixes(manage, first, signal);
      await setAutoGuard(manage, signal);
      // The key is written with the ETag of the read that saw the flag, the guard and the names.
      const before = await read(manage, signal);
      if (!guarded(before) || !await prefixesForcedAt(manage, before.etag, signal)) return "conflict";
      if (before.prefixes!.has(PAID_KEY_PREFIX + name)) return "name-taken";
      const entry = paidEntry(name, key);
      const added = await put([...before.codex!, entry], before.etag, signal,
        groups => groups.some(group => canonical(group) === canonical(entry)));
      return added ? "added" : "unconfirmed";
    },
    remove: async (name: string, signal: AbortSignal | undefined, sent: () => void): Promise<"removed" | "unconfirmed"> => {
      const before = await read(manage, signal);
      const prefix = PAID_KEY_PREFIX + name;
      const kept = before.codex!.filter(group => group.prefix !== prefix);
      if (kept.length !== before.codex!.length) {
        sent();
        if (!await put(kept, before.etag, signal, groups => !groups.some(group => group.prefix === prefix))) return "unconfirmed";
      }
      // After the removal, so a guard that cannot be stored never keeps a key.
      await setAutoGuard(manage, signal);
      return "removed";
    },
  };
}
