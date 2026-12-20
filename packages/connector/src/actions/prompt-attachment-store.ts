import { randomUUID } from "node:crypto";
import * as nodeFileSystem from "node:fs/promises";
import { join } from "node:path";
import { promptImageExtension, type PromptImageType } from "@cairn/contract";

/** A written image older than this is removed by the next sweep. */
export const PROMPT_ATTACHMENT_TTL_MILLISECONDS = 24 * 60 * 60 * 1_000;
const PROMPT_ATTACHMENT_SWEEP_INTERVAL_MILLISECONDS = 60 * 60 * 1_000;

export type PromptAttachmentFileSystem = Pick<
  typeof nodeFileSystem,
  "mkdir" | "open" | "readdir" | "stat" | "rm" | "rmdir"
>;

export type PromptImage = Readonly<{ bytes: Uint8Array; imageType: PromptImageType }>;

/** What the executor needs: write a batch for a pane, undo one, and drop a forgotten pane's images. */
export type PromptAttachmentPort = Readonly<{
  write(paneId: string, images: readonly PromptImage[]): Promise<readonly string[]>;
  remove(paths: readonly string[]): Promise<void>;
  forgetPane(paneId: string): Promise<void>;
}>;

class PromptAttachmentWriteError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PromptAttachmentWriteError";
  }
}

export type PromptAttachmentStoreOptions = Readonly<{
  /** `<connector stateRoot>/attachments`. On Windows its files inherit the state root's ACL. */
  root: string;
  /** Wall-clock milliseconds, compared with each file's modification time. */
  now?: () => number;
  fileSystem?: PromptAttachmentFileSystem;
  onDiagnostic?: (message: string, error?: unknown) => void;
}>;

/** Pane ids carry characters Windows refuses in a path, so the directory name encodes them. */
function paneDirectoryName(paneId: string): string {
  return `pane-${Buffer.from(paneId, "utf8").toString("base64url")}`;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

export class PromptAttachmentStore implements PromptAttachmentPort {
  readonly #root: string;
  readonly #now: () => number;
  readonly #fileSystem: PromptAttachmentFileSystem;
  readonly #onDiagnostic: (message: string, error?: unknown) => void;
  // Writes, sweeps and forgets run one at a time, so a sweep never removes a directory a write
  // has just created.
  #tail: Promise<unknown> = Promise.resolve();

  public constructor(options: PromptAttachmentStoreOptions) {
    this.#root = options.root;
    this.#now = options.now ?? (() => Date.now());
    this.#fileSystem = options.fileSystem ?? nodeFileSystem;
    this.#onDiagnostic = options.onDiagnostic ?? (() => undefined);
  }

  #serialized<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    const run = this.#tail.then(operation, operation);
    this.#tail = run.catch(() => undefined);
    return run;
  }

  /**
   * Writes, flushes and closes each image, then reopens it for read and checks its size. Any
   * failure removes every file this call wrote and throws, so the caller types nothing.
   */
  public write(paneId: string, images: readonly PromptImage[]): Promise<readonly string[]> {
    return this.#serialized(async () => {
      const directory = join(this.#root, paneDirectoryName(paneId));
      const written: string[] = [];
      try {
        await this.#fileSystem.mkdir(directory, { recursive: true, mode: 0o700 });
        for (const image of images) {
          const path = join(directory, `${randomUUID()}.${promptImageExtension(image.imageType)}`);
          written.push(path);
          await this.#writeFlushed(path, image.bytes);
          await this.#verifySize(path, image.bytes.byteLength);
        }
        return written;
      } catch (error: unknown) {
        await this.#removeQuietly(written);
        throw new PromptAttachmentWriteError(`could not write a prompt image under ${directory}`, { cause: error });
      }
    });
  }

  async #writeFlushed(path: string, bytes: Uint8Array): Promise<void> {
    const handle = await this.#fileSystem.open(path, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async #verifySize(path: string, expectedBytes: number): Promise<void> {
    const handle = await this.#fileSystem.open(path, "r");
    try {
      const { size } = await handle.stat();
      if (size !== expectedBytes) {
        throw new Error(`read back ${String(size)} bytes, wrote ${String(expectedBytes)}`);
      }
    } finally {
      await handle.close();
    }
  }

  public remove(paths: readonly string[]): Promise<void> {
    return this.#serialized(() => this.#removeQuietly(paths));
  }

  async #removeQuietly(paths: readonly string[]): Promise<void> {
    for (const path of paths) {
      try {
        await this.#fileSystem.rm(path, { force: true });
      } catch (error: unknown) {
        this.#onDiagnostic(`prompt image ${path} was left for the next sweep`, error);
      }
    }
  }

  public forgetPane(paneId: string): Promise<void> {
    return this.#serialized(async () => {
      const directory = join(this.#root, paneDirectoryName(paneId));
      try {
        await this.#fileSystem.rm(directory, { recursive: true, force: true });
      } catch (error: unknown) {
        this.#onDiagnostic(`images of forgotten pane ${paneId} were left for the next sweep`, error);
      }
    });
  }

  /** Removes images past the TTL and empty pane directories; resolves with the files removed. */
  public sweep(): Promise<number> {
    return this.#serialized(async () => {
      const cutoff = this.#now() - PROMPT_ATTACHMENT_TTL_MILLISECONDS;
      let removed = 0;
      for (const directoryName of await this.#listed(this.#root)) {
        const directory = join(this.#root, directoryName);
        const names = await this.#listed(directory);
        let remaining = names.length;
        for (const name of names) {
          if (await this.#removeIfExpired(join(directory, name), cutoff)) {
            removed += 1;
            remaining -= 1;
          }
        }
        if (remaining === 0) {
          await this.#fileSystem.rmdir(directory).catch((error: unknown) => {
            this.#onDiagnostic(`empty image directory ${directory} was left for the next sweep`, error);
          });
        }
      }
      return removed;
    });
  }

  async #listed(directory: string): Promise<string[]> {
    try {
      return await this.#fileSystem.readdir(directory);
    } catch (error: unknown) {
      if (errorCode(error) !== "ENOENT") {
        this.#onDiagnostic(`could not list ${directory} for the image sweep`, error);
      }
      return [];
    }
  }

  async #removeIfExpired(path: string, cutoff: number): Promise<boolean> {
    try {
      const { mtimeMs } = await this.#fileSystem.stat(path);
      if (mtimeMs > cutoff) {
        return false;
      }
      await this.#fileSystem.rm(path, { force: true });
      return true;
    } catch (error: unknown) {
      this.#onDiagnostic(`prompt image ${path} was left for the next sweep`, error);
      return false;
    }
  }
}

export type SweepTimer = Readonly<{
  setInterval(callback: () => void, delayMs: number): unknown;
  clearInterval(handle: unknown): void;
}>;

/** Sweeps now and every hour after; the returned function stops the schedule. */
export function startPromptAttachmentSweeps(
  store: Pick<PromptAttachmentStore, "sweep">,
  timer: SweepTimer,
  onDiagnostic: (message: string, error?: unknown) => void = () => undefined,
): () => void {
  const sweep = (): void => {
    void store.sweep().catch((error: unknown) => onDiagnostic("the prompt image sweep failed", error));
  };
  sweep();
  const handle = timer.setInterval(sweep, PROMPT_ATTACHMENT_SWEEP_INTERVAL_MILLISECONDS);
  return () => timer.clearInterval(handle);
}
