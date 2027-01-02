import assert from "node:assert/strict";
import fsPromises, { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigResolutionError, GITHUB_HOST } from "@cairn/contract/config";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";
import { closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, startTestSidecar } from "./helpers.mts";

void test("a configured web build serves files and routes beside health and WebSocket upgrades", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cai-2223-web-"));
  let handle: Awaited<ReturnType<typeof startTestSidecar>> | undefined;
  try {
    const dist = join(root, "dist");
    await mkdir(join(dist, "assets"), { recursive: true });
    await mkdir(join(dist, "nested"));
    await writeFile(join(dist, "index.html"), "<!doctype html><title>cairn web</title>");
    await writeFile(join(dist, "nested", "index.html"), "<!doctype html><title>nested</title>");
    await writeFile(join(dist, "third-party-notices.html"), "<!doctype html><title>Notices</title>");
    await writeFile(join(dist, "source-sha.txt"), "0123456789abcdef");
    await writeFile(join(dist, "assets", "app.js"), "export const ready = true;");
    await writeFile(join(dist, "manifest.webmanifest"), "{\"name\":\"Cairn\"}");
    await writeFile(join(dist, "icon-192.png"), "png");
    for (const fileName of ["style.css", "data.json", "app.map", "icon.svg", "icon.png", "icon.ico", "font.woff2", "source-sha.txt"]) {
      await writeFile(join(dist, "assets", fileName), fileName);
    }
    await writeFile(join(root, "secret.txt"), "outside build");
    if (fileSymlinkSkip === false) await symlink(join(root, "secret.txt"), join(dist, "assets", "secret.txt"));
    handle = await startTestSidecar({ ...sidecarConfig(), webBuildDirectory: dist });
    const base = `http://127.0.0.1:${String(handle.address.port)}`;
    await context.test("a JavaScript asset has the right body and content type", async () => {
      const asset = await fetch(`${base}/assets/app.js`);
      assert.equal(asset.status, 200);
      assert.match(asset.headers.get("content-type") ?? "", /text\/javascript/u);
      assert.equal(await asset.text(), "export const ready = true;");
      assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");
      assert.equal(asset.headers.get("content-length"), String(Buffer.byteLength("export const ready = true;")));
      const head = await fetch(`${base}/assets/app.js`, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("content-type"), asset.headers.get("content-type"));
      assert.equal(head.headers.get("content-length"), asset.headers.get("content-length"));
      assert.equal(head.headers.get("cache-control"), asset.headers.get("cache-control"));
      assert.equal(await head.text(), "");
    });
    await context.test("a nested route falls back to index.html", async () => {
      const route = await fetch(`${base}/agents/some/nested/route`);
      assert.equal(route.status, 200);
      assert.match(route.headers.get("content-type") ?? "", /text\/html/u);
      assert.match(await route.text(), /cairn web/u);
      assert.equal(route.headers.get("cache-control"), "no-store");
      const index = await fetch(base);
      assert.equal(index.headers.get("cache-control"), "no-store");
      const nestedIndex = await fetch(`${base}/nested/index.html`);
      assert.equal(nestedIndex.status, 200);
      assert.equal(nestedIndex.headers.get("cache-control"), "public, max-age=31536000, immutable");
      const head = await fetch(`${base}/agents/some/nested/route`, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("cache-control"), "no-store");
      assert.equal(head.headers.get("content-length"), route.headers.get("content-length"));
      assert.equal(await head.text(), "");
    });
    await context.test("only static HTML carries the enforcing policy", async () => {
      const policy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; worker-src 'self'; font-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self' https://" + GITHUB_HOST;
      for (const path of ["/", "/agents/some/nested/route", "/third-party-notices.html"]) {
        for (const method of ["GET", "HEAD"]) {
          const response = await fetch(base + path, { method });
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("content-security-policy"), policy, method + " " + path);
          assert.equal(response.headers.get("referrer-policy"), "strict-origin", method + " " + path);
          const body = await response.text();
          if (method === "HEAD") assert.equal(body, "");
          else assert.match(body, /<!doctype html>/u);
        }
      }
      for (const [path, status] of [["/assets/app.js", 200], ["/healthz", 200], ["/missing.json", 404]] as const) {
        const response = await fetch(base + path);
        assert.equal(response.status, status);
        assert.equal(response.headers.get("content-security-policy"), null, path);
        assert.equal(response.headers.get("referrer-policy"), null, path);
        await response.arrayBuffer();
      }
    });
    await context.test("encoded and double-encoded traversal is refused", async () => {
      for (const path of ["/%2e%2e%2fsecret.txt", "/%252e%252e%252fsecret.txt"]) {
        const response = await fetch(`${base}${path}`);
        assert.equal(response.status, 403, path);
        assert.doesNotMatch(await response.text(), /outside build/u);
      }
    });
    await context.test("a symlink to a file outside the build is refused", { skip: fileSymlinkSkip }, async () => {
      const response = await fetch(`${base}/assets/secret.txt`);
      assert.equal(response.status, 403);
      assert.doesNotMatch(await response.text(), /outside build/u);
    });
  } finally {
    if (handle !== undefined) await closeTestSidecar(handle);
    await rm(root, { recursive: true, force: true });
  }
});

