import { clampChroma, converter, parse, wcagContrast, wcagLuminance, type Color } from "culori";
import { z } from "zod";

export const THEME_FORMAT_VERSION = 1 as const;
export const MAX_THEME_BYTES = 64 * 1024;
export const DEFAULT_THEME_RADIUS = 3;
export const DEFAULT_THEME_SPACING_SCALE = 1;
export const XTERM_MINIMUM_CONTRAST_RATIO = 4.5;

const U = String.raw`(?:\d+(?:\.\d+)?|\.\d+)`;
const HUE = String.raw`[+-]?${U}(?:deg|rad|grad|turn)?`;
const A = String.raw`${U}%?`;
const COLOR_PATTERNS: readonly RegExp[] = [
  /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/u,
  new RegExp(`^rgb\\(\\s*${U}\\s*,\\s*${U}\\s*,\\s*${U}(?:\\s*,\\s*${A})?\\s*\\)$`, "u"),
  new RegExp(`^rgb\\(\\s*${U}%\\s*,\\s*${U}%\\s*,\\s*${U}%(?:\\s*,\\s*${A})?\\s*\\)$`, "u"),
  new RegExp(`^rgb\\(\\s*${U}\\s+${U}\\s+${U}(?:\\s*\\/\\s*${A})?\\s*\\)$`, "u"),
  new RegExp(`^rgb\\(\\s*${U}%\\s+${U}%\\s+${U}%(?:\\s*\\/\\s*${A})?\\s*\\)$`, "u"),
  new RegExp(`^hsl\\(\\s*${HUE}\\s*,\\s*${U}%\\s*,\\s*${U}%(?:\\s*,\\s*${A})?\\s*\\)$`, "u"),
  new RegExp(`^hsl\\(\\s*${HUE}\\s+${U}%\\s+${U}%(?:\\s*\\/\\s*${A})?\\s*\\)$`, "u"),
  new RegExp(`^oklch\\(\\s*${U}%?\\s+${U}%?\\s+${HUE}(?:\\s*\\/\\s*${A})?\\s*\\)$`, "u"),
];
const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/u;
const RESERVED_WIN_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/u;
const FONT_FAMILY_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/u;
const CSS_WIDE_KEYWORDS = new Set(["inherit", "initial", "unset", "revert", "revert-layer", "default"]);
const GENERIC_FONTS = new Set(["sans-serif", "serif", "monospace", "system-ui", "ui-sans-serif", "ui-monospace", "ui-serif", "ui-rounded", "cursive", "fantasy", "emoji", "math", "fangsong"]);
const DEFAULT_SANS_FONTS = ["Inter", "system-ui", "sans-serif"] as const;
const DEFAULT_MONO_FONTS = ["IBM Plex Mono", "ui-monospace", "Menlo", "monospace"] as const;
const SPACING_BASE_PX = [4, 8, 12, 16, 24, 32] as const;

const toRgb = converter("rgb");
const toLrgb = converter("lrgb");
const toOklch = converter("oklch");
const clampUnit = (v: number): number => Math.min(1, Math.max(0, v));

export const isStrictThemeColor = (raw: string): boolean => COLOR_PATTERNS.some((p) => p.test(raw));
export const formatContrastRatio = (ratio: number): number => Math.floor(ratio * 100) / 100;

export const THEME_DERIVED_MIXES = {
  diffAddAlpha: 0.16, diffRemoveAlpha: 0.16, accentBadgeAlpha: 0.15, statusBadgeAlpha: 0.09,
  termSelectionAlpha: 0.28, scrimLightAlpha: 0.25, scrimDarkAlpha: 0.5, scrimStrongLightAlpha: 0.5, scrimStrongDarkAlpha: 0.72,
} as const;

