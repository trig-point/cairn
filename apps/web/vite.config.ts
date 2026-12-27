import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SOURCE_REVISION_FILE_NAME,
  SOURCE_REVISION_INPUT_FILE_NAME,
} from "@cairn/contract/config-values";
import react from "@vitejs/plugin-react";
import { defineConfig, mergeConfig, type Plugin } from "vite";

import sharedViteConfig from "./vite.shared.ts";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sourceRevisionPath = resolve(repositoryRoot, SOURCE_REVISION_INPUT_FILE_NAME);
// A staged SHA prevents the page from prompting against its own release asset.
const buildRevision = readBuildRevision(sourceRevisionPath);

const buildRevisionPlugin: Plugin = {
  name: "cairn-build-revision",
  apply: "build",
  generateBundle() {
    if (buildRevision.length === 0) {
      return;
    }
    this.emitFile({
      type: "asset",
      fileName: SOURCE_REVISION_FILE_NAME,
      source: buildRevision + "\n",
    });
  },
};

export default defineConfig(
  mergeConfig(sharedViteConfig, {
    define: {
      __CAIRN_BUILD_REVISION__: JSON.stringify(buildRevision),
    },
    plugins: [buildRevisionPlugin, react()],
    appType: "spa",
  }),
);

function readBuildRevision(sourcePath: string): string {
  try {
    const revision = readFileSync(sourcePath, "utf8").trim();
    if (revision.length === 0) {
      return "";
    }
    if (!/^[a-f0-9]{40}$/u.test(revision)) {
      throw new Error("SOURCE_SHA.txt must contain a full commit SHA");
    }
    return revision;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return "";
    }
    throw error;
  }
}
