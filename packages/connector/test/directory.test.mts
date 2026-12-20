import { linkDirectory } from "../../../test-support/symlink.mts";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { ConnectorDirectoryListing } from "../src/index.ts";
import { isInsideRoot } from "@cairn/herdr-client";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isCanonicalPathInsideRoot(canonicalRoot: string, candidatePath: string): boolean {
  const relativePath = relative(canonicalRoot, candidatePath);
  return relativePath === "" || (
    relativePath !== ".." &&
    !relativePath.startsWith(`..${sep}`) &&
    !isAbsolute(relativePath)
  );
}

function request(relativePath: string) {
  return {
    type: "directory.list" as const,
    requestId: `directory-${relativePath || "root"}`,
    nodeId: "connector-node",
    relativePath,
  };
}

function resolveRequest(path: string) {
  return {
    type: "directory.resolve" as const,
    requestId: `resolve-${path}`,
    nodeId: "connector-node",
    path,
  };
}

void test("resolver returns canonical paths only for directories inside the root", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-connector-resolve-"));
  const outside = await mkdtemp(join(tmpdir(), "cairn-connector-resolve-outside-"));
  try {
    await mkdir(join(root, "inside"));
    await writeFile(join(root, "file"), "file");
    await linkDirectory(outside, join(root, "escape"));
    const listing = new ConnectorDirectoryListing("connector-node", root);
    const insideResponse = await listing.resolve(resolveRequest("inside"));
    assert.equal(insideResponse.type, "directory.resolved");
    if (insideResponse.type === "directory.resolved" && "relativePath" in insideResponse && "absolutePath" in insideResponse) {
      assert.equal(insideResponse.relativePath, "inside");
      assert.equal(insideResponse.absolutePath, await realpath(join(root, "inside")));
    }
    const relativeResponse = await listing.resolve(resolveRequest("./inside/../inside"));
    assert.equal(relativeResponse.type, "directory.resolved");
    if (
      relativeResponse.type === "directory.resolved" &&
      "relativePath" in relativeResponse &&
      "absolutePath" in relativeResponse &&
      insideResponse.type === "directory.resolved" &&
      "relativePath" in insideResponse &&
      "absolutePath" in insideResponse
    ) {
      assert.equal(relativeResponse.relativePath, insideResponse.relativePath);
      assert.equal(relativeResponse.absolutePath, insideResponse.absolutePath);
    }
    const missingInside = await listing.resolve(resolveRequest("missing"));
    assert.deepEqual(missingInside, {
      type: "directory.resolved",
      requestId: "resolve-missing",
      nodeId: "connector-node",
      reason: "not_found",
    });
    const fileResponse = await listing.resolve(resolveRequest("file"));
    assert.equal(fileResponse.type, "directory.resolved");
    if (fileResponse.type === "directory.resolved" && "reason" in fileResponse) assert.equal(fileResponse.reason, "not_directory");
    const outsideResponse = await listing.resolve(resolveRequest("../outside"));
    assert.equal(outsideResponse.type, "directory.resolved");
    if (outsideResponse.type === "directory.resolved" && "reason" in outsideResponse) assert.equal(outsideResponse.reason, "outside_root");
    const escapeResponse = await listing.resolve(resolveRequest("escape"));
    assert.equal(escapeResponse.type, "directory.resolved");
    if (escapeResponse.type === "directory.resolved" && "reason" in escapeResponse) assert.equal(escapeResponse.reason, "outside_root");
  } finally {
    await rm(root, { force: true, recursive: true });
    await rm(outside, { force: true, recursive: true });
  }
});

void test("containment uses directory boundaries and Windows normalization", () => {
  assert.equal(isInsideRoot("C:\\Work", "c:\\work\\project", "win32"), true);
  assert.equal(isInsideRoot("C:\\Work", "C:\\Worktree", "win32"), false);
  assert.equal(isInsideRoot("\\\\server\\share\\root", "\\\\SERVER\\SHARE\\root\\child", "win32"), true);
});