export const THEME_TOKEN_CONSUMERS = {
  bg: { cssVar: "--color-bg", consumers: ["body", "--background", "--diagram-canvas"] },
  bgSunk: { cssVar: "--color-bg-sunk", consumers: ["sunken wells", "--secondary", "--muted"] },
  surface: { cssVar: "--color-surface", consumers: ["panels", "--card", "--popover", "--diagram-card"] },
  surfaceRaised: { cssVar: "--color-surface-raised", consumers: ["elevated overlays", "popovers"] },
  border: { cssVar: "--color-border", consumers: ["dividers", "--border"] },
  borderStrong: { cssVar: "--color-border-strong", consumers: ["decorative edges", "--diagram-dots", "--diagram-card-border"] },
  inputBorder: { cssVar: "--color-input-border", consumers: ["--input", "Settings form controls"] },
  ink: { cssVar: "--color-ink", consumers: ["primary text", "--foreground", "--diagram-ink"] },
  ink2: { cssVar: "--color-ink-2", consumers: ["secondary text", "--muted-foreground", "--diagram-chip-neutral"] },
  ink3: { cssVar: "--color-ink-3", consumers: ["tertiary metadata text", "--diagram-edge"] },
  accent: { cssVar: "--color-accent", consumers: ["links", "primary actions", "--primary", "--accent", "--ring", "--diagram-focus"] },
  accentFg: { cssVar: "--color-accent-fg", consumers: ["text on accent", "--primary-foreground", "--accent-foreground"] },
  needsHuman: { cssVar: "--color-needs-human", consumers: ["critical status", "--destructive", "--diagram-chip-critical"] },
  needsHumanFg: { cssVar: "--color-needs-human-fg", consumers: ["text on needsHuman controls"] },
  caution: { cssVar: "--color-caution", consumers: ["warning status", "--diagram-chip-warning"] },
  cautionFg: { cssVar: "--color-caution-fg", consumers: ["text on caution controls"] },
  ok: { cssVar: "--color-ok", consumers: ["success status", "--diagram-chip-success"] },
  okFg: { cssVar: "--color-ok-fg", consumers: ["text on ok controls"] },
  diagramCritical: { cssVar: "--diagram-critical", consumers: ["critical-path diagram edges"] },
  codeBg: { cssVar: "--code-bg", consumers: ["code block background (CAI-8378)"] },
  codeFg: { cssVar: "--code-fg", consumers: ["code block text (CAI-8378)"] },
  codeBorder: { cssVar: "--code-border", consumers: ["code block border (CAI-8378)"] },
  diffAddBg: { cssVar: "--diff-add-bg", consumers: ["added diff fill"] },
  diffAddFg: { cssVar: "--diff-add-fg", consumers: ["added diff text"] },
  diffRemoveBg: { cssVar: "--diff-remove-bg", consumers: ["removed diff fill"] },
  diffRemoveFg: { cssVar: "--diff-remove-fg", consumers: ["removed diff text"] },
  scrim: { cssVar: "--color-scrim", consumers: ["overlay backdrop scrim (CAI-8377)"] },
  scrimStrong: { cssVar: "--color-scrim-strong", consumers: ["modal backdrop scrim (CAI-8377)"] },
  termBg: { cssVar: "--color-term-bg", consumers: ["xterm background", "terminal container"] },
  termFg: { cssVar: "--color-term-fg", consumers: ["xterm foreground"] },
  termCursor: { cssVar: "--color-term-cursor", consumers: ["xterm cursor"] },
  termSelectionBg: { cssVar: "--color-term-selection-bg", consumers: ["xterm selectionBackground"] },
} as const;

export type ThemeTokenSlot = keyof typeof THEME_TOKEN_CONSUMERS;
export type ThemeModeName = "light" | "dark";
export type ThemeContrastHint = Readonly<{ suggestedHex: string | null; suggestedOklch: string | null; guidance: string | null }>;
export type ThemeFailureCode = "oversized" | "invalid-json" | "schema" | "color" | "polarity" | "contrast";
export type ThemeFailure = Readonly<{ code: ThemeFailureCode; path: string; message: string; mode?: ThemeModeName; pair?: string; actualRatio?: number; requiredRatio?: number; hint?: ThemeContrastHint }>;

const CHROMATIC_ANSI_KEYS = ["red", "green", "yellow", "blue", "magenta", "cyan", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan"] as const;
const ANSI_KEYS = ["black", ...CHROMATIC_ANSI_KEYS.slice(0, 6), "white", "brightBlack", ...CHROMATIC_ANSI_KEYS.slice(6), "brightWhite"] as const;
export type AnsiColorKey = (typeof ANSI_KEYS)[number];
const DARK_TERM_ANSI: Readonly<Record<AnsiColorKey, string>> = {
  black: "#16161a", red: "#f07178", green: "#6cc78f", yellow: "#e0b354", blue: "#7da2ff", magenta: "#cf8ef4", cyan: "#5cc6d0", white: "#d8d8d2",
  brightBlack: "#7a7a85", brightRed: "#ff8c92", brightGreen: "#8ae0ab", brightYellow: "#f2ca70", brightBlue: "#a0bcff", brightMagenta: "#e0affc", brightCyan: "#7ee0e8", brightWhite: "#f4f4f0",
};
const LIGHT_TERM_ANSI: Readonly<Record<AnsiColorKey, string>> = {
  black: "#1a1a18", red: "#b82828", green: "#1f6f43", yellow: "#855b00", blue: "#2549c7", magenta: "#8a2ea8", cyan: "#0e6b78", white: "#e6e6e2",
  brightBlack: "#55554f", brightRed: "#cc3333", brightGreen: "#27804f", brightYellow: "#996a00", brightBlue: "#3459db", brightMagenta: "#9c3bbd", brightCyan: "#147d8c", brightWhite: "#ffffff",
};
const OPAQUE_REQUIRED_SLOTS = [
  "bg", "bgSunk", "surface", "surfaceRaised", "border", "borderStrong", "inputBorder",
  "ink", "ink2", "ink3", "accent", "accentFg", "needsHuman", "needsHumanFg",
  "caution", "cautionFg", "ok", "okFg", "diagramCritical", "termBg", "termFg", "termCursor",
] as const;

function hasUnsafeTextChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f || c === 0x200e || c === 0x200f || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return true;
  }
  return false;
}

