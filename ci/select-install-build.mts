#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { requireProductDispatch } from "./installed-product.mts";
import { selectInstallBuild } from "../packages/journeys/support/install-build.mts";

const { DOWNLOADS_HOST, DOWNLOAD_PAGE_HOST, REQUESTED_BUILD, GITHUB_API_URL, PUBLISHER_TOKEN, INSTALL_SLOT } = process.env;
const product = process.env.PRODUCT_BROWSER_FAILURE !== undefined;
if (product) requireProductDispatch();
if (!DOWNLOADS_HOST || !DOWNLOAD_PAGE_HOST) throw new Error("Public install download hosts are missing");
const downloads = `https://${DOWNLOADS_HOST}`;
const page = `https://${DOWNLOAD_PAGE_HOST}`;
const cron = process.env.GITHUB_EVENT_NAME === "schedule";
const schedule = cron || INSTALL_SLOT ? {
  revision: cron ? process.env.GITHUB_SHA! : REQUESTED_BUILD!, repository: process.env.GITHUB_REPOSITORY!,
  apiUrl: GITHUB_API_URL!, token: PUBLISHER_TOKEN!,
} : undefined;
const build = await selectInstallBuild(page, downloads, REQUESTED_BUILD, fetch, schedule,
  process.env.MAC_CAPTURE === "true" || product);
appendFileSync(process.env.GITHUB_OUTPUT!, `build=${build}\ndownloads=${downloads}\n`);
appendFileSync(process.env.GITHUB_STEP_SUMMARY!, `Install build: ${build}\nDownloads: ${downloads}\n`);
