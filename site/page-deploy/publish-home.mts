#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCT_NAME } from "../../packages/contract/src/config-values.ts";
import { isMainModule } from "../../scripts/main-module.mts";

const folder = dirname(fileURLToPath(import.meta.url));

type Run = (file: string, args: readonly string[], options: { cwd: string; env: Record<string, string | undefined> }) => void;

const runInherited: Run = (file, args, options) => {
  execFileSync(file, args, { ...options, stdio: "inherit", windowsHide: true });
};

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

/** Puts the front page on its Cloudflare Pages project, only when `CAIRN_PUBLIC_SITE` is `on`. */
export function publishHome(env: NodeJS.ProcessEnv, run: Run = runInherited): "off" | "published" {
  // The page describes a release that may not be out, so publishing has to be asked for by name.
  if (env.CAIRN_PUBLIC_SITE !== "on") return "off";
  const project = required(env, "CAIRN_SITE_PAGES_PROJECT");
  const token = required(env, "CAIRN_PAGES_DEPLOY_TOKEN");
  const account = required(env, "CAIRN_CLOUDFLARE_ACCOUNT_ID");
  // build-archive.mts names the download page's project after the first label of this host.
  const downloads = required(env, "CAIRN_DOWNLOADS_PAGE_HOST").split(".")[0]!;
  if (project.toLowerCase() === downloads.toLowerCase()) throw new Error(`CAIRN_SITE_PAGES_PROJECT is ${project}, the download page's project`);
  const staged = mkdtempSync(join(tmpdir(), "cairn-home-"));
  try {
    const page = readFileSync(join(folder, "..", "home", "index.html"), "utf8");
    writeFileSync(join(staged, "index.html"), page.replaceAll("%PRODUCT_NAME%", PRODUCT_NAME));
    // Wrangler gets only what the deploy needs, from this folder's own lockfile.
    run(process.execPath, [join(folder, "node_modules", "wrangler", "bin", "wrangler.js"), "pages", "deploy", staged, "--project-name", project, "--branch", "main"],
      { cwd: staged, env: { PATH: env.PATH, HOME: env.HOME, CI: "true", CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } });
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
  return "published";
}

if (isMainModule(process.argv[1], import.meta.url)) {
  process.stdout.write(publishHome(process.env) === "off" ? "Publishing is off: CAIRN_PUBLIC_SITE is not on.\n" : "Page published.\n");
}
