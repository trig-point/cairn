import { DirectoryListing, type DirectoryFileSystem } from "@cairn/herdr-client";

export class ConnectorDirectoryListing extends DirectoryListing {
  readonly #rootPath: string | undefined;

  public constructor(
    nodeId: string,
    rootPath: string | undefined,
    fileSystem?: DirectoryFileSystem,
  ) {
    super(nodeId, rootPath, fileSystem);
    this.#rootPath = rootPath;
  }

  public hasConfiguredRoot(): boolean {
    return this.#rootPath !== undefined;
  }
}

export type { DirectoryFileSystem, DirectoryHandle, DirectoryListingPort } from "@cairn/herdr-client";
