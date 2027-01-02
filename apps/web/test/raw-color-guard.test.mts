import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import test from "node:test";
import { findRawColorLiterals, collectSourceFiles, browserSourceRoots } from "./support/raw-color-scan.mts";

const appRoot = resolve(import.meta.dirname, "..");

void test("browser source keeps raw colors in the token stylesheet", async () => {
  const sourceFilePaths: string[] = [];
  for (const sourceRoot of browserSourceRoots) {
    const found = await collectSourceFiles(sourceRoot);
    assert.ok(found.length > 0, `raw-color guard found no browser source files under ${sourceRoot}`);
    sourceFilePaths.push(...found);
  }

  const findings: string[] = [];
  for (const sourceFilePath of sourceFilePaths) {
    const sourceText = await readFile(sourceFilePath, "utf8");
    const rawColorLiterals = findRawColorLiterals(sourceText);
    if (rawColorLiterals.length > 0) {
      findings.push(
        `${relative(appRoot, sourceFilePath)}: ${rawColorLiterals.join(", ")}`,
      );
    }
  }

  assert.deepEqual(
    findings,
    [],
    `raw colors found outside token stylesheets (src/styles.css, src/features/corpus/ui/corpus-desktop.css):\n${findings.join("\n")}`,
  );
});

void test("findRawColorLiterals detects raw color syntax", () => {
  assert.deepEqual(
    findRawColorLiterals(
      "#abc #abcdef #12345678 rgb( rgba( hsl( hsla( oklch(",
    ),
    ["#abc", "#abcdef", "#12345678", "rgb(", "rgba(", "hsl(", "hsla(", "oklch("],
  );
  assert.deepEqual(
    findRawColorLiterals("var(--color-x) plain-word"),
    [],
  );
});

void test("findRawColorLiterals detects raw Tailwind palette classes", () => {
  assert.deepEqual(
    findRawColorLiterals("text-white bg-black/50 bg-black/60 backdrop:bg-black/60 bg-red-500 hover:text-emerald-700/80 dark:border-slate-900"),
    ["text-white", "bg-black/50", "bg-black/60", "backdrop:bg-black/60", "bg-red-500", "hover:text-emerald-700/80", "dark:border-slate-900"],
  );
  assert.deepEqual(
    findRawColorLiterals("bg-backdrop bg-backdrop-strong text-destructive-foreground text-primary-foreground text-whitespace my-text-white"),
    [],
  );
});
