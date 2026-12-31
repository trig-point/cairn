// The newest proven build newer than this host's own, read from the public `builds` pre-release.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { buildProofCommit, parseBuildProof, type BuildProof } from "@cairn/contract/build-proof";
import { archiveName, BUILDS_TAG, BUILD_UPLOADER, GITHUB_API_ORIGIN, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { absentBuildFiles, checkedProof, isOrphanProof, releaseAssetSize, releaseFiles, uploadedBy, type ReleaseFile } from "@cairn/contract/proven-build";

const CHECK_EVERY_MS = 60 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const DOWNLOADS = new RegExp(`^${GITHUB_WEB_ORIGIN}/([^/]+/[^/]+)/releases/download/`, "u");

type Kept = Readonly<{ digest: string; proof: BuildProof; archiveSize?: number | undefined }>;
type Saved = Readonly<{ etag?: string | undefined; proofs: readonly Kept[] }>;

export type ProvenBuildsOptions = Readonly<{
  /** Where the last good answer is kept. */
  path: string;
  /** The address this release was stamped with; it names the repository to ask. */
  bootstrapUrl: string;
  /** This host's own commit count, which orders it against a proof. */
  commitCount: number;
  onChange: () => void;
  onDiagnostic: (message: string) => void;
  request?: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
  setTimer?: ((check: () => void, delayMs: number) => () => void) | undefined;
}>;

const everyInterval = (check: () => void, delayMs: number): (() => void) => {
  const timer = setInterval(check, delayMs);
  timer.unref();
  return () => clearInterval(timer);
};

export class ProvenBuilds {
  readonly #options: ProvenBuildsOptions;
  readonly #repository: string | undefined;
  readonly #stopping = new AbortController();
  #saved: Saved = { proofs: [] };
  #stopTimer: (() => void) | undefined;
  #checking: Promise<void> | undefined;

  public constructor(options: ProvenBuildsOptions) {
    this.#options = options;
    this.#repository = DOWNLOADS.exec(options.bootstrapUrl)?.[1];
    this.#load();
  }

  /** The proof with the highest count above this host's own; undefined when there is none. */
  public newest(): BuildProof | undefined {
    return this.#saved.proofs.map(({ proof }) => proof)
      .filter(proof => proof.commitCount > this.#options.commitCount)
      .toSorted((left, right) => right.commitCount - left.commitCount)[0];
  }

  public start(): void {
    if (this.#repository === undefined || this.#stopTimer !== undefined) return;
    this.#stopTimer = (this.#options.setTimer ?? everyInterval)(() => { void this.check(); }, CHECK_EVERY_MS);
    void this.check();
  }

  public async stop(): Promise<void> {
    this.#stopTimer?.();
    this.#stopping.abort();
    await this.#checking;
  }

  /** Never throws: an answer that cannot be read leaves the last one in place. */
  public check(): Promise<void> {
    this.#checking ??= this.#check().catch((error: unknown) => {
      if (!this.#stopping.signal.aborted) this.#options.onDiagnostic(`The newest proven build could not be read: ${(error as Error).message}`);
    }).finally(() => { this.#checking = undefined; });
    return this.#checking;
  }

  #send(url: string, headers: Record<string, string> = {}): Promise<Response> {
    const signal = AbortSignal.any([this.#stopping.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    return (this.#options.request ?? fetch)(url, { headers, signal });
  }

  async #check(): Promise<void> {
    if (this.#repository === undefined) return;
    const etag = this.#saved.etag;
    const response = await this.#send(`${GITHUB_API_ORIGIN}/repos/${this.#repository}/releases/tags/${BUILDS_TAG}`,
      { accept: "application/vnd.github+json", ...(etag === undefined ? {} : { "if-none-match": etag }) });
    if (response.status === 304) return;
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const files = releaseFiles(await response.json());
    const uploaded = uploadedBy(files, BUILD_UPLOADER);
    const proofs: Kept[] = [];
    let complete = true;
    for (const file of uploaded) {
      if (this.#stopping.signal.aborted) return;
      if (buildProofCommit(file.name) === undefined || isOrphanProof(file, files)) continue;
      const { kept, retry } = await this.#readProof(file, uploaded);
      if (kept !== undefined) proofs.push(kept);
      complete &&= !retry;
    }
    if (this.#stopping.signal.aborted) return;
    // Without the ETag, the next check reads the list again and retries what failed.
    await this.#keep({ etag: complete ? response.headers.get("etag") ?? undefined : undefined, proofs });
  }

  /** One listed proof, from the saved answer or downloaded. `retry` asks the next check to try it again. */
  async #readProof(file: ReleaseFile, uploaded: readonly ReleaseFile[]): Promise<Readonly<{ kept?: Kept; retry: boolean }>> {
    // A build is offered only with all four of its files, each from the build job.
    const absent = absentBuildFiles(uploaded, buildProofCommit(file.name)!);
    if (absent.length > 0) {
      this.#options.onDiagnostic(`${file.name} has no ${absent.join(", ")}`);
      return { retry: true };
    }
    const known = this.#saved.proofs.find(entry => entry.digest === file.digest);
    let text: string, digest: string;
    try {
      text = known === undefined ? await this.#download(file.name) : JSON.stringify(known.proof);
      digest = known === undefined ? `sha256:${createHash("sha256").update(text).digest("hex")}` : known.digest;
    } catch (error: unknown) {
      if (!this.#stopping.signal.aborted) this.#options.onDiagnostic(`${file.name} could not be downloaded: ${(error as Error).message}`);
      return { retry: true };
    }
    try {
      const proof = checkedProof(file, uploaded, text, digest);
      const archiveSize = releaseAssetSize(uploaded.find(asset => asset.name === archiveName(proof.commit))?.size);
      return { kept: { digest, proof, archiveSize }, retry: archiveSize === undefined };
    } catch (error: unknown) {
      this.#options.onDiagnostic((error as Error).message);
      // Bytes that do not fit GitHub's digest arrived damaged, so they are asked for again.
      return { retry: digest !== file.digest };
    }
  }

  async #download(name: string): Promise<string> {
    const response = await this.#send(`${GITHUB_WEB_ORIGIN}/${this.#repository}/releases/download/${BUILDS_TAG}/${name}`);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    return response.text();
  }

  async #keep(saved: Saved): Promise<void> {
    const before = this.newest()?.commit;
    this.#saved = saved;
    if (this.newest()?.commit !== before) this.#options.onChange();
    try {
      await writeConfigFileAtomically(this.#options.path, JSON.stringify(saved), { replaceExisting: true });
    } catch (error: unknown) {
      // Without the ETag the next check gets the list again and saves it.
      this.#saved = { proofs: saved.proofs };
      throw error;
    }
  }

  #load(): void {
    try {
      const saved = JSON.parse(readFileSync(this.#options.path, "utf8")) as { etag?: unknown; proofs: { digest?: unknown; proof?: unknown; archiveSize?: unknown }[] };
      const proofs = saved.proofs.flatMap(({ digest, proof, archiveSize }) => {
        const parsed = parseBuildProof(proof);
        return typeof digest === "string" && parsed !== undefined ? [{ digest, proof: parsed, archiveSize: releaseAssetSize(archiveSize) }] : [];
      });
      this.#saved = { proofs, ...(typeof saved.etag === "string" && proofs.length === saved.proofs.length && proofs.every(entry => entry.archiveSize !== undefined)
        ? { etag: saved.etag } : {}) };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#options.onDiagnostic(`${this.#options.path} could not be read: ${(error as Error).message}`);
    }
  }
}