void test("Properties: containment refuses generated paths that resolve outside the connector root", async () => {
  const safeSegment = fc.stringMatching(/^[A-Za-z0-9_-]{1,8}$/u);

  await fc.assert(fc.asyncProperty(
    fc.array(safeSegment, { minLength: 0, maxLength: 4 }),
    async (segments) => {
      const root = await mkdtemp(join(tmpdir(), "cairn-connector-directory-property-"));
      try {
        const resolvedRoot = await realpath(root);
        let currentPath = root;
        for (const segment of segments) {
          currentPath = join(currentPath, segment);
          await mkdir(currentPath, { recursive: true });
        }
        const response = await new ConnectorDirectoryListing("connector-node", root).list(
          request(segments.join("/")),
        );
        assert.equal(response.type, "directory.listing");
        if (response.type === "directory.listing" && "absolutePath" in response) {
          assert.equal(isCanonicalPathInsideRoot(resolvedRoot, response.absolutePath), true);
        }
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  ), { numRuns: 40 });

  await fc.assert(fc.asyncProperty(
    fc.array(safeSegment, { minLength: 1, maxLength: 3 }),
    async (linkSegments) => {
      const root = await mkdtemp(join(tmpdir(), "cairn-connector-directory-link-property-"));
      const outside = await mkdtemp(join(tmpdir(), "cairn-connector-directory-link-outside-"));
      try {
        const linkPath = join(root, ...linkSegments);
        await mkdir(join(root, ...linkSegments.slice(0, -1)), { recursive: true });
        await linkDirectory(outside, linkPath);
        const response = await new ConnectorDirectoryListing("connector-node", root).list(
          request(linkSegments.join("/")),
        );
        assert.equal(response.type, "error");
        if (response.type === "error") {
          assert.equal(response.code, "path-outside-root");
          assert.doesNotMatch(response.message, new RegExp(escapeRegExp(root), "u"));
          assert.doesNotMatch(response.message, /Error|at /u);
        }
      } finally {
        await rm(root, { force: true, recursive: true });
        await rm(outside, { force: true, recursive: true });
      }
    },
  ), { numRuns: 20 });

  await fc.assert(fc.asyncProperty(
    fc.array(safeSegment, { minLength: 1, maxLength: 3 }),
    async (nestedSegments) => {
      const root = await mkdtemp(join(tmpdir(), "cairn-connector-directory-nested-property-"));
      const outside = await mkdtemp(join(tmpdir(), "cairn-connector-directory-nested-outside-"));
      try {
        const resolvedRoot = await realpath(root);
        const relativePath = ["nested", ...nestedSegments].join("/");
        const walkedTarget = join(resolvedRoot, "nested", ...nestedSegments);
        await mkdir(walkedTarget, { recursive: true });
        const walkedTargetStats = await lstat(walkedTarget, { bigint: true });
        const fileSystem = {
          realpath: async (path: string) => path === walkedTarget ? outside : realpath(path),
          lstat: async (path: string) => lstat(path, { bigint: true }),
          stat: async (path: string) => stat(path, { bigint: true }),
          openDirectory: () => Promise.resolve({
            fstat: () => Promise.resolve(walkedTargetStats),
            readdir: () => Promise.resolve([]),
            close: () => Promise.resolve(),
          }),
        };
        const response = await new ConnectorDirectoryListing(
          "connector-node",
          root,
          fileSystem,
        ).list(request(relativePath));
        if (response.type === "directory.listing" && "absolutePath" in response) {
          assert.equal(isCanonicalPathInsideRoot(resolvedRoot, response.absolutePath), true);
          return;
        }
        assert.equal(response.type, "error");
        if (response.type === "error") {
          assert.equal(response.code, "path-outside-root");
          assert.doesNotMatch(response.message, new RegExp(escapeRegExp(root), "u"));
          assert.doesNotMatch(response.message, /Error|at /u);
        }
      } finally {
        await rm(root, { force: true, recursive: true });
        await rm(outside, { force: true, recursive: true });
      }
    },
  ), { numRuns: 20 });
});