const safeText = (max: number) => z.string().min(1).max(max).refine((v) => v.trim().length > 0, "Must not be blank.").refine((v) => !hasUnsafeTextChar(v), "Control and bidirectional characters are not allowed.");
const fontListSchema = z.array(z.string().regex(FONT_FAMILY_RE, "Invalid font family name.").refine((v) => !CSS_WIDE_KEYWORDS.has(v.toLowerCase()), "CSS-wide keywords are not valid font names.")).min(1).max(8);
const colorStr = z.string().min(4).max(80);
const ansiSchema = z.object(Object.fromEntries(ANSI_KEYS.map((k) => [k, colorStr.optional()])) as Record<AnsiColorKey, z.ZodOptional<typeof colorStr>>).strict();
const themeModeSchema = z.object({
  bg: colorStr, bgSunk: colorStr, surface: colorStr, surfaceRaised: colorStr, border: colorStr, borderStrong: colorStr, inputBorder: colorStr,
  ink: colorStr, ink2: colorStr, ink3: colorStr, accent: colorStr, accentFg: colorStr, needsHuman: colorStr, needsHumanFg: colorStr,
  caution: colorStr, cautionFg: colorStr, ok: colorStr, okFg: colorStr, diagramCritical: colorStr, termBg: colorStr, termFg: colorStr, termCursor: colorStr,
  codeBg: colorStr.optional(), codeFg: colorStr.optional(), codeBorder: colorStr.optional(), diffAddBg: colorStr.optional(), diffAddFg: colorStr.optional(),
  diffRemoveBg: colorStr.optional(), diffRemoveFg: colorStr.optional(), scrim: colorStr.optional(), scrimStrong: colorStr.optional(), termSelectionBg: colorStr.optional(), ansi: ansiSchema.optional(),
}).strict();

export const themeSchema = z.object({
  version: z.literal(THEME_FORMAT_VERSION),
  id: z.string().regex(THEME_ID_RE, "Use 2-48 lowercase letters, digits, or hyphens.").refine((v) => !RESERVED_WIN_RE.test(v), "Windows reserved device names are not allowed."),
  name: safeText(64), author: safeText(64), description: safeText(240),
  modes: z.object({ light: themeModeSchema, dark: themeModeSchema }).strict(),
  fonts: z.object({ sans: fontListSchema.optional(), mono: fontListSchema.optional() }).strict().optional(),
  radius: z.number().finite().min(0).max(16).optional(),
  spacingScale: z.number().finite().min(0.85).max(1.15).optional(),
}).strict();

export type ThemeDocument = z.infer<typeof themeSchema>;
export type ThemeModeInput = z.infer<typeof themeModeSchema>;
export const themeJsonSchemaV1: Readonly<Record<string, unknown>> = z.toJSONSchema(themeSchema, { unrepresentable: "any" });
export type CompiledXtermTheme = Readonly<Record<AnsiColorKey, string> & { background: string; foreground: string; cursor: string; selectionBackground: string; minimumContrastRatio: number }>;
export type CompiledDiagramTheme = Readonly<{ canvas: string; dots: string; card: string; cardBorder: string; ink: string; edge: string; focus: string; critical: string; chipNeutral: string; chipInfo: string; chipSuccess: string; chipWarning: string; chipCritical: string; darkMode: boolean }>;
export type CompiledThemeMode = Readonly<{ cssVars: Readonly<Record<string, string>>; xterm: CompiledXtermTheme; diagram: CompiledDiagramTheme; themeColor: string }>;
export type CompiledTheme = Readonly<{ version: typeof THEME_FORMAT_VERSION; id: string; name: string; author: string; description: string; fonts: Readonly<{ sans: string; mono: string }>; radiusPx: number; spacingScale: number; modes: Readonly<{ light: CompiledThemeMode; dark: CompiledThemeMode }> }>;
export type ThemeValidationResult = Readonly<{ ok: true; theme: ThemeDocument; compiled: CompiledTheme }> | Readonly<{ ok: false; failures: readonly ThemeFailure[] }>;

