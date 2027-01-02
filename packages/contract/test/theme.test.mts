import assert from "node:assert/strict";
import test from "node:test";
import { z as zod } from "zod";
import {
  BUILT_IN_THEMES, DEFAULT_THEME, MAX_THEME_BYTES, THEME_DERIVED_MIXES, THEME_TOKEN_CONSUMERS,
  XTERM_MINIMUM_CONTRAST_RATIO, compileThemeColor, isStrictThemeColor, parseAndCompileTheme,
  parseThemeJsonText, themeJsonSchemaV1, validateThemeFilename, type ThemeDocument,
} from "../src/theme.ts";

const cloneDefault = (): ThemeDocument => structuredClone(DEFAULT_THEME);

void test("importing @cairn/contract/theme configures Zod jitless mode for browser CSP", () => {
  assert.equal(zod.config().jitless, true);
});

void test("built-in themes, defaults, backdrop tokens, wide-gamut OKLCH clamping, and JSON schema compile cleanly", () => {
  assert.ok(BUILT_IN_THEMES.length >= 1);
  for (const starter of BUILT_IN_THEMES) {
    const result = parseAndCompileTheme(starter);
    assert.equal(result.ok, true, result.ok ? "" : JSON.stringify(result.failures));
    if (!result.ok) continue;
    assert.equal(result.compiled.modes.light.cssVars["--color-backdrop"], "rgb(0 0 0 / 0.25)");
    assert.equal(result.compiled.modes.dark.cssVars["--color-backdrop-strong"], "rgb(0 0 0 / 0.72)");
    assert.equal(result.compiled.modes.light.cssVars["--diff-remove-bg"]?.startsWith("rgb("), true);
    assert.equal(Object.hasOwn(result.compiled.modes.light.cssVars, "--color-term-dim"), false);
    assert.equal(Object.hasOwn(result.compiled.modes.light.cssVars, "--color-scrim"), false);
    assert.equal(result.compiled.modes.light.cssVars["--spacing-1"], "calc(4px * var(--ui-zoom) * var(--theme-spacing-scale))");
    assert.equal(result.compiled.modes.light.xterm.minimumContrastRatio, XTERM_MINIMUM_CONTRAST_RATIO);
    assert.equal(result.compiled.fonts.sans, '"Inter", system-ui, sans-serif');
    assert.equal(result.compiled.fonts.mono, '"IBM Plex Mono", ui-monospace, "Menlo", monospace');
  }
  const oklchTheme = cloneDefault();
  oklchTheme.modes.light.ok = "oklch(0.45 0.35 145)";
  const oklchResult = parseAndCompileTheme(oklchTheme);
  assert.equal(oklchResult.ok, true, oklchResult.ok ? "" : JSON.stringify(oklchResult.failures));
  assert.match(oklchResult.ok ? (oklchResult.compiled.modes.light.cssVars["--color-ok"] ?? "") : "", /^#[0-9a-f]{6}$/u);
  assert.equal(themeJsonSchemaV1["type"], "object");
  assert.equal(themeJsonSchemaV1["additionalProperties"], false);
});

void test("theme schema rejects unsafe ids, filenames, control and U+061C bidi chars, fonts, unknown keys, and >64 KiB", () => {
  for (const badId of ["con", "nul", "com1", "lpt9", "Bad_Id", "a"]) {
    assert.equal(parseAndCompileTheme({ ...cloneDefault(), id: badId }).ok, false, badId);
  }
  assert.equal(validateThemeFilename("cairn-default.theme.json", "cairn-default").ok, true);
  assert.equal(validateThemeFilename("other.theme.json", "cairn-default").ok, false);
  assert.equal(validateThemeFilename("con.theme.json", "con").ok, false);
  assert.equal(parseAndCompileTheme({ ...cloneDefault(), name: "دریا\u200cشب" }).ok, true);
  assert.equal(parseAndCompileTheme({ ...cloneDefault(), name: "👩\u200d💻" }).ok, true);
  assert.equal(parseAndCompileTheme({ ...cloneDefault(), name: "Bad\u202eName" }).ok, false);
  assert.equal(parseAndCompileTheme({ ...cloneDefault(), name: "Bad\u061cName" }).ok, false);
  assert.equal(parseAndCompileTheme({ ...cloneDefault(), name: "\u200b" }).ok, false);
  assert.equal(parseAndCompileTheme({ ...cloneDefault(), name: "\u200d" }).ok, false);
  assert.equal(parseAndCompileTheme({ ...cloneDefault(), name: " \u200c\u200d " }).ok, false);
  assert.equal(parseAndCompileTheme({ ...cloneDefault(), description: "Has\u061cMark" }).ok, false);
  assert.equal(parseAndCompileTheme({ ...cloneDefault(), description: "Zero\u200bWidth" }).ok, false);
  assert.equal(parseAndCompileTheme({ ...cloneDefault(), author: "Line\nBreak" }).ok, false);
  assert.equal(parseAndCompileTheme({ ...cloneDefault(), extra: 1 }).ok, false);
  assert.equal(parseAndCompileTheme({ ...cloneDefault(), fonts: { sans: ["inherit"] } }).ok, false);
  assert.equal(parseAndCompileTheme({ ...cloneDefault(), fonts: { mono: ["Fira; url(x)"] } }).ok, false);
  const oversized = parseThemeJsonText(`{"pad":"${"a".repeat(MAX_THEME_BYTES)}"}`);
  assert.equal(oversized.ok, false);
  assert.equal(oversized.ok ? "" : oversized.failures[0]?.code, "oversized");
  const badJson = parseThemeJsonText("{not-json");
  assert.equal(badJson.ok, false);
  assert.equal(badJson.ok ? "" : badJson.failures[0]?.code, "invalid-json");
});

void test("color grammar rejects unsafe CSS forms, enforces opaque alpha, and collects all errors across modes", () => {
  for (const okColor of ["#abc", "#1a1a18", "#1a1a18ff", "rgb(10 20 30)", "rgb(10 20 30 / 0.5)", "hsl(220 60% 45%)", "oklch(0.55 0.14 250 / 0.2)"]) {
    assert.equal(isStrictThemeColor(okColor), true, okColor);
  }
  for (const badColor of ["red", "color(display-p3 1 0 0)", "lab(50% 40 59)", "var(--x)", "calc(1)", "url(x)", "rgb(0 0 0 /*c*/)", "oklch(none 0 0)", "rgb(1e2 0 0)"]) {
    assert.equal(isStrictThemeColor(badColor), false, badColor);
  }
  assert.equal(compileThemeColor("rgb(26 26 24 / 0.8)", false).ok, false);
  assert.equal(compileThemeColor("rgb(26 26 24 / 0.8)", true).ok, true);
  const multiError = cloneDefault();
  multiError.modes.light.ink = "rgb(26 26 24 / 0.8)";
  multiError.modes.light.backdrop = "var(--bad)";
  multiError.modes.dark.bg = "red";
  multiError.modes.dark.ansi = { blue: "lab(50% 40 59)" };
  const result = parseAndCompileTheme(multiError);
  assert.equal(result.ok, false);
  const failedPaths = result.ok ? [] : result.failures.map((failure) => failure.path);
  assert.deepEqual(failedPaths, ["modes.light.ink", "modes.light.backdrop", "modes.dark.bg", "modes.dark.ansi.blue"]);
});

void test("THEME_DERIVED_MIXES and THEME_TOKEN_CONSUMERS tables match exact expected keys and values", () => {
  assert.deepEqual(THEME_DERIVED_MIXES, {
    diffAddAlpha: 0.16, diffRemoveAlpha: 0.16, accentBadgeAlpha: 0.15,
    termSelectionAlpha: 0.28, backdropLightAlpha: 0.25, backdropDarkAlpha: 0.5, backdropStrongLightAlpha: 0.5, backdropStrongDarkAlpha: 0.72,
  });
  const expectedVars: Record<string, string> = {
    bg: "--color-bg", bgSunk: "--color-bg-sunk", surface: "--color-surface", surfaceRaised: "--color-surface-raised",
    border: "--color-border", borderStrong: "--color-border-strong", inputBorder: "--color-input-border",
    ink: "--color-ink", ink2: "--color-ink-2", ink3: "--color-ink-3",
    accent: "--color-accent", accentFg: "--color-accent-fg", needsHuman: "--color-needs-human", needsHumanFg: "--color-needs-human-fg",
    caution: "--color-caution", cautionFg: "--color-caution-fg", ok: "--color-ok", okFg: "--color-ok-fg",
    diagramCritical: "--diagram-critical", codeBg: "--code-bg", codeFg: "--code-fg", codeBorder: "--code-border",
    diffAddBg: "--diff-add-bg", diffAddFg: "--diff-add-fg", diffRemoveBg: "--diff-remove-bg", diffRemoveFg: "--diff-remove-fg",
    backdrop: "--color-backdrop", backdropStrong: "--color-backdrop-strong",
    termBg: "--color-term-bg", termFg: "--color-term-fg", termCursor: "--color-term-cursor", termSelectionBg: "--color-term-selection-bg",
  };
  assert.deepEqual(Object.fromEntries(Object.entries(THEME_TOKEN_CONSUMERS).map(([slot, meta]) => [slot, meta.cssVar])), expectedVars);
});
