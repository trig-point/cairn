#!/usr/bin/env node
import { readFile } from "node:fs/promises";

const executable = process.argv[2];
if (executable === undefined) throw new Error("Executable path missing");
// Read the kernel's path before Node normalizes symlinks followed by parent traversal.
const source = await readFile(executable, "utf8");
process.argv.splice(1, 1);
await import(`data:text/javascript,${encodeURIComponent(source.replace(/^#![^\n]*\n/u, ""))}`);
