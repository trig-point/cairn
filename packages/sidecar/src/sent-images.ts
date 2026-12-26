import { mkdir, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MAX_PROMPT_ATTACHMENTS, promptImageTypeOf, sentImageId, type EncodedPromptAttachment, type PromptImageType, type PromptSender, type SentImage } from "@cairn/contract";
import { securePrivateDirectory, type PrivateDirectoryOptions } from "@cairn/host-service";

/** One image of a delivery, numbered from 1 in the order it was sent. */
export type SentImageRow = Readonly<{ number: number }> & Omit<SentImage, "id">;
export type DeliveryRecord = Readonly<{ deliveryId: string; nodeId: string; sessionId: string; sender: PromptSender; expectsReply?: boolean | undefined }>;
/** `taken`: an earlier delivery holds the ID. `failed`: the store could not answer. */
export type DeliveryClaim = "recorded" | "taken" | "failed";
export type KeptDelivery = Readonly<{ deliveryId: string; sizeBytes: number }>;

/** All kept images together; the oldest finished message makes room for a new one. */
const SENT_IMAGES_LIMIT_BYTES = 2 * 1024 ** 3;
/** The longest a prompt waits for its images to be saved before it goes out without them. */
const SENT_IMAGE_SAVE_LIMIT_MS = 5_000;

const SENT_IMAGE_ID = /^([0-9a-f]{12,32})-[1-9]$/u;

export const ASK_IMAGE_ID = /^ask-[0-9a-f-]{36}$/u;
const ASK_IMAGE_LIMIT_BYTES = 1024 ** 3;
export const ASK_IMAGE_SCHEMA = "CREATE TABLE IF NOT EXISTS ask_images (id TEXT PRIMARY KEY, ask_id TEXT NOT NULL REFERENCES asks(id) ON DELETE CASCADE, " +
  "position INTEGER NOT NULL, type TEXT NOT NULL, size_bytes INTEGER NOT NULL, digest TEXT NOT NULL, UNIQUE (ask_id, position));";

function askImageDirectory(path: string): string {
  return join(dirname(path), `${basename(path, ".operator-asks")}.sent-images`, "ask-answers");
}

export function reconcileAskImages(path: string): void {
  const directory = askImageDirectory(path);
  if (!existsSync(directory)) return;
  // Recover a hot journal without creating a missing database.
  const absolute = resolve(path);
  const slashed = process.platform === "win32" ? absolute.replaceAll("\\", "/") : absolute;
  const encoded = slashed.split("/").map(encodeURIComponent).join("/");
  const db = new DatabaseSync(`file://${encoded.startsWith("/") ? "" : "/"}${encoded}?mode=rw`);
  try {
    if (db.prepare("SELECT id FROM asks WHERE NOT json_valid(record) LIMIT 1").get() !== undefined) {
      throw new Error("Stored asks could not be read");
    }
    const indexed = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'ask_images' AND type = 'table'").get() !== undefined;
    const kept = new Set(indexed ? db.prepare("SELECT ask_images.id FROM ask_images JOIN asks ON asks.id = ask_id").all().map(row => row.id) : []);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isFile() && ASK_IMAGE_ID.test(entry.name) && !kept.has(entry.name)) rmSync(join(directory, entry.name));
    }
  } finally { db.close(); }
}

const imageDigest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

type StagedAskImage = Readonly<{ id: string; size: number; type: PromptImageType; digest: string }>;

