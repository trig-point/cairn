import { githubOwnerSchema } from "./github-access.ts";

// No `u` flag: with it, `i` would also match letters such as the Kelvin sign that lowercase into ASCII.
const GITHUB_REPOSITORY = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)?([a-z0-9-]+)\/([a-z0-9_.-]+)$/i;

/**
 * The one key for a GitHub repository, lowercase `owner/repo`, from a slug or an https or ssh GitHub address,
 * with or without `.git`. Undefined for any other host or form.
 */
export function normalizeRepositoryKey(input: string): string | undefined {
  const [, ownerPart, namePart] = GITHUB_REPOSITORY.exec(input) ?? [];
  if (ownerPart === undefined || namePart === undefined) return undefined;
  const owner = githubOwnerSchema.safeParse(ownerPart);
  const name = namePart.toLowerCase().replace(/\.git$/, "");
  return owner.success && name !== "" && name !== "." && name !== ".." ? `${owner.data}/${name}` : undefined;
}
