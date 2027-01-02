import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILT_IN_THEMES, DEFAULT_THEME, MAX_THEME_BYTES, THEME_DERIVED_MIXES, THEME_TOKEN_CONSUMERS,
  XTERM_MINIMUM_CONTRAST_RATIO, compileAndValidateTheme, findContrastHint, formatContrastRatio,
  isStrictThemeColor, parseThemeJsonText, themeJsonSchemaV1, validateThemeFilename, type ThemeDocument,
} from "../src/theme.ts";

const cloneDefault = (): ThemeDocument => structuredClone(DEFAULT_THEME);

void test("built-in themes, wide-gamut OKLCH clamping, and JSON schema compile cleanly", () => {
  assert.ok(BUILT_IN_THEMES.length >= 1);
  for (const starter of BUILT_IN_THEMES) {
    const res = compileAndValidateTheme(starter);
    assert.equal(res.ok, true, res.ok ? "" : JSON.stringify(res.failures));
    if (!res.ok) continue;
    assert.equal(res.compiled.modes.light.cssVars["--diff-remove-bg"]?.startsWith("rgb("), true);
    assert.equal(Object.hasOwn(res.compiled.modes.light.cssVars, "--color-term-dim"), false);
    assert.equal(res.compiled.modes.light.cssVars["--spacing-1"], "calc(4px * var(--ui-zoom) * var(--theme-spacing-scale))");
    assert.equal(res.compiled.modes.light.xterm.minimumContrastRatio, XTERM_MINIMUM_CONTRAST_RATIO);
    assert.equal(res.compiled.fonts.sans, '"Inter", system-ui, sans-serif');
    assert.equal(res.compiled.fonts.mono, '"IBM Plex Mono", ui-monospace, "Menlo", monospace');
  }
  const oklchTheme = cloneDefault();
  oklchTheme.modes.light.ok = "oklch(0.45 0.35 145)";
  const oRes = compileAndValidateTheme(oklchTheme);
  assert.equal(oRes.ok, true, oRes.ok ? "" : JSON.stringify(oRes.failures));
  assert.match(oRes.ok ? (oRes.compiled.modes.light.cssVars["--color-ok"] ?? "") : "", /^#[0-9a-f]{6}$/u);
  assert.equal(themeJsonSchemaV1["type"], "object");
  assert.equal(themeJsonSchemaV1["additionalProperties"], false);
});

void test("theme schema rejects unsafe ids, filenames, text chars, fonts, unknown keys, and >64 KiB", () => {
  for (const badId of ["con", "nul", "com1", "lpt9", "Bad_Id", "a"]) {
    assert.equal(compileAndValidateTheme({ ...cloneDefault(), id: badId }).ok, false, badId);
  }
  assert.equal(validateThemeFilename("cairn-default.theme.json", "cairn-default").ok, true);
  assert.equal(validateThemeFilename("other.theme.json", "cairn-default").ok, false);
  assert.equal(validateThemeFilename("con.theme.json", "con").ok, false);
  assert.equal(compileAndValidateTheme({ ...cloneDefault(), name: "Bad\u202eName" }).ok, false);
  assert.equal(compileAndValidateTheme({ ...cloneDefault(), author: "Line\nBreak" }).ok, false);
  assert.equal(compileAndValidateTheme({ ...cloneDefault(), extra: 1 }).ok, false);
  assert.equal(compileAndValidateTheme({ ...cloneDefault(), fonts: { sans: ["inherit"] } }).ok, false);
  assert.equal(compileAndValidateTheme({ ...cloneDefault(), fonts: { mono: ["Fira; url(x)"] } }).ok, false);
  const oversized = parseThemeJsonText(`{"pad":"${"a".repeat(MAX_THEME_BYTES)}"}`);
  assert.equal(oversized.ok, false);
  assert.equal(oversized.ok ? "" : oversized.failures[0]?.code, "oversized");
  const badJson = parseThemeJsonText("{not-json");
  assert.equal(badJson.ok, false);
  assert.equal(badJson.ok ? "" : badJson.failures[0]?.code, "invalid-json");
});

void test("color grammar rejects unsafe CSS forms and enforces opaque vs translucent alpha", () => {
  for (const okColor of ["#abc", "#1a1a18", "#1a1a18ff", "rgb(10 20 30)", "rgb(10 20 30 / 0.5)", "hsl(220 60% 45%)", "oklch(0.55 0.14 250 / 0.2)"]) {
    assert.equal(isStrictThemeColor(okColor), true, okColor);
  }
  for (const badColor of ["red", "color(display-p3 1 0 0)", "lab(50% 40 59)", "var(--x)", "calc(1)", "url(x)", "rgb(0 0 0 /*c*/)", "oklch(none 0 0)", "rgb(1e2 0 0)"]) {
    assert.equal(isStrictThemeColor(badColor), false, badColor);
  }
  const opaqueAlpha = cloneDefault();
  opaqueAlpha.modes.light.ink = "rgb(26 26 24 / 0.8)";
  const res = compileAndValidateTheme(opaqueAlpha);
  assert.equal(res.ok, false);
  assert.equal(res.ok ? "" : res.failures[0]?.code, "color");
  const badSelection = cloneDefault();
  badSelection.modes.dark.termSelectionBg = "rgb(255 255 255 / 0.7)";
  const selRes = compileAndValidateTheme(badSelection);
  assert.equal(selRes.ok, false);
  assert.equal(selRes.ok ? "" : selRes.failures.some((f) => f.pair === "termFg on termSelectionBg"), true);
});

void test("contrast gate checks unrounded 4.4999 boundary, floors display ratio, enforces polarity, and gates ANSI", () => {
  assert.equal(formatContrastRatio(4.499), 4.49);
  const borderline = cloneDefault();
  borderline.modes.light.ink3 = "#6d6d6d";
  borderline.modes.light.bgSunk = "#efefef";
  const bRes = compileAndValidateTheme(borderline);
  assert.equal(bRes.ok, false);
  if (!bRes.ok) {
    const f = bRes.failures.find((x) => x.pair === "ink3 on bgSunk");
    assert.equal(f?.actualRatio, 4.49);
  }
  const inverted = cloneDefault();
  inverted.modes.light.bg = "#131315";
  inverted.modes.light.ink = "#e6e6e2";
  const invRes = compileAndValidateTheme(inverted);
  assert.equal(invRes.ok, false);
  assert.equal(invRes.ok ? "" : invRes.failures.some((f) => f.code === "polarity"), true);
  const badAnsi = cloneDefault();
  badAnsi.modes.dark.ansi = { blue: "#1d1d22" };
  const ansiRes = compileAndValidateTheme(badAnsi);
  assert.equal(ansiRes.ok, false);
  assert.equal(ansiRes.ok ? "" : ansiRes.failures.some((f) => f.pair === "ansi.blue on termBg"), true);
});

void test("OKLCH hint solver returns all failures, passes when re-fed, handles #767575, and returns null when impossible", () => {
  const doc = cloneDefault();
  doc.modes.light.ink3 = "#85857d";
  doc.modes.dark.inputBorder = "#45454c";
  const res = compileAndValidateTheme(doc);
  assert.equal(res.ok, false);
  if (!res.ok) {
    const ink3Fail = res.failures.find((f) => f.path === "modes.light.ink3");
    const inputFail = res.failures.find((f) => f.path === "modes.dark.inputBorder");
    assert.ok(ink3Fail?.hint?.suggestedHex && inputFail?.hint?.suggestedHex);
    assert.ok(ink3Fail.hint.suggestedOklch?.startsWith("oklch("));
    doc.modes.light.ink3 = ink3Fail.hint.suggestedHex;
    doc.modes.dark.inputBorder = inputFail.hint.suggestedHex;
    assert.equal(compileAndValidateTheme(doc).ok, true);
  }
  const tightHint = findContrastHint("#888888", [{ bgHex: "#767575", required: 4.5, label: "fg on #767575" }]);
  assert.match(tightHint.suggestedHex ?? "", /^#[0-9a-f]{6}$/u);
  const impossible = findContrastHint("#808080", [
    { bgHex: "#e5e5e5", required: 4.5, label: "fg on light" },
    { bgHex: "#151515", required: 4.5, label: "fg on dark" },
  ]);
  assert.equal(impossible.suggestedHex, null);
  assert.equal(impossible.suggestedOklch, null);
  assert.match(impossible.guidance ?? "", /fg on light/);
});

void test("THEME_DERIVED_MIXES and THEME_TOKEN_CONSUMERS tables match exact expected keys and values", () => {
  assert.deepEqual(THEME_DERIVED_MIXES, {
    diffAddAlpha: 0.16, diffRemoveAlpha: 0.16, accentBadgeAlpha: 0.15, statusBadgeAlpha: 0.09,
    termSelectionAlpha: 0.28, scrimLightAlpha: 0.25, scrimDarkAlpha: 0.5, scrimStrongLightAlpha: 0.5, scrimStrongDarkAlpha: 0.72,
  });
  const expectedVars: Record<string, string> = {
    bg: "--color-bg", bgSunk: "--color-bg-sunk", surface: "--color-surface", surfaceRaised: "--color-surface-raised",
    border: "--color-border", borderStrong: "--color-border-strong", inputBorder: "--color-input-border",
    ink: "--color-ink", ink2: "--color-ink-2", ink3: "--color-ink-3",
    accent: "--color-accent", accentFg: "--color-accent-fg", needsHuman: "--color-needs-human", needsHumanFg: "--color-needs-human-fg",
    caution: "--color-caution", cautionFg: "--color-caution-fg", ok: "--color-ok", okFg: "--color-ok-fg",
    diagramCritical: "--diagram-critical", codeBg: "--code-bg", codeFg: "--code-fg", codeBorder: "--code-border",
    diffAddBg: "--diff-add-bg", diffAddFg: "--diff-add-fg", diffRemoveBg: "--diff-remove-bg", diffRemoveFg: "--diff-remove-fg",
    scrim: "--color-scrim", scrimStrong: "--color-scrim-strong",
    termBg: "--color-term-bg", termFg: "--color-term-fg", termCursor: "--color-term-cursor", termSelectionBg: "--color-term-selection-bg",
  };
  assert.deepEqual(Object.fromEntries(Object.entries(THEME_TOKEN_CONSUMERS).map(([k, v]) => [k, v.cssVar])), expectedVars);
});
