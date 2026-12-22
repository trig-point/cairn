import { GITHUB_WEB_ORIGIN } from "./config-values.ts";
import { githubOwnerSchema } from "./github-access.ts";

// No `u` flag: with it, `i` would also match letters such as the Kelvin sign that lowercase into ASCII.
const HOST = new URL(GITHUB_WEB_ORIGIN).host.replaceAll(".", String.raw`\.`);
const GITHUB_REPOSITORY = new RegExp(`^(?:https://${HOST}/|ssh://git@${HOST}/|git@${HOST}:)?([a-z0-9-]+)/([a-z0-9_.-]+)$`, "i");

/**
 * The one key for a GitHub repository, lowercase `owner/repo`, from a slug or an https or ssh GitHub address,
 * with or without one `.git`. Undefined for any other host or form.
 */
export function normalizeRepositoryKey(input: string): string | undefined {
  const [, ownerPart, namePart] = GITHUB_REPOSITORY.exec(input) ?? [];
  if (ownerPart === undefined || namePart === undefined) return undefined;
  const owner = githubOwnerSchema.safeParse(ownerPart);
  const name = namePart.toLowerCase().replace(/\.git$/, "");
  // A second `.git` would leave a key that normalizes to a different one.
  return owner.success && !name.endsWith(".git") && name !== "" && name !== "." && name !== ".." ? `${owner.data}/${name}` : undefined;
}
