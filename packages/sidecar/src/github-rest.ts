/** GitHub's REST requests, and the one pause they share after a rate limit or a refusal. */
import { GITHUB_API_ORIGIN } from "@cairn/contract/config";
import { githubLimitEnd, namesRateLimit, readGitHubBody, SECONDARY_LIMIT_MINIMUM_MS } from "./tracked-work-limits.ts";

/** What a fine-grained key is given or refused one at a time. */
export type GitHubRestResource = "actions" | "branches" | "contents" | "rulesets";
export type GitHubRestReply = Readonly<{ body: unknown }> | Readonly<{ failure: string; error?: unknown }>;

const refusalMessage = (refusal: Awaited<ReturnType<typeof readGitHubBody>>): unknown =>
  "text" in refusal ? refusal.text : "body" in refusal ? (refusal.body as { message?: unknown } | null)?.message : undefined;
export class GitHubRest {
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;
  readonly #paused = new Map<string, Readonly<{ until: number; failure: string }>>();

  constructor(fetchRequest: typeof fetch, now: () => Date) {
    this.#fetch = fetchRequest;
    this.#now = now;
  }

  /** Why this owner's requests for the resource are paused, if they are. */
  held(owner: string, resource: GitHubRestResource): string | undefined {
    const pauses = [this.#paused.get(owner), this.#paused.get(`${owner} ${resource}`)];
    return pauses.find((pause) => pause !== undefined && pause.until > this.#now().getTime())?.failure;
  }

  async get(owner: string, token: string, resource: GitHubRestResource, path: string, signal: AbortSignal): Promise<GitHubRestReply> {
    try {
      const response = await this.#fetch(`${GITHUB_API_ORIGIN}${path}`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
        redirect: "error",
        signal,
      });
      let limited = false;
      let planLimited = false;
      if (response.status === 403) {
        const assumeLimit = () => { limited = true; this.#pauseAfter(owner, resource, response, true); };
        signal.addEventListener("abort", assumeLimit, { once: true });
        try {
          if (signal.aborted) assumeLimit();
          else {
            const refusal = await readGitHubBody(response);
            const message = refusalMessage(refusal);
            limited ||= "error" in refusal || namesRateLimit(message);
            planLimited = typeof message === "string" && /^Upgrade to GitHub (?:Pro|Team|Enterprise)(?:,? or make this repository public)? to enable this feature\.?$/iu.test(message);
            if (!planLimited || limited || Number(response.headers.get("retry-after")) > 0 || response.headers.get("x-ratelimit-remaining") === "0") this.#pauseAfter(owner, resource, response, limited);
          }
        } finally {
          signal.removeEventListener("abort", assumeLimit);
        }
      } else this.#pauseAfter(owner, resource, response, false);
      return response.ok ? { body: await response.json() as unknown } : { failure: limited ? "rate-limited" : planLimited ? "plan-limited" : `http-${response.status}` };
    } catch (error) {
      return { failure: "unreachable", error };
    }
  }

  #pause(key: string, until: number, failure: string): void {
    if (until > (this.#paused.get(key)?.until ?? 0)) this.#paused.set(key, { until, failure });
  }

  /** REST requests have a quota apart from GraphQL points, so their limits stop only these requests. */
  #pauseAfter(owner: string, resource: GitHubRestResource, response: Response, limited: boolean): void {
    const now = this.#now().getTime();
    const retryAfter = Number(response.headers.get("retry-after"));
    if (response.headers.get("x-ratelimit-remaining") === "0") {
      const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
      this.#pause(owner, githubLimitEnd(now, reset), "rate-limited");
    } else if (retryAfter > 0 || response.status === 403 || response.status === 429) {
      // A bare 403 is what a key without the right gets, so it holds back only what was refused, and says so.
      const refused = response.status === 403 && !(retryAfter > 0) && !limited;
      this.#pause(refused ? `${owner} ${resource}` : owner,
        githubLimitEnd(now, now + Math.max(retryAfter * 1000 || 0, SECONDARY_LIMIT_MINIMUM_MS)), refused ? "http-403" : "rate-limited");
    }
  }
}
