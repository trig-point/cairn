import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { ownReleasePath, runningRelease } from "../src/config.ts";

const RELEASE = "C:\\Profiles\\Ada\\AppData\\Local\\Cairn\\tools\\releases\\cairn-1642a099d9e88e71de51f4706b321219d13b27b2";
const LINK = "C:\\Profiles\\Ada\\AppData\\Local\\Cairn\\tools\\releases\\current";

void test("a path through the release link names this service's own release, and every other path is unchanged", () => {
  assert.equal(ownReleasePath(`${LINK}\\apps\\web\\dist`, RELEASE, "win32"), `${RELEASE}\\apps\\web\\dist`);
  assert.equal(ownReleasePath(`${LINK.toUpperCase()}\\packages\\mcp\\dist\\server.mjs`, RELEASE, "win32"), `${RELEASE}\\packages\\mcp\\dist\\server.mjs`);
  assert.equal(ownReleasePath(LINK, RELEASE, "win32"), RELEASE);
  for (const unchanged of [`${LINK}x\\apps\\web\\dist`, `${RELEASE}\\apps\\web\\dist`, "D:\\elsewhere\\current\\apps\\web\\dist", "C:\\current\\apps"]) {
    assert.equal(ownReleasePath(unchanged, RELEASE, "win32"), unchanged, unchanged);
  }
  assert.equal(ownReleasePath("/srv/releases/current/apps/web/dist", "/srv/releases/cairn-a", "linux"), "/srv/releases/cairn-a/apps/web/dist");
  assert.equal(ownReleasePath("/srv/releases/Current/apps/web/dist", "/srv/releases/cairn-a", "linux"), "/srv/releases/Current/apps/web/dist", "POSIX compares case");
});

void test("a link path is normalized before it is matched, and a relative path is left for its own validation", () => {
  assert.equal(ownReleasePath(`${LINK.replaceAll("\\", "/")}/apps/web/dist`, RELEASE, "win32"), `${RELEASE}\\apps\\web\\dist`);
  assert.equal(ownReleasePath(`${LINK}\\.\\apps\\web\\dist`, RELEASE, "win32"), `${RELEASE}\\apps\\web\\dist`);
  assert.equal(ownReleasePath(`${LINK}\\..\\current\\apps`, RELEASE, "win32"), `${RELEASE}\\apps`);
  assert.equal(ownReleasePath("/srv/releases//current/./apps", "/srv/releases/cairn-a", "linux"), "/srv/releases/cairn-a/apps");
  for (const relative of ["releases\\current\\apps", "current/apps", "..\\releases\\current"]) {
    assert.equal(ownReleasePath(relative, RELEASE, "win32"), relative, relative);
  }
  assert.equal(ownReleasePath(`${LINK}x/apps`, RELEASE, "win32"), `${LINK}x/apps`, "an unrelated path keeps its own spelling");
});

void test("the running release is the real folder above the module, through any link", (context) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-own-release-")));
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  const release = join(root, "cairn-1642a099d9e88e71de51f4706b321219d13b27b2");
  mkdirSync(join(release, "packages", "sidecar", "dist"), { recursive: true });
  writeFileSync(join(release, "packages", "sidecar", "dist", "sidecar.js"), "");
  symlinkSync(release, join(root, "current"), process.platform === "win32" ? "junction" : "dir");
  assert.equal(runningRelease(pathToFileURL(join(root, "current", "packages", "sidecar", "dist", "sidecar.js")).href, 3), release);
  assert.equal(runningRelease(pathToFileURL(join(release, "packages", "sidecar", "dist", "sidecar.js")).href, 3), release);
});
