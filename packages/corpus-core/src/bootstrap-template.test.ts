import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll as after, beforeAll as before, describe, it } from "vitest";
import { renderConventionsGuide } from "@cairn/core";
import { aidbWrite } from "./write.ts";
import { clearCorpusCache, loadCorpus, loadTopics } from "./corpus.ts";
import { WriteError } from "./errors.ts";
import { assertBootstrapFiles, createBootstrapTemplate, type BootstrapFile } from "./bootstrap-template.ts";

const requiredPaths = [
  "aidb-conventions.md",
  "_global/personal/.gitkeep",
  "_topics/.gitkeep",
  "_inbox/.gitkeep",
];
let scratch: string;

before(async () => {
  scratch = await mkdtemp(join(tmpdir(), "cairn-bootstrap-template-"));
});

after(async () => {
  clearCorpusCache();
  await rm(scratch, { recursive: true, force: true });
});

void describe("corpus bootstrap template", () => {
  void it("contains only the independently listed layout and rendered guide bytes", () => {
    const template = createBootstrapTemplate();
    const expectedFiles: readonly BootstrapFile[] = [
      { path: "aidb-conventions.md", text: `${renderConventionsGuide()}\n`, mode: "100644" },
      { path: "_global/personal/.gitkeep", text: "", mode: "100644" },
      { path: "_topics/.gitkeep", text: "", mode: "100644" },
      { path: "_inbox/.gitkeep", text: "", mode: "100644" },
    ];
    assert.deepEqual(template.files, expectedFiles);
    assert.deepEqual(template.files.map((file) => file.path), requiredPaths);
    assert.equal(template.version, 1);
    assert.equal(template.digest, createHash("sha256").update(JSON.stringify(expectedFiles)).digest("hex"));

    const representedPrefixes = new Map([
      ["_global/", "_global/personal/.gitkeep"],
      ["_global/personal/", "_global/personal/.gitkeep"],
      ["_topics/", "_topics/.gitkeep"],
      ["_inbox/", "_inbox/.gitkeep"],
    ]);
    for (const [prefix, path] of representedPrefixes) {
      assert.equal(template.files.some((file) => file.path === path && file.path.startsWith(prefix)), true, `missing layout prefix ${prefix}`);
    }

    const guide = template.files[0].text;
    assert.ok(guide.startsWith("AIDB document conventions. Pick the kind that best fits what you're writing, name the file to match, and include the required frontmatter."));
    assert.ok(guide.includes("Path: AIDB-relative, kebab-case, ending in .md."));
    assert.ok(guide.includes("## Postmortem (postmortem)"));
    assert.ok(guide.includes("## Handoff (handoff)"));
    assert.ok(guide.endsWith("\n"));
  });

  void it("accepts the exact rendered files and rejects missing, duplicate, extra, changed, or executable entries", () => {
    const template = createBootstrapTemplate();
    assert.doesNotThrow(() => assertBootstrapFiles(template.files));

    assert.throws(() => assertBootstrapFiles(template.files.slice(1)), /CORPUS_TEMPLATE_MISMATCH: file count/u);
    assert.throws(() => assertBootstrapFiles([...template.files, template.files[1]]), /CORPUS_TEMPLATE_MISMATCH: file count/u);
    assert.throws(() => assertBootstrapFiles([...template.files, { path: "sample.md", text: "sample\n", mode: "100644" }]), /CORPUS_TEMPLATE_MISMATCH: file count/u);

    const changedBytes = template.files.map((file) => file.path === "aidb-conventions.md" ? { ...file, text: `${file.text}changed` } : file);
    assert.throws(() => assertBootstrapFiles(changedBytes), /CORPUS_TEMPLATE_MISMATCH: aidb-conventions.md/u);

    const executable = template.files.map((file) => file.path === "_topics/.gitkeep" ? { ...file, mode: "100755" as BootstrapFile["mode"] } : file);
    assert.throws(() => assertBootstrapFiles(executable), /CORPUS_TEMPLATE_MISMATCH: _topics\/.gitkeep/u);

    const withoutGlobalPrefix = template.files.filter((file) => file.path !== "_global/personal/.gitkeep");
    assert.throws(() => assertBootstrapFiles(withoutGlobalPrefix), /CORPUS_TEMPLATE_MISMATCH: file count/u);
  });

  void it("keeps placeholders out of authoring and snapshot document and topic reads", async () => {
    const template = createBootstrapTemplate();
    const roots = [
      join(scratch, "authoring-root"),
      join(scratch, "publisher-home", "snapshots", "0123456789abcdef0123456789abcdef01234567"),
    ];
    for (const root of roots) {
      for (const file of template.files) {
        const path = join(root, file.path);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, file.text, { mode: 0o644 });
      }
      clearCorpusCache();
      const corpus = await loadCorpus({ aidbRoot: root, forceFresh: true });
      assert.equal(corpus.docs.some((doc) => doc.path.endsWith(".gitkeep")), false, root);
      assert.deepEqual(corpus.topics, []);
      const topicRead = await loadTopics(root);
      assert.deepEqual(topicRead.topics, []);
      assert.deepEqual(topicRead.coverageFailures, []);
    }
  });

  void it("rejects a placeholder path when passed through the document writer", async () => {
    const root = join(scratch, "writer-root");
    await mkdir(root, { recursive: true });
    await assert.rejects(
      aidbWrite({ relativePath: "_global/personal/.gitkeep", content: "", source: "mcp:test", aidbRoot: root }),
      (error: unknown) => error instanceof WriteError && error.code === "INVALID_PATH",
    );
  });
});
