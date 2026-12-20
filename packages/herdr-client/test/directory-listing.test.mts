import { linkDirectory } from "../../../test-support/symlink.mts";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep, win32 } from "node:path";
import test from "node:test";
import fc from "fast-check";
import {
  asciiCaseInsensitiveEqual,
  DirectoryListing,
  isInsideRoot,
} from "../src/directory-listing.ts";

function request(relativePath: string, nodeId = "local-node") {
  return {
    type: "directory.list" as const,
    requestId: `directory-${relativePath || "root"}`,
    nodeId,
    relativePath,
  };
}

function resolveRequest(path: string, nodeId = "local-node") {
  return {
    type: "directory.resolve" as const,
    requestId: `resolve-${path}`,
    nodeId,
    path,
  };
}

function isCanonicalPathInsideRoot(canonicalRoot: string, candidatePath: string): boolean {
  const relativePath = relative(canonicalRoot, candidatePath);
  return relativePath === "" || (
    relativePath !== ".." &&
    !relativePath.startsWith(".." + sep) &&
    !isAbsolute(relativePath)
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

void test("lists root directories sorted, includes root symlinks, and refuses symlink targets", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-herdr-directory-"));
  const outside = await mkdtemp(join(tmpdir(), "cairn-herdr-directory-outside-"));
  try {
    const resolvedRoot = await realpath(root);
    await mkdir(join(root, "zeta"));
    await mkdir(join(root, "alpha"));
    await linkDirectory(join(root, "alpha"), join(root, "linked"));
    await linkDirectory(outside, join(root, "escape"));
    await writeFile(join(root, "file.txt"), "x");
    const listing = new DirectoryListing("local-node", root);

    const rootResponse = await listing.list(request(""));
    assert.equal(rootResponse.type, "directory.listing");
    if (rootResponse.type === "directory.listing" && "absolutePath" in rootResponse) {
      assert.deepEqual(
        rootResponse.directories.map((directory) => directory.name),
        ["alpha", "escape", "linked", "zeta"],
      );
      assert.equal(rootResponse.absolutePath, resolvedRoot);
      assert.equal(rootResponse.truncated, false);
    }

    for (const relativePath of ["linked", "escape"]) {
      const response = await listing.list(request(relativePath));
      assert.equal(response.type, "error", relativePath);
      if (response.type === "error") {
        assert.equal(response.code, "path-outside-root");
        assert.doesNotMatch(response.message, new RegExp(escapeRegExp(root), "u"));
        assert.doesNotMatch(response.message, /Error|at /u);
      }
    }
  } finally {
    await rm(root, { force: true, recursive: true });
    await rm(outside, { force: true, recursive: true });
  }
});

void test("red: refuses invalid paths and no root without revealing filesystem details", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-herdr-directory-red-"));
  try {
    const listing = new DirectoryListing("local-node", root);
    for (const relativePath of ["../outside", "/absolute", "C:/absolute", "nested/../outside"]) {
      const response = await listing.list(request(relativePath));
      assert.equal(response.type, "error", relativePath);
      if (response.type === "error") {
        assert.equal(response.code, "path-outside-root");
        assert.doesNotMatch(response.message, new RegExp(escapeRegExp(root), "u"));
        assert.doesNotMatch(response.message, /Error|at /u);
      }
    }

    const foreignResponse = await listing.list(request("", "remote-node"));
    assert.equal(foreignResponse.type, "error");
    if (foreignResponse.type === "error") {
      assert.equal(foreignResponse.code, "machine-not-local");
      assert.match(foreignResponse.message, /local-node/u);
      assert.doesNotMatch(foreignResponse.message, new RegExp(escapeRegExp(root), "u"));
      assert.doesNotMatch(foreignResponse.message, /Error|at /u);
    }

    const noRootResponse = await new DirectoryListing("local-node", undefined).list(request(""));
    assert.equal(noRootResponse.type, "error");
    if (noRootResponse.type === "error") {
      assert.equal(noRootResponse.code, "not-found");
      assert.match(noRootResponse.message, /no spawn root is configured/u);
      assert.doesNotMatch(noRootResponse.message, /Error|at /u);
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

void test("resolves installed directories through a linked spawn root", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-linked-spawn-root-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "real", "projects");
  await mkdir(join(root, "child"), { recursive: true });
  const linkedParent = join(directory, "linked");
  await linkDirectory(join(directory, "real"), linkedParent);
  const linkedRoot = join(linkedParent, "projects");
  const listing = new DirectoryListing("local-node", linkedRoot);
  for (const path of [join(linkedRoot, "child"), join(root, "child")]) {
    assert.deepEqual(await listing.resolve(resolveRequest(path)), {
      type: "directory.resolved", requestId: `resolve-${path}`, nodeId: "local-node",
      relativePath: "child", absolutePath: await realpath(join(root, "child")),
    });
  }
});

void test("reports a symlink loop and an invalid root as typed failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-herdr-directory-loop-"));
  try {
    await linkDirectory(join(root, "loop"), join(root, "loop"));
    const loopResponse = await new DirectoryListing("local-node", root).list(request("loop"));
    assert.equal(loopResponse.type, "error");
    if (loopResponse.type === "error") assert.equal(loopResponse.code, "not-found");
  } finally {
    await rm(root, { force: true, recursive: true });
  }

  const invalidRootResponse = await new DirectoryListing(
    "local-node",
    "/definitely/missing/cairn-root",
  ).list(request(""));
  assert.equal(invalidRootResponse.type, "error");
  if (invalidRootResponse.type === "error") assert.equal(invalidRootResponse.code, "not-found");
});

