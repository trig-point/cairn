#!/usr/bin/env node
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { readGeminiPage } from "../src/cliproxy-page-asset.ts";

const from = new URL("../assets/cliproxy-page/", import.meta.url);
const to = new URL("../dist/cliproxy-page/", import.meta.url);
await mkdir(to, { recursive: true });
for (const name of await readdir(from)) {
  await copyFile(new URL(name, from), new URL(name, to));
  if (name !== "LICENSE") await readGeminiPage(new URL(name, to));
}