export function askImageStore(path: string, limit = ASK_IMAGE_LIMIT_BYTES) {
  const directory = askImageDirectory(path);
  const storedBytes = (db: DatabaseSync) => Number(db.prepare("SELECT coalesce(sum(size_bytes), 0) AS total FROM ask_images").get()?.total);
  let pendingBytes = 0;
  const rows = (db: DatabaseSync, askId: string) => db.prepare("SELECT id, type, size_bytes, digest FROM ask_images WHERE ask_id = ? ORDER BY position").all(askId);
  function image(row: ReturnType<typeof rows>[number]) {
    const id = String(row.id);
    if (!ASK_IMAGE_ID.test(id)) return undefined;
    try {
      const bytes = readFileSync(join(directory, id));
      const type = promptImageTypeOf(bytes);
      return type === row.type && type !== undefined && imageDigest(bytes) === row.digest ? { type, bytes } : undefined;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  return {
    async stage(db: DatabaseSync, attachments: readonly EncodedPromptAttachment[]) {
      const batch = attachments.map(({ data }) => Buffer.from(data, "base64"));
      const size = batch.reduce((total, bytes) => total + bytes.byteLength, 0);
      if (storedBytes(db) + pendingBytes + size > limit) return undefined;
      pendingBytes += size;
      const files: string[] = [];
      const finish = async (keep: boolean) => {
        try {
          if (!keep) await Promise.all(files.map(file => rm(file, { force: true })));
        } finally { pendingBytes -= size; }
      };
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const images: StagedAskImage[] = [];
        for (const bytes of batch) {
          const id = `ask-${randomUUID()}`;
          const file = join(directory, id);
          const handle = await open(file, "wx", 0o600);
          files.push(file);
          try { await handle.writeFile(bytes); await handle.sync(); }
          finally { await handle.close(); }
          images.push({ id, size: bytes.byteLength, type: promptImageTypeOf(bytes)!, digest: imageDigest(bytes) });
        }
        if (process.platform !== "win32") {
          const folder = await open(directory, "r");
          try { await folder.sync(); } finally { await folder.close(); }
        }
        return { images, finish };
      } catch (error) {
        await finish(false);
        throw error;
      }
    },
    save(db: DatabaseSync, askId: string, images: readonly StagedAskImage[]): boolean {
      if (storedBytes(db) + images.reduce((total, image) => total + image.size, 0) > limit) return false;
      const insert = db.prepare("INSERT INTO ask_images VALUES (?, ?, ?, ?, ?, ?)");
      for (const [position, image] of images.entries()) {
        insert.run(image.id, askId, position, image.type, image.size, image.digest);
      }
      return true;
    },
    load(db: DatabaseSync, askId: string): EncodedPromptAttachment[] | null {
      const attachments = [];
      for (const row of rows(db, askId)) {
        const saved = image(row);
        if (saved === undefined) return null;
        attachments.push({ data: saved.bytes.toString("base64") });
      }
      return attachments;
    },
    refs(db: DatabaseSync, askId: string) {
      return rows(db, askId).map(row => ({ id: String(row.id), type: row.type, sizeBytes: row.size_bytes,
        state: ASK_IMAGE_ID.test(String(row.id)) && existsSync(join(directory, String(row.id))) ? "kept" : "gone" }));
    },
    read(db: DatabaseSync, id: string) {
      if (!ASK_IMAGE_ID.test(id)) return undefined;
      const row = db.prepare("SELECT ask_images.* FROM ask_images JOIN asks ON asks.id = ask_id WHERE ask_images.id = ?").get(id);
      return row === undefined ? undefined : image(row);
    },
  };
}

type StartTimer = (callback: () => void, delayMs: number) => () => void;
type SentImageFile = Readonly<{ path: string; bytes: Buffer }>;

export type SentImageStoreOptions = Readonly<{
  directory: string;
  /** The delivery records, which say whose images are kept, the oldest first. */
  index: Readonly<{ keptDeliveries(): readonly KeptDelivery[]; markImagesGone(deliveryId: string): void }>;
  /** Node IDs of the machines whose images are never kept. */
  notKeptOn: readonly string[] | undefined;
  onDiagnostic: (message: string, error: unknown) => void;
  limitBytes?: number;
  startTimer?: StartTimer;
  privateDirectory?: PrivateDirectoryOptions;
}>;

const startRealTimer: StartTimer = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
};

/**
 * The host's own copy of each image the operator sends. The files are here; the delivery record in the sender store
 * says which are kept, so a file with no such row is left over from a cut-off save and goes at the next open.
 */
export class SentImageStore {
  readonly #options: SentImageStoreOptions;
  readonly #limitBytes: number;
  readonly #startTimer: StartTimer;
  /** Bytes held for each message not yet sent; its images never make room for another. */
  readonly #sending = new Map<string, number>();
  /** File work nobody waits for until the store closes. */
  readonly #background = new Set<Promise<void>>();
  readonly #protected = Promise.withResolvers<boolean>();
  #ready = false;

  public constructor(options: SentImageStoreOptions) {
    this.#options = options;
    this.#limitBytes = options.limitBytes ?? SENT_IMAGES_LIMIT_BYTES;
    this.#startTimer = options.startTimer ?? startRealTimer;
  }

  /** Makes the folder private and clears cut-off saves. No image is kept before this ends; it reports its own failure. */
  public open(): Promise<void> {
    return this.#runInBackground(this.#openFolder().finally(() => this.#protected.resolve(false)));
  }

  public async waitUntilReady(): Promise<void> {
    if (!await this.#protected.promise) throw new Error("The private image folder is unavailable");
  }

  async #openFolder(): Promise<void> {
    const { directory, index, onDiagnostic, privateDirectory } = this.#options;
    try {
      await securePrivateDirectory(directory, privateDirectory);
      this.#protected.resolve(true);
      // What stays in here after the walk is recorded as kept but has no file, as after a restore without this folder.
      const missing = new Set(index.keptDeliveries().map(delivery => delivery.deliveryId));
      const kept = new Set(missing);
      for (const name of await readdir(directory)) {
        const deliveryId = SENT_IMAGE_ID.exec(name)?.[1];
        if (deliveryId === undefined) continue;
        missing.delete(deliveryId);
        if (!kept.has(deliveryId)) await rm(join(directory, name), { force: true });
      }
      for (const deliveryId of missing) index.markImagesGone(deliveryId);
      this.#ready = true;
    } catch (error: unknown) {
      onDiagnostic(`sent images are not kept until Cairn restarts: ${directory} could not be opened`, error);
    }
  }

