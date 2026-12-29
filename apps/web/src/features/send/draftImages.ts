import { draftAttachmentFrom, type DraftAttachment } from "./attachments.ts";

const IMAGE_READ_FAILED_TEXT = "That image could not be read.";

export type ImageFile = Blob & Readonly<{ name?: string }>;

export type PreviewUrls = Readonly<{
  create: (file: Blob) => string;
  revoke: (url: string) => void;
}>;

export type DraftImageSnapshot = Readonly<{
  drafts: readonly DraftAttachment[];
  /** True while any picked, pasted, or dropped file is still being read. */
  reading: boolean;
}>;

type ReadDraft = (
  file: ImageFile,
  existing: readonly DraftAttachment[],
  createPreviewUrl: (file: Blob) => string,
) => Promise<DraftAttachment | string>;

const activeImageLists = new Set<DraftImageList>();

/** True while any live DraftImageList holds attached or reading pictures that a reload would lose. */
export function hasDraftImages(): boolean {
  return activeImageLists.size > 0;
}

/**
 * The composer's images. Reads run sequentially and each appends to the list state at completion
 * time, preserving concurrent removals or additions. Every preview URL is revoked once its image
 * leaves the list, unless `release` transferred it to the caller.
 */
export class DraftImageList {
  readonly #previews: PreviewUrls;
  readonly #readDraft: ReadDraft;
  readonly #listeners = new Set<() => void>();
  #snapshot: DraftImageSnapshot = { drafts: [], reading: false };
  #pendingReads = 0;
  #generation = 0;
  #queue: Promise<unknown> = Promise.resolve();

  public constructor(previews: PreviewUrls, readDraft: ReadDraft = draftAttachmentFrom) {
    this.#previews = previews;
    this.#readDraft = readDraft;
  }

  public get snapshot(): DraftImageSnapshot {
    return this.#snapshot;
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Resolves with the error string for the first rejected file, or null if all files were added. */
  public add(files: readonly ImageFile[], onAdded?: () => void): Promise<string | null> {
    const generation = this.#generation;
    this.#pendingReads += 1;
    this.#publish(this.#snapshot.drafts);
    const added = this.#queue.then(() => this.#readEach(files, generation, onAdded));
    this.#queue = added.catch(() => undefined);
    return added.then(
      (refusal) => this.#readSettled(refusal),
      () => this.#readSettled(IMAGE_READ_FAILED_TEXT),
    );
  }

  public remove(id: string): void {
    const removed = this.#snapshot.drafts.find((draft) => draft.id === id);
    if (removed === undefined) {
      return;
    }
    this.#previews.revoke(removed.previewUrl);
    this.#publish(this.#snapshot.drafts.filter((draft) => draft.id !== id));
  }

  /** Empties the list and passes its images to the caller, keeping preview URLs active. */
  public release(): readonly DraftAttachment[] {
    const released = this.#snapshot.drafts;
    this.#generation += 1;
    this.#publish([]);
    return released;
  }

  /** Restores released images; the caller must verify the list is empty first. */
  public restore(drafts: readonly DraftAttachment[]): void {
    this.#publish([...this.#snapshot.drafts, ...drafts]);
  }

  /** Revokes preview URLs for released images that will not be restored. */
  public discard(drafts: readonly DraftAttachment[]): void {
    for (const draft of drafts) {
      this.#previews.revoke(draft.previewUrl);
    }
  }

  public dispose(): void {
    this.#pendingReads = 0;
    this.discard(this.release());
    activeImageLists.delete(this);
  }

  async #readEach(files: readonly ImageFile[], generation: number, onAdded?: () => void): Promise<string | null> {
    for (const file of files) {
      if (generation !== this.#generation) {
        return null;
      }
      const draft = await this.#readDraft(file, this.#snapshot.drafts, this.#previews.create);
      if (typeof draft === "string") {
        return draft;
      }
      if (generation !== this.#generation) {
        this.#previews.revoke(draft.previewUrl);
        return null;
      }
      this.#publish([...this.#snapshot.drafts, draft]);
      onAdded?.();
    }
    return null;
  }

  #readSettled(refusal: string | null): string | null {
    this.#pendingReads -= 1;
    this.#publish(this.#snapshot.drafts);
    return refusal;
  }

  #publish(drafts: readonly DraftAttachment[]): void {
    this.#snapshot = { drafts, reading: this.#pendingReads > 0 };
    if (drafts.length > 0 || this.#snapshot.reading) activeImageLists.add(this);
    else activeImageLists.delete(this);
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
