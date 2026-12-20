import type { GithubRepository } from "./backup/git.ts";

export type CorpusVisibilitySource = (repository: GithubRepository) => Promise<number | null>;
