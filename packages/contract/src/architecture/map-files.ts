/** Where a repository keeps its map, relative to its root. */
export const REPOSITORY_MAP_FILE = ".cairn/architecture.json";
/** The head branch of the pull request that adds a repository's first map. */
export const REPOSITORY_MAP_BRANCH = "agent/architecture-map";

/** The most one repository's read may take. Cairn's own map is 61 KB over 89 files of 2.7 MB, the largest 347 KB. */
export const MAP_FILE_LIMITS = {
  /** One stored copy can hold no more than this either. */
  mapBytes: 256 * 1024,
  pointerFiles: 200,
  /** Where GitHub cuts a file's text, not a choice of ours: a longer file cannot be read. */
  fileBytes: 512_000,
  totalBytes: 8 * 1024 * 1024,
} as const;
