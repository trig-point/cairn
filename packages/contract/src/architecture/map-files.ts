/** Where a repository keeps its map, relative to its root. */
export const REPOSITORY_MAP_FILE = ".cairn/architecture.json";

/** The most one repository's read may take. Cairn's own map is 61 KB over 89 files of 2.7 MB, the largest 347 KB. */
export const MAP_FILE_LIMITS = {
  /** One stored copy can hold no more than this either. */
  mapBytes: 256 * 1024,
  pointerFiles: 200,
  fileBytes: 512 * 1024,
  totalBytes: 8 * 1024 * 1024,
} as const;
