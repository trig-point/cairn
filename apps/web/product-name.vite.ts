import { readFileSync } from "node:fs";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import type { Plugin } from "vite";

const MANIFEST_URL_PATH = "/manifest.webmanifest";
const manifestSource = new URL("./manifest.webmanifest", import.meta.url);

const named = (text: string): string => text.replaceAll("%PRODUCT_NAME%", PRODUCT_NAME);
const manifest = (): string => named(readFileSync(manifestSource, "utf8"));

/** Puts the product's name into the page and the phone app's manifest, in builds and dev servers alike. */
export const productNamePlugin: Plugin = {
  name: "cairn-product-name",
  transformIndexHtml: named,
  configureServer(server) {
    server.middlewares.use(MANIFEST_URL_PATH, (_request, response) => {
      response.setHeader("Content-Type", "application/manifest+json");
      response.end(manifest());
    });
  },
  generateBundle() {
    this.emitFile({ type: "asset", fileName: MANIFEST_URL_PATH.slice(1), source: manifest() });
  },
};
