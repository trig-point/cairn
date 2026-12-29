import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { build, createServer } from "vite";

import sharedViteConfig from "../vite.shared.ts";

const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const publicDirectory = join(webRoot, "public");

interface ManifestIcon {
  readonly src: string;
  readonly sizes: string;
  readonly type: string;
  readonly purpose: string;
}

interface WebManifest {
  readonly name: string;
  readonly start_url: string;
  readonly scope: string;
  readonly display: string;
  readonly display_override?: readonly string[];
  readonly icons: readonly ManifestIcon[];
}

const manifest = JSON.parse(readFileSync(join(webRoot, "manifest.webmanifest"), "utf8")) as WebManifest;
const indexHtml = readFileSync(join(webRoot, "index.html"), "utf8");

function pngSize(fileName: string): string {
  const bytes = readFileSync(join(publicDirectory, fileName));
  assert.equal(bytes.subarray(1, 4).toString("latin1"), "PNG", `${fileName} is a PNG`);
  return `${String(bytes.readUInt32BE(16))}x${String(bytes.readUInt32BE(20))}`;
}

void test("every manifest icon exists at the size it declares", () => {
  assert.ok(manifest.icons.length > 0, "the manifest declares icons");
  for (const icon of manifest.icons) {
    assert.equal(icon.type, "image/png");
    assert.equal(pngSize(icon.src.replace(/^\//u, "")), icon.sizes, icon.src);
  }
});

void test("Chrome's install criteria are met: a 192 and a 512 icon, and a maskable one", () => {
  const sizesFor = (purpose: string): string[] => manifest.icons.filter((icon) => icon.purpose === purpose).map((icon) => icon.sizes);
  assert.deepEqual(sizesFor("any"), ["192x192", "512x512"]);
  assert.deepEqual(sizesFor("maskable"), ["512x512"]);
});

void test("the manifest requests window-controls-overlay with standalone as its fallback", () => {
  assert.equal(manifest.display, "standalone");
  assert.deepEqual(manifest.display_override, ["window-controls-overlay"]);
});

void test("the page links the manifest with credentials, so Cloudflare Access does not redirect the fetch", () => {
  assert.match(indexHtml, /<link rel="manifest" href="\/manifest\.webmanifest" crossorigin="use-credentials"/u);
});

void test("the built page and manifest and the dev server's manifest carry the product's name", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "cairn-product-name-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "index.html"), indexHtml.replace(/<script type="module"[^>]*><\/script>/u, ""));
  // Beside index.html as in the app, where Vite would take it for an asset.
  copyFileSync(join(webRoot, "manifest.webmanifest"), join(root, "manifest.webmanifest"));
  const app = () => ({ configFile: false, root, logLevel: "silent", plugins: sharedViteConfig.plugins ?? [] }) as const;
  await build(app());
  const server = await createServer({ ...app(), server: { port: 0, hmr: false, watch: null } });
  context.after(() => server.close());
  await server.listen();
  const dist = join(root, "dist");
  const page = readFileSync(join(dist, "index.html"), "utf8");
  assert.ok(page.includes(`<title>${PRODUCT_NAME}</title>`));
  assert.ok(page.includes(`<meta name="description" content="${PRODUCT_NAME} web control plane"`));
  const link = /<link rel="manifest" href="([^"]+)"/u.exec(page)?.[1] ?? "";
  const served = await (await fetch(new URL(link, server.resolvedUrls!.local[0]))).text();
  for (const text of [readFileSync(join(dist, link), "utf8"), served]) {
    const { name, short_name: shortName, description } = JSON.parse(text) as { name: string; short_name: string; description: string };
    assert.deepEqual([name, shortName, description], [PRODUCT_NAME, PRODUCT_NAME, `${PRODUCT_NAME} web control plane`]);
  }
  for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assert.ok(!readFileSync(join(entry.parentPath, entry.name), "utf8").includes("%PRODUCT_NAME%"), entry.name);
  }
});