type CompiledColor = Readonly<{ hex: string; alpha: number; css: string }>;
type ModeTokens = Record<ThemeTokenSlot, CompiledColor>;
type PairSpec = Readonly<{ fgKey: string; fgHex: string; bgKey: string; bgHex: string; required: number; pair: string; selfAlpha?: number | undefined }>;
type HintConstraint = Readonly<{ bgHex: string; required: number; label: string; selfAlpha?: number | undefined }>;

export function validateThemeFilename(filename: string, id: string): Readonly<{ ok: true }> | Readonly<{ ok: false; message: string }> {
  if (!THEME_ID_RE.test(id) || RESERVED_WIN_RE.test(id)) return { ok: false, message: "Theme id is not a valid safe slug." };
  const expected = `${id}.theme.json`;
  return filename === expected ? { ok: true } : { ok: false, message: `Filename must match "${expected}".` };
}

function formatCompiledRgb(r: number, g: number, b: number, alpha: number): CompiledColor {
  const [r8, g8, b8] = [r, g, b].map((v) => Math.round(clampUnit(v) * 255)) as [number, number, number];
  const hex = `#${[r8, g8, b8].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
  const cleanAlpha = Math.round(alpha * 10_000) / 10_000;
  return { hex, alpha: cleanAlpha, css: cleanAlpha >= 1 ? hex : `rgb(${r8} ${g8} ${b8} / ${cleanAlpha})` };
}

function hasValidChannels(c: Color): boolean {
  if (c.alpha !== undefined && (!Number.isFinite(c.alpha) || c.alpha < 0 || c.alpha > 1)) return false;
  if (c.mode === "rgb") return [c.r, c.g, c.b].every((v) => Number.isFinite(v) && v >= 0 && v <= 1);
  if (c.mode === "hsl") return Number.isFinite(c.s) && c.s >= 0 && c.s <= 1 && Number.isFinite(c.l) && c.l >= 0 && c.l <= 1 && (c.h === undefined || Number.isFinite(c.h));
  if (c.mode === "oklch") return Number.isFinite(c.l) && c.l >= 0 && c.l <= 1 && Number.isFinite(c.c) && c.c >= 0 && (c.h === undefined || Number.isFinite(c.h));
  return false;
}

function compileColor(raw: string, allowAlpha: boolean): Readonly<{ ok: true; color: CompiledColor }> | Readonly<{ ok: false; reason: string }> {
  if (!isStrictThemeColor(raw)) return { ok: false, reason: "Use #rgb, #rrggbb, #rrggbbaa, rgb(), hsl(), or oklch()." };
  const parsed = parse(raw);
  if (parsed === undefined || !hasValidChannels(parsed)) return { ok: false, reason: "Color channels must be finite and in range." };
  const alpha = parsed.alpha ?? 1;
  if (!allowAlpha && alpha < 1) return { ok: false, reason: "Opaque color slot does not allow alpha < 1." };
  const direct = toRgb(parsed);
  const inSrgb = direct.r >= 0 && direct.r <= 1 && direct.g >= 0 && direct.g <= 1 && direct.b >= 0 && direct.b <= 1;
  const rgb = inSrgb ? direct : toRgb(clampChroma(parsed, "oklch"));
  return { ok: true, color: formatCompiledRgb(rgb.r, rgb.g, rgb.b, alpha) };
}

function withAlpha(hex: string, alpha: number): CompiledColor {
  const rgb = toRgb(hex);
  if (rgb === undefined) throw new Error(`Invalid compiled hex: ${hex}`);
  return formatCompiledRgb(rgb.r, rgb.g, rgb.b, clampUnit(alpha));
}

function compositeOver(fg: CompiledColor, bgHex: string): string {
  if (fg.alpha >= 1) return fg.hex;
  const fgLin = toLrgb(fg.hex);
  const bgLin = toLrgb(bgHex);
  if (fgLin === undefined || bgLin === undefined) throw new Error(`Cannot composite ${fg.hex} over ${bgHex}`);
  const a = fg.alpha;
  const mixed = toRgb({ mode: "lrgb", r: fgLin.r * a + bgLin.r * (1 - a), g: fgLin.g * a + bgLin.g * (1 - a), b: fgLin.b * a + bgLin.b * (1 - a) });
  return formatCompiledRgb(mixed.r, mixed.g, mixed.b, 1).hex;
}

const satisfiesConstraints = (candHex: string, constraints: readonly HintConstraint[], margin: number): boolean =>
  constraints.every((c) => wcagContrast(candHex, c.selfAlpha === undefined ? c.bgHex : compositeOver(withAlpha(candHex, c.selfAlpha), c.bgHex)) >= c.required + margin);

function searchLightness(baseL: number, baseC: number, baseH: number | undefined, constraints: readonly HintConstraint[], margin: number): string | null {
  for (let step = 1; step <= 500; step += 1) {
    const delta = step * 0.002;
    for (const l of [baseL + delta, baseL - delta]) {
      if (l < 0 || l > 1) continue;
      const input: Color = baseH === undefined ? { mode: "oklch", l: clampUnit(l), c: baseC } : { mode: "oklch", l: clampUnit(l), c: baseC, h: baseH };
      const rgb = toRgb(clampChroma(input, "oklch"));
      const hex = formatCompiledRgb(rgb.r, rgb.g, rgb.b, 1).hex;
      if (satisfiesConstraints(hex, constraints, margin)) return hex;
    }
  }
  for (const extreme of ["#ffffff", "#000000"]) if (satisfiesConstraints(extreme, constraints, margin)) return extreme;
  return null;
}

export function findContrastHint(fgHex: string, constraints: readonly HintConstraint[]): ThemeContrastHint {
  const base = toOklch(fgHex);
  if (base === undefined) return { suggestedHex: null, suggestedOklch: null, guidance: "Adjust the paired background token." };
  const found = searchLightness(base.l, base.c, base.h, constraints, 0.1) ?? searchLightness(base.l, base.c, base.h, constraints, 0);
  if (found !== null) {
    const o = toOklch(found);
    const h = o === undefined || o.c < 0.0005 || o.h === undefined ? "0" : String(Math.round(o.h * 10) / 10);
    return { suggestedHex: found, suggestedOklch: o === undefined ? found : `oklch(${(Math.round(o.l * 1000) / 1000).toFixed(3)} ${(Math.round(o.c * 1000) / 1000).toFixed(3)} ${h})`, guidance: null };
  }
  return { suggestedHex: null, suggestedOklch: null, guidance: `No single lightness satisfies all paired surfaces (${[...new Set(constraints.map((c) => c.label))].join(", ")}); adjust a background token.` };
}

function serializeFontStack(families: readonly string[], fallback: "sans-serif" | "monospace"): string {
  const parts = families.map((f) => (GENERIC_FONTS.has(f.toLowerCase()) ? f.toLowerCase() : JSON.stringify(f)));
  if (parts[parts.length - 1] !== fallback) parts.push(fallback);
  return parts.join(", ");
}

function compileOptionalSlots(mode: ThemeModeName, input: ThemeModeInput, t: ModeTokens, read: (slot: string, raw: string, allowAlpha: boolean) => CompiledColor | null): void {
  const opt = (key: ThemeTokenSlot, raw: string | undefined, allowAlpha: boolean, fb: () => CompiledColor): void => { const c = raw === undefined ? fb() : read(key, raw, allowAlpha); if (c !== null) t[key] = c; };
  opt("codeBg", input.codeBg, false, () => t.bgSunk);
  opt("codeFg", input.codeFg, false, () => t.ink);
  opt("codeBorder", input.codeBorder, false, () => t.border);
  opt("diffAddFg", input.diffAddFg, false, () => t.ok);
  opt("diffRemoveFg", input.diffRemoveFg, false, () => t.needsHuman);
  opt("diffAddBg", input.diffAddBg, true, () => withAlpha(t.ok.hex, THEME_DERIVED_MIXES.diffAddAlpha));
  opt("diffRemoveBg", input.diffRemoveBg, true, () => withAlpha(t.needsHuman.hex, THEME_DERIVED_MIXES.diffRemoveAlpha));
  opt("scrim", input.scrim, true, () => withAlpha("#000000", mode === "light" ? THEME_DERIVED_MIXES.scrimLightAlpha : THEME_DERIVED_MIXES.scrimDarkAlpha));
  opt("scrimStrong", input.scrimStrong, true, () => withAlpha("#000000", mode === "light" ? THEME_DERIVED_MIXES.scrimStrongLightAlpha : THEME_DERIVED_MIXES.scrimStrongDarkAlpha));
  opt("termSelectionBg", input.termSelectionBg, true, () => withAlpha(t.accent.hex, THEME_DERIVED_MIXES.termSelectionAlpha));
}

function compileModeColors(mode: ThemeModeName, input: ThemeModeInput, failures: ThemeFailure[]): { tokens: ModeTokens; ansi: Record<AnsiColorKey, string> } | null {
  const start = failures.length;
  const tokens = {} as ModeTokens;
  const read = (slot: string, raw: string, allowAlpha: boolean): CompiledColor | null => {
    const res = compileColor(raw, allowAlpha);
    if (!res.ok) { failures.push({ code: "color", mode, path: `modes.${mode}.${slot}`, message: res.reason }); return null; }
    return res.color;
  };
  for (const key of OPAQUE_REQUIRED_SLOTS) { const c = read(key, input[key], false); if (c !== null) tokens[key] = c; }
  const hasCore = OPAQUE_REQUIRED_SLOTS.every((k) => tokens[k] !== undefined);
  if (hasCore) compileOptionalSlots(mode, input, tokens, read);
  const ansiDefaults = tokens.termBg && wcagLuminance(tokens.termBg.hex) >= 0.2 ? LIGHT_TERM_ANSI : DARK_TERM_ANSI;
  const ansi = {} as Record<AnsiColorKey, string>;
  for (const key of ANSI_KEYS) { const c = read(`ansi.${key}`, input.ansi?.[key] ?? ansiDefaults[key], false); if (c !== null) ansi[key] = c.hex; }
  return failures.length === start && hasCore ? { tokens, ansi } : null;
}

function buildContrastPairs(t: ModeTokens, ansi: Record<AnsiColorKey, string>, input: ThemeModeInput): PairSpec[] {
  const pairs: PairSpec[] = [];
  const add = (fgKey: string, fgHex: string, bgKey: string, bgHex: string, required: number, selfAlpha?: number) => pairs.push({ fgKey, fgHex, bgKey, bgHex, required, pair: `${fgKey} on ${bgKey}`, selfAlpha });
  for (const bgKey of ["bg", "bgSunk", "surface", "surfaceRaised"] as const) for (const fgKey of ["ink", "ink2", "ink3", "accent", "needsHuman", "caution", "ok"] as const) add(fgKey, t[fgKey].hex, bgKey, t[bgKey].hex, 4.5);
  add("accentFg", t.accentFg.hex, "accent", t.accent.hex, 4.5);
  add("needsHumanFg", t.needsHumanFg.hex, "needsHuman", t.needsHuman.hex, 4.5);
  add("cautionFg", t.cautionFg.hex, "caution", t.caution.hex, 4.5);
  add("okFg", t.okFg.hex, "ok", t.ok.hex, 4.5);
  add("accent", t.accent.hex, "accentBadge", compositeOver(withAlpha(t.accent.hex, THEME_DERIVED_MIXES.accentBadgeAlpha), t.surface.hex), 4.5, THEME_DERIVED_MIXES.accentBadgeAlpha);
  for (const s of ["needsHuman", "caution", "ok"] as const) {
    const tintBg = compositeOver(withAlpha(t[s].hex, THEME_DERIVED_MIXES.statusBadgeAlpha), t.surface.hex);
    add(s, t[s].hex, `${s}Badge`, tintBg, 4.5, THEME_DERIVED_MIXES.statusBadgeAlpha);
    add("ink", t.ink.hex, `${s}Badge`, tintBg, 4.5);
  }
  const diffAddComp = compositeOver(t.diffAddBg, t.surface.hex);
  const diffRemComp = compositeOver(t.diffRemoveBg, t.surface.hex);
  add("diffAddFg", t.diffAddFg.hex, "diffAddBg", diffAddComp, 4.5, input.diffAddFg === undefined && input.diffAddBg === undefined ? THEME_DERIVED_MIXES.diffAddAlpha : undefined);
  add("ink", t.ink.hex, "diffAddBg", diffAddComp, 4.5);
  add("diffRemoveFg", t.diffRemoveFg.hex, "diffRemoveBg", diffRemComp, 4.5, input.diffRemoveFg === undefined && input.diffRemoveBg === undefined ? THEME_DERIVED_MIXES.diffRemoveAlpha : undefined);
  add("ink", t.ink.hex, "diffRemoveBg", diffRemComp, 4.5);
  add("codeFg", t.codeFg.hex, "codeBg", t.codeBg.hex, 4.5);
  add("termFg", t.termFg.hex, "termBg", t.termBg.hex, 4.5);
  add("termFg", t.termFg.hex, "termSelectionBg", compositeOver(t.termSelectionBg, t.termBg.hex), 4.5);
  add("termCursor", t.termCursor.hex, "termBg", t.termBg.hex, 3);
  for (const key of CHROMATIC_ANSI_KEYS) add(`ansi.${key}`, ansi[key], "termBg", t.termBg.hex, 3);
  for (const bgKey of ["bg", "surface"] as const) {
    add("inputBorder", t.inputBorder.hex, bgKey, t[bgKey].hex, 3);
    add("diagramCritical", t.diagramCritical.hex, bgKey, t[bgKey].hex, 3);
    add("border", t.border.hex, bgKey, t[bgKey].hex, 1.25);
    add("borderStrong", t.borderStrong.hex, bgKey, t[bgKey].hex, 1.25);
  }
  return pairs;
}

function constraintsForToken(fgKey: string, pairs: readonly PairSpec[], surfaceHex: string): HintConstraint[] {
  const out: HintConstraint[] = [];
  for (const o of pairs) {
    if (o.fgKey === fgKey) out.push({ bgHex: o.selfAlpha === undefined ? o.bgHex : surfaceHex, required: o.required, label: o.pair, selfAlpha: o.selfAlpha });
    else if (o.bgKey === fgKey && o.selfAlpha === undefined) out.push({ bgHex: o.fgHex, required: o.required, label: o.pair });
  }
  return out;
}

function checkModeContrast(mode: ThemeModeName, t: ModeTokens, ansi: Record<AnsiColorKey, string>, input: ThemeModeInput, failures: ThemeFailure[]): void {
  const [bgLum, inkLum] = [wcagLuminance(t.bg.hex), wcagLuminance(t.ink.hex)];
  if (mode === "light" && bgLum <= inkLum) failures.push({ code: "polarity", mode, path: "modes.light.bg", message: "Light mode bg must be lighter than ink." });
  if (mode === "dark" && bgLum >= inkLum) failures.push({ code: "polarity", mode, path: "modes.dark.bg", message: "Dark mode bg must be darker than ink." });
  const pairs = buildContrastPairs(t, ansi, input);
  const hintCache = new Map<string, ThemeContrastHint>();
  for (const p of pairs) {
    const raw = wcagContrast(p.fgHex, p.bgHex);
    if (raw >= p.required) continue;
    let hint = hintCache.get(p.fgKey);
    if (hint === undefined) { hint = findContrastHint(p.fgHex, constraintsForToken(p.fgKey, pairs, t.surface.hex)); hintCache.set(p.fgKey, hint); }
    const shown = formatContrastRatio(raw);
    failures.push({ code: "contrast", mode, path: `modes.${mode}.${p.fgKey}`, pair: p.pair, actualRatio: shown, requiredRatio: p.required, hint, message: `${p.pair} contrast is ${shown.toFixed(2)}:1 (requires >= ${p.required.toFixed(2)}:1).` });
  }
}

function buildCompiledMode(mode: ThemeModeName, t: ModeTokens, ansi: Record<AnsiColorKey, string>, fonts: { sans: string; mono: string }, radiusPx: number, spacingScale: number): CompiledThemeMode {
  const entries: [string, string][] = (Object.entries(THEME_TOKEN_CONSUMERS) as [ThemeTokenSlot, (typeof THEME_TOKEN_CONSUMERS)[ThemeTokenSlot]][]).map(([slot, meta]) => [meta.cssVar, t[slot].css]);
  entries.push(["--font-sans", fonts.sans], ["--font-mono", fonts.mono], ["--radius", `${radiusPx}px`], ["--theme-spacing-scale", String(spacingScale)]);
  SPACING_BASE_PX.forEach((px, i) => entries.push([`--spacing-${i + 1}`, `calc(${px}px * var(--ui-zoom) * var(--theme-spacing-scale))`]));
  return {
    cssVars: Object.fromEntries(entries), themeColor: t.bg.hex,
    xterm: { ...ansi, background: t.termBg.hex, foreground: t.termFg.hex, cursor: t.termCursor.hex, selectionBackground: t.termSelectionBg.css, minimumContrastRatio: XTERM_MINIMUM_CONTRAST_RATIO },
    diagram: { canvas: t.bg.hex, dots: t.borderStrong.hex, card: t.surface.hex, cardBorder: t.borderStrong.hex, ink: t.ink.hex, edge: t.ink3.hex, focus: t.accent.hex, critical: t.diagramCritical.hex, chipNeutral: t.ink2.hex, chipInfo: t.accent.hex, chipSuccess: t.ok.hex, chipWarning: t.caution.hex, chipCritical: t.needsHuman.hex, darkMode: mode === "dark" },
  };
}

export function compileAndValidateTheme(input: unknown): ThemeValidationResult {
  const parsed = themeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, failures: parsed.error.issues.map((i) => ({ code: "schema", path: i.path.join(".") || "$", message: i.message })) };
  const doc = parsed.data;
  const failures: ThemeFailure[] = [];
  const light = compileModeColors("light", doc.modes.light, failures);
  const dark = compileModeColors("dark", doc.modes.dark, failures);
  if (light !== null) checkModeContrast("light", light.tokens, light.ansi, doc.modes.light, failures);
  if (dark !== null) checkModeContrast("dark", dark.tokens, dark.ansi, doc.modes.dark, failures);
  if (failures.length > 0 || light === null || dark === null) return { ok: false, failures };
  const fonts = { sans: serializeFontStack(doc.fonts?.sans ?? DEFAULT_SANS_FONTS, "sans-serif"), mono: serializeFontStack(doc.fonts?.mono ?? DEFAULT_MONO_FONTS, "monospace") };
  const [radiusPx, spacingScale] = [doc.radius ?? DEFAULT_THEME_RADIUS, doc.spacingScale ?? DEFAULT_THEME_SPACING_SCALE];
  return {
    ok: true, theme: doc,
    compiled: {
      version: doc.version, id: doc.id, name: doc.name, author: doc.author, description: doc.description, fonts, radiusPx, spacingScale,
      modes: { light: buildCompiledMode("light", light.tokens, light.ansi, fonts, radiusPx, spacingScale), dark: buildCompiledMode("dark", dark.tokens, dark.ansi, fonts, radiusPx, spacingScale) },
    },
  };
}

export function parseThemeJsonText(text: string): ThemeValidationResult {
  if (new TextEncoder().encode(text).byteLength > MAX_THEME_BYTES) return { ok: false, failures: [{ code: "oversized", path: "$", message: `Theme file exceeds ${MAX_THEME_BYTES} bytes.` }] };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (error) {
    return { ok: false, failures: [{ code: "invalid-json", path: "$", message: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}` }] };
  }
  return compileAndValidateTheme(parsed);
}

