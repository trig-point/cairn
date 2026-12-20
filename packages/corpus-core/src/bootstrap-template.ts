import { createHash } from "node:crypto";
import { renderConventionsGuide } from "@cairn/core";

export type BootstrapFile = Readonly<{ path: string; text: string; mode: "100644" }>;
export type BootstrapTemplate = Readonly<{ version: 1; files: readonly BootstrapFile[]; digest: string }>;

export function createBootstrapTemplate(): BootstrapTemplate {
  const files: readonly BootstrapFile[] = [
    { path: "aidb-conventions.md", text: `${renderConventionsGuide()}\n`, mode: "100644" },
    { path: "_global/personal/.gitkeep", text: "", mode: "100644" },
    { path: "_topics/.gitkeep", text: "", mode: "100644" },
    { path: "_inbox/.gitkeep", text: "", mode: "100644" },
  ];
  const digest = createHash("sha256").update(JSON.stringify(files)).digest("hex");
  return { version: 1, files, digest };
}

export function assertBootstrapFiles(files: readonly BootstrapFile[], template = createBootstrapTemplate()): void {
  if (files.length !== template.files.length) throw new Error("CORPUS_TEMPLATE_MISMATCH: file count");
  for (const expected of template.files) {
    const matches = files.filter((file) => file.path === expected.path);
    if (matches.length !== 1 || matches[0]?.text !== expected.text || matches[0]?.mode !== expected.mode) {
      throw new Error(`CORPUS_TEMPLATE_MISMATCH: ${expected.path}`);
    }
  }
}