void test("Properties: containment uses an independent canonical-root oracle", async () => {
  const safeSegment = fc.stringMatching(/^[A-Za-z0-9_-]{1,8}$/u);

  await fc.assert(fc.asyncProperty(
    fc.array(safeSegment, { minLength: 0, maxLength: 4 }),
    async (segments) => {
      const root = await mkdtemp(join(tmpdir(), "cairn-herdr-directory-property-"));
      try {
        const resolvedRoot = await realpath(root);
        let currentPath = root;
        for (const segment of segments) {
          currentPath = join(currentPath, segment);
          await mkdir(currentPath, { recursive: true });
        }
        const response = await new DirectoryListing("local-node", root).list(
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
      const root = await mkdtemp(join(tmpdir(), "cairn-herdr-directory-link-property-"));
      const outside = await mkdtemp(join(tmpdir(), "cairn-herdr-directory-link-outside-"));
      try {
        const linkPath = join(root, ...linkSegments);
        await mkdir(join(root, ...linkSegments.slice(0, -1)), { recursive: true });
        await linkDirectory(outside, linkPath);
        const response = await new DirectoryListing("local-node", root).list(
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
      const root = await mkdtemp(join(tmpdir(), "cairn-herdr-directory-nested-property-"));
      const outside = await mkdtemp(join(tmpdir(), "cairn-herdr-directory-nested-outside-"));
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
        const response = await new DirectoryListing(
          "local-node",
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

void test("refuses a target swapped for an outside symlink during handle-bound enumeration", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-herdr-directory-swap-"));
  const target = join(root, "target");
  const originalTarget = join(root, "target-original");
  const outside = await mkdtemp(join(tmpdir(), "cairn-herdr-directory-swap-outside-"));
  try {
    await mkdir(target);
    await mkdir(join(outside, "private"));
    let swapped = false;
    const fileSystem = {
      realpath,
      lstat: async (path: string) => lstat(path, { bigint: true }),
      stat: async (path: string) => stat(path, { bigint: true }),
      openDirectory: async (path: string) => {
        const originalStats = await stat(path, { bigint: true });
        return {
          fstat: async () => swapped ? stat(path, { bigint: true }) : originalStats,
          readdir: async () => {
            const entries = await readdir(path, { withFileTypes: true });
            if (!swapped) {
              swapped = true;
              await rename(target, originalTarget);
              await linkDirectory(outside, target);
            }
            return entries;
          },
          close: () => Promise.resolve(),
        };
      },
    };
    const response = await new DirectoryListing("local-node", root, fileSystem).list(request("target"));
    assert.equal(response.type, "error");
    if (response.type === "error") assert.equal(response.code, "path-outside-root");
  } finally {
    await rm(root, { force: true, recursive: true });
    await rm(outside, { force: true, recursive: true });
  }
});

void test("ASCII-only case comparison and Windows containment reject deceptive paths", () => {
  assert.equal(asciiCaseInsensitiveEqual("C:\\SAFE", "c:\\safe"), true);
  assert.equal(asciiCaseInsensitiveEqual("mavis", "ｍavis"), false);
  assert.equal(asciiCaseInsensitiveEqual("mavis", "m\u200Bavis"), false);
  assert.equal(asciiCaseInsensitiveEqual("mavis", "m\u200Cavis"), false);

  const rootPath = "C:\\fixture\\mavis";
  assert.equal(isInsideRoot("C:\\safe", "c:\\SAFE", "win32"), true);
  assert.equal(isInsideRoot("c:\\SAFE", "c:\\SAFE\\child", "win32"), true);
  assert.equal(isInsideRoot("C:\\safe", "C:\\safety", "win32"), false);
  assert.equal(isInsideRoot("C:\\safe", "D:\\safe", "win32"), false);
  assert.equal(isInsideRoot(rootPath, "C:\\fixture\\ｍavis\\private", "win32"), false);
  assert.equal(isInsideRoot(rootPath, "C:\\fixture\\m\u200Bavis\\private", "win32"), false);
  assert.equal(isInsideRoot(rootPath, "C:\\fixture\\m\u200Cavis\\private", "win32"), false);

  const adversarialPath = win32.join(rootPath, "..", "outside");
  assert.equal(isInsideRoot(rootPath, adversarialPath, "win32"), false);
});