export const DEFAULT_THEME: ThemeDocument = {
  version: 1, id: "cairn-default", name: "Cairn Default", author: "Cairn",
  description: "Checked neutral baseline theme with WCAG AA light and dark palettes.",
  fonts: { sans: ["Inter", "system-ui", "sans-serif"], mono: ["IBM Plex Mono", "ui-monospace", "Menlo", "monospace"] },
  radius: 3, spacingScale: 1,
  modes: {
    light: {
      bg: "#f7f7f6", bgSunk: "#eeeeec", surface: "#ffffff", surfaceRaised: "#fcfcfb", border: "#d0d0ca", borderStrong: "#b4b4ae", inputBorder: "#7a7a74",
      ink: "#1a1a18", ink2: "#55554f", ink3: "#64645d", accent: "#2845bd", accentFg: "#ffffff", needsHuman: "#a32e1b", needsHumanFg: "#ffffff",
      caution: "#7a5b08", cautionFg: "#ffffff", ok: "#235f3b", okFg: "#ffffff", diagramCritical: "#b84e08", termBg: "#16161a", termFg: "#d8d8d2", termCursor: "#d8d8d2",
    },
    dark: {
      bg: "#131315", bgSunk: "#0d0d0f", surface: "#1b1b1e", surfaceRaised: "#232327", border: "#38383f", borderStrong: "#4b4b54", inputBorder: "#7b7b86",
      ink: "#e6e6e2", ink2: "#a8a8a1", ink3: "#8f8f88", accent: "#cddbff", accentFg: "#111626", needsHuman: "#f88874", needsHumanFg: "#240c08",
      caution: "#e0b34c", cautionFg: "#211805", ok: "#69c792", okFg: "#092114", diffAddFg: "#9bf2be", diffRemoveFg: "#ffc2b8",
      diagramCritical: "#f0904c", termBg: "#16161a", termFg: "#e6e6e0", termCursor: "#e6e6e0", termSelectionBg: "rgb(138 165 255 / 0.24)",
    },
  },
};

export const BUILT_IN_THEMES: readonly ThemeDocument[] = [DEFAULT_THEME];