void test("a configured missing build refuses startup by name", async () => {
  const root = await mkdtemp(join(tmpdir(), "cai-2223-missing-"));
  try {
    const config = { ...sidecarConfig(), webBuildDirectory: join(root, "missing") };
    let started: Awaited<ReturnType<typeof startTestSidecar>> | undefined;
    try {
      started = await startTestSidecar(config);
    } catch (error: unknown) {
      assert.ok(error instanceof ConfigResolutionError);
      assert.match(error.message, /web build directory is missing or unreadable/u);
      return;
    } finally {
      if (started !== undefined) await closeTestSidecar(started);
    }
    assert.fail("a configured missing build started the sidecar");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("an unconfigured web build names its absence while health stays available", async () => {
  const handle = await startTestSidecar(sidecarConfig());
  try {
    const base = `http://127.0.0.1:${String(handle.address.port)}`;
    const page = await fetch(base);
    assert.equal(page.status, 503);
    assert.match(await page.text(), /web build directory is not configured on this host/u);
    const head = await fetch(base, { method: "HEAD" });
    assert.equal(head.status, 503);
    assert.equal(head.headers.get("content-length"), page.headers.get("content-length"));
    assert.equal(await head.text(), "");
    const missing = await fetch(`${base}/missing`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: "not found" });
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  } finally {
    await closeTestSidecar(handle);
  }
});

void test("a web build named through the release link is served from the sidecar's own release", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-own-release-web-"));
  const release = join(root, "releases", `cairn-${"a".repeat(40)}`);
  const handle = await (async () => {
    await mkdir(join(release, "apps", "web", "dist"), { recursive: true });
    await writeFile(join(release, "apps", "web", "dist", "index.html"), "<!doctype html><title>own release</title>");
    return startHandshakeTestSidecar({ ...sidecarConfig(), webBuildDirectory: join(root, "releases", "current", "apps", "web", "dist") }, { releaseRoot: release });
  })();
  try {
    const page = await fetch(`http://127.0.0.1:${String(handle.address.port)}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /own release/u);
  } finally {
    await closeTestSidecar(handle);
    await rm(root, { recursive: true, force: true });
  }
});

void test("static web refuses a file whose inode differs only past MAX_SAFE_INTEGER between open and recheck", async (context) => {
  const firstId = 6917529027654773621n;
  const secondId = 6917529027654773622n;
  const root = await mkdtemp(join(tmpdir(), "cai-8523-web-"));
  const dist = join(root, "dist");
  const assetPath = join(dist, "assets", "app.js");
  await mkdir(join(dist, "assets"), { recursive: true });
  await writeFile(join(dist, "index.html"), "<!doctype html><title>cairn web</title>");
  await writeFile(assetPath, "export const ready = true;");
  const realAssetPath = await fsPromises.realpath(assetPath);
  const nativeLstat = fsPromises.lstat;
  const nativeOpen = fsPromises.open;
  const handle = await startTestSidecar({ ...sidecarConfig(), webBuildDirectory: dist });
  context.mock.method(fsPromises, "open", async (...args: Parameters<typeof nativeOpen>) => {
    const file = await nativeOpen(...args);
    if (args[0] !== realAssetPath) return file;
    const readStat = file.stat.bind(file);
    file.stat = ((options?: Parameters<typeof file.stat>[0]) =>
      readStat(options).then((info) => Object.assign(info, { ino: typeof info.ino === "bigint" ? firstId : Number(firstId) }))) as typeof file.stat;
    return file;
  });
  context.mock.method(fsPromises, "lstat", async (...args: Parameters<typeof nativeLstat>) => {
    const info = await nativeLstat(...args);
    if (args[0] !== realAssetPath) return info;
    return Object.assign(info, { ino: typeof info.ino === "bigint" ? secondId : Number(secondId) });
  });
  syncBuiltinESMExports();
  try {
    const response = await fetch(`http://127.0.0.1:${String(handle.address.port)}/assets/app.js`);
    assert.equal(response.status, 403);
    assert.doesNotMatch(await response.text(), /export const ready/u);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await closeTestSidecar(handle);
    await rm(root, { recursive: true, force: true });
  }
});