  /** Resolves once the bytes are on the disk, or with every image not kept. It never rejects, so it cannot stop a prompt. */
  public async save(deliveryId: string, nodeId: string, attachments: readonly EncodedPromptAttachment[]): Promise<readonly SentImageRow[]> {
    const images = attachments.flatMap(({ data }, position) => {
      const bytes = Buffer.from(data, "base64");
      const type = promptImageTypeOf(bytes);
      return type === undefined ? [] : [{ number: position + 1, type, bytes }];
    });
    const files = images.map(({ number, bytes }) => ({ path: this.#path(deliveryId, number), bytes }));
    const kept = this.#options.notKeptOn?.includes(nodeId) !== true && await this.#writeWithinLimit(deliveryId, files);
    return images.map(({ number, type, bytes }) => ({ number, type, sizeBytes: bytes.byteLength, state: kept ? "kept" : "not-kept" }));
  }

  /** The message is no longer being sent, so its images may make room from now on. */
  public settle(deliveryId: string): void {
    this.#sending.delete(deliveryId);
  }

  /** Removes the files of a message that was never typed or never recorded. */
  public discard(deliveryId: string): void {
    this.settle(deliveryId);
    void this.#runInBackground(this.#removeFiles(deliveryId));
  }

  public async read(imageId: string): Promise<Readonly<{ type: PromptImageType; bytes: Buffer }> | undefined> {
    const { directory, index } = this.#options;
    const deliveryId = SENT_IMAGE_ID.exec(imageId)?.[1];
    if (deliveryId === undefined || !index.keptDeliveries().some(delivery => delivery.deliveryId === deliveryId)) return undefined;
    try {
      const bytes = await readFile(join(directory, imageId));
      const type = promptImageTypeOf(bytes);
      return type === undefined ? undefined : { type, bytes };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
  }

  /** Waits for the opening and the removals already started. */
  public async close(): Promise<void> {
    await Promise.all(this.#background);
    this.#ready = false;
  }

  #runInBackground(work: Promise<void>): Promise<void> {
    const tracked = work.finally(() => this.#background.delete(tracked));
    this.#background.add(tracked);
    return tracked;
  }

  #path(deliveryId: string, number: number): string {
    return join(this.#options.directory, sentImageId(deliveryId, number));
  }

  async #writeWithinLimit(deliveryId: string, files: readonly SentImageFile[]): Promise<boolean> {
    const stop = new AbortController();
    const expired = Promise.withResolvers<never>();
    const cancelTimer = this.#startTimer(() => expired.reject(new Error(`the save passed ${String(SENT_IMAGE_SAVE_LIMIT_MS)} ms`)), SENT_IMAGE_SAVE_LIMIT_MS);
    this.#sending.set(deliveryId, files.reduce((total, file) => total + file.bytes.byteLength, 0));
    const writing = this.#write(files, stop.signal);
    try {
      await Promise.race([writing, expired.promise]);
      return true;
    } catch (error: unknown) {
      this.#options.onDiagnostic(`the images of prompt ${deliveryId} were not kept`, error);
      stop.abort();
      // A write that outlived the limit can still leave a file, so the removal follows it.
      void this.#runInBackground(Promise.allSettled([writing]).then(() => this.#removeFiles(deliveryId)));
      return false;
    } finally {
      cancelTimer();
    }
  }

  async #write(files: readonly SentImageFile[], signal: AbortSignal): Promise<void> {
    if (!this.#ready) throw new Error("the image folder is not ready");
    for (const deliveryId of this.#makeRoom()) await this.#removeFiles(deliveryId);
    for (const { path, bytes } of files) {
      await writeFile(path, bytes, { mode: 0o600, flag: "wx", flush: true, signal });
    }
  }

  /** Marks the oldest finished messages gone until everything fits, before their files are removed. */
  #makeRoom(): string[] {
    const { index } = this.#options;
    let total = [...this.#sending.values()].reduce((sum, sizeBytes) => sum + sizeBytes, 0);
    if (total > this.#limitBytes) throw new Error("the messages being sent fill the image store");
    const finished = index.keptDeliveries().filter(delivery => !this.#sending.has(delivery.deliveryId));
    for (const delivery of finished) total += delivery.sizeBytes;
    const gone: string[] = [];
    for (const { deliveryId, sizeBytes } of finished) {
      if (total <= this.#limitBytes) break;
      index.markImagesGone(deliveryId);
      gone.push(deliveryId);
      total -= sizeBytes;
    }
    return gone;
  }

  async #removeFiles(deliveryId: string): Promise<void> {
    try {
      for (let number = 1; number <= MAX_PROMPT_ATTACHMENTS; number += 1) await rm(this.#path(deliveryId, number), { force: true });
    } catch (error: unknown) {
      this.#options.onDiagnostic(`images of prompt ${deliveryId} were left for the next start`, error);
    }
  }
}
