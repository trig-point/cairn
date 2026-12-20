import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { execFileAsync } from "./command-launch.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./smoke-runtime.mts";

/** The suite runner builds Storybook once and puts the folder path here for each test file. */
export const SHARED_STORYBOOK_DIRECTORY_ENV = "CAIRN_WEB_TEST_STORYBOOK_DIR";
/** The run's nonce; a shared folder is accepted only if its completion marker carries it. */
export const SHARED_STORYBOOK_NONCE_ENV = "CAIRN_WEB_TEST_STORYBOOK_NONCE";

const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const completeBuildFiles = ["index.html", "index.json", "iframe.html"] as const;
const completionMarkerFile = "cairn-storybook-build.json";

export interface StorybookBuild {
  readonly directory: string;
  release(): Promise<void>;
}

/**
 * Builds Storybook into `outputDirectory` and, only once the build has resolved and is complete,
 * writes a completion marker carrying `nonce`. A failed or stopped build leaves no marker.
 */
export async function buildStorybook(
  outputDirectory: string,
  options: Readonly<{ nonce: string; timeoutMs?: number; environment?: NodeJS.ProcessEnv }>,
): Promise<void> {
  const markerPath = resolve(outputDirectory, completionMarkerFile);
  await rm(markerPath, { force: true });
  await execFileAsync(
    "pnpm",
    ["--filter", "@cairn/web", "run", "build-storybook", "--output-dir", outputDirectory],
    {
      cwd: repositoryRoot,
      env: options.environment ?? process.env,
      maxBuffer: 32 * 1024 * 1024,
      timeout: options.timeoutMs ?? WEB_TEST_HANG_CEILING_MS,
    },
  );
  await assertCompleteStorybookBuild(outputDirectory);
  await writeFile(markerPath, JSON.stringify({ nonce: options.nonce }));
}

/** A stopped build leaves the manager's index.html without the preview, so check both. */
export async function assertCompleteStorybookBuild(directory: string): Promise<void> {
  const missingFiles: string[] = [];
  for (const fileName of completeBuildFiles) {
    try {
      await access(resolve(directory, fileName));
    } catch {
      missingFiles.push(fileName);
    }
  }
  if (missingFiles.length > 0) {
    throw new Error(`Storybook build in ${directory} is incomplete; missing ${missingFiles.join(", ")}`);
  }
}

/**
 * Returns the shared Storybook build this suite run made, or builds a private one when a file runs
 * standalone. A shared folder must carry this run's nonce. `release` removes only private builds.
 */
export async function openStorybookBuild(directoryPrefix: string): Promise<StorybookBuild> {
  const sharedDirectory = process.env[SHARED_STORYBOOK_DIRECTORY_ENV];
  if (sharedDirectory !== undefined && sharedDirectory.length > 0) {
    await assertCompleteStorybookBuild(sharedDirectory);
    await assertBuiltByThisRun(sharedDirectory, process.env[SHARED_STORYBOOK_NONCE_ENV]);
    return { directory: sharedDirectory, release: () => Promise.resolve() };
  }

  const privateDirectory = await mkdtemp(join(tmpdir(), directoryPrefix));
  try {
    await buildStorybook(privateDirectory, { nonce: randomUUID() });
  } catch (error: unknown) {
    await rm(privateDirectory, { force: true, recursive: true });
    throw error;
  }
  return {
    directory: privateDirectory,
    release: () => rm(privateDirectory, { force: true, recursive: true }),
  };
}

async function assertBuiltByThisRun(directory: string, runNonce: string | undefined): Promise<void> {
  if (runNonce === undefined || runNonce.length === 0) {
    throw new Error(`Storybook build in ${directory} was named without a run nonce`);
  }
  let markerSource: string;
  try {
    markerSource = await readFile(resolve(directory, completionMarkerFile), "utf8");
  } catch {
    throw new Error(`Storybook build in ${directory} has no completion marker`);
  }
  let markedNonce: unknown;
  try {
    markedNonce = (JSON.parse(markerSource) as { nonce?: unknown }).nonce;
  } catch {
    throw new Error(`Storybook build in ${directory} has an unreadable completion marker`);
  }
  if (markedNonce !== runNonce) {
    throw new Error(`Storybook build in ${directory} was built by another run`);
  }
}
