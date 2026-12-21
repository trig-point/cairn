#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { requireProductDispatch } from "./installed-product.mts";
import { selectHostedBuild } from "./select-hosted-build.mts";
import { CAPTURE_BUILD_REQUIRED, SCHEDULED_REVISION_REQUIRED, selectInstallBuild } from "../packages/journeys/support/install-build.mts";
import { RELEASE_DOWNLOADS, REPOSITORY } from "../scripts/archive-names.mts";
import { isMainModule } from "../scripts/main-module.mts";

/** The build an Install run tests and the base its guests download from: the downloads host when one is set, else public GitHub Releases. */
export async function selectBuild(environment: NodeJS.ProcessEnv, request: typeof fetch): Promise<{ build: string; downloads: string }> {
  const { DOWNLOADS_HOST, DOWNLOAD_PAGE_HOST, REQUESTED_BUILD, GITHUB_API_URL, PUBLISHER_TOKEN, INSTALL_SLOT } = environment;
  const product = environment.PRODUCT_BROWSER_FAILURE !== undefined;
  if (product) requireProductDispatch(environment);
  if (!DOWNLOADS_HOST) {
    // A slot or a capture names its build; only an unattended run may take the newest release.
    if (!REQUESTED_BUILD && INSTALL_SLOT) throw new Error(SCHEDULED_REVISION_REQUIRED);
    if (!REQUESTED_BUILD && (environment.MAC_CAPTURE === "true" || product)) throw new Error(CAPTURE_BUILD_REQUIRED);
    const token = PUBLISHER_TOKEN || environment.GITHUB_TOKEN || undefined;
    const { build } = await selectHostedBuild(REQUESTED_BUILD || undefined, request, GITHUB_API_URL || undefined, token);
    return { build, downloads: RELEASE_DOWNLOADS };
  }
  if (!DOWNLOAD_PAGE_HOST) throw new Error("Public install download hosts are missing");
  const downloads = `https://${DOWNLOADS_HOST}`;
  const cron = environment.GITHUB_EVENT_NAME === "schedule";
  const schedule = cron || INSTALL_SLOT ? {
    revision: cron ? environment.GITHUB_SHA! : REQUESTED_BUILD!, repository: REPOSITORY,
    apiUrl: GITHUB_API_URL!, token: PUBLISHER_TOKEN!,
  } : undefined;
  const build = await selectInstallBuild(`https://${DOWNLOAD_PAGE_HOST}`, downloads, REQUESTED_BUILD, request, schedule,
    environment.MAC_CAPTURE === "true" || product);
  return { build, downloads };
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const { build, downloads } = await selectBuild(process.env, fetch);
  appendFileSync(process.env.GITHUB_OUTPUT!, `build=${build}\ndownloads=${downloads}\n`);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY!, `Install build: ${build}\nDownloads: ${downloads}\n`);
}
