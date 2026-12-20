import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
  readonly icons: readonly ManifestIcon[];
}

const manifest = JSON.parse(readFileSync(join(publicDirectory, "manifest.webmanifest"), "utf8")) as WebManifest;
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

void test("the page links the manifest with credentials, so Cloudflare Access does not redirect the fetch", () => {
  assert.match(indexHtml, /<link rel="manifest" href="\/manifest\.webmanifest" crossorigin="use-credentials"/u);
});
