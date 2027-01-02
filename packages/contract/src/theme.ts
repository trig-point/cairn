import "./browser-validation.ts";
import { clampChroma, converter, parse, wcagLuminance, type Color } from "culori";
import { z as zod } from "zod";

export const THEME_FORMAT_VERSION = 1 as const;
export const MAX_THEME_BYTES = 64 * 1024;
export const DEFAULT_THEME_RADIUS = 3;
export const DEFAULT_THEME_SPACING_SCALE = 1;
export const XTERM_MINIMUM_CONTRAST_RATIO = 4.5;

const numPattern = String.raw`(?:\d+(?:\.\d+)?|\.\d+)`;
const huePattern = String.raw`[+-]?${numPattern}(?:deg|rad|grad|turn)?`;
const alphaPattern = String.raw`${numPattern}%?`;
const COLOR_PATTERNS: readonly RegExp[] = [
  /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/u,
  new RegExp(`^rgb\\(\\s*${numPattern}\\s*,\\s*${numPattern}\\s*,\\s*${numPattern}(?:\\s*,\\s*${alphaPattern})?\\s*\\)$`, "u"),
  new RegExp(`^rgb\\(\\s*${numPattern}%\\s*,\\s*${numPattern}%\\s*,\\s*${numPattern}%(?:\\s*,\\s*${alphaPattern})?\\s*\\)$`, "u"),
  new RegExp(`^rgb\\(\\s*${numPattern}\\s+${numPattern}\\s+${numPattern}(?:\\s*\\/\\s*${alphaPattern})?\\s*\\)$`, "u"),
  new RegExp(`^rgb\\(\\s*${numPattern}%\\s+${numPattern}%\\s+${numPattern}%(?:\\s*\\/\\s*${alphaPattern})?\\s*\\)$`, "u"),
  new RegExp(`^hsl\\(\\s*${huePattern}\\s*,\\s*${numPattern}%\\s*,\\s*${numPattern}%(?:\\s*,\\s*${alphaPattern})?\\s*\\)$`, "u"),
  new RegExp(`^hsl\\(\\s*${huePattern}\\s+${numPattern}%\\s+${numPattern}%(?:\\s*\\/\\s*${alphaPattern})?\\s*\\)$`, "u"),
  new RegExp(`^oklch\\(\\s*${numPattern}%?\\s+${numPattern}%?\\s+${huePattern}(?:\\s*\\/\\s*${alphaPattern})?\\s*\\)$`, "u"),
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
const clampUnit = (value: number): number => Math.min(1, Math.max(0, value));
export const isStrictThemeColor = (raw: string): boolean => COLOR_PATTERNS.some((pattern) => pattern.test(raw));

export const THEME_DERIVED_MIXES = {
  diffAddAlpha: 0.16, diffRemoveAlpha: 0.16, accentBadgeAlpha: 0.15, statusBadgeAlpha: 0.09,
  termSelectionAlpha: 0.28, backdropLightAlpha: 0.25, backdropDarkAlpha: 0.5, backdropStrongLightAlpha: 0.5, backdropStrongDarkAlpha: 0.72,
} as const;

export const THEME_TOKEN_CONSUMERS = {
  bg: { cssVar: "--color-bg", consumers: ["body", "--background", "--diagram-canvas"] },
  bgSunk: { cssVar: "--color-bg-sunk", consumers: ["sunken wells", "--secondary", "--muted"] },
  surface: { cssVar: "--color-surface", consumers: ["panels", "--card", "--popover", "--diagram-card"] },
  surfaceRaised: { cssVar: "--color-surface-raised", consumers: ["elevated overlays (CAI-8377 / CAI-8385)"] },
  border: { cssVar: "--color-border", consumers: ["dividers", "--border"] },
  borderStrong: { cssVar: "--color-border-strong", consumers: ["decorative edges", "--diagram-dots", "--diagram-card-border"] },
  inputBorder: { cssVar: "--color-input-border", consumers: ["--input and Settings form controls (CAI-8377 / CAI-8385)"] },
  ink: { cssVar: "--color-ink", consumers: ["primary text", "--foreground", "--diagram-ink"] },
  ink2: { cssVar: "--color-ink-2", consumers: ["secondary text", "--muted-foreground", "--diagram-chip-neutral"] },
  ink3: { cssVar: "--color-ink-3", consumers: ["tertiary metadata text", "--diagram-edge"] },
  accent: { cssVar: "--color-accent", consumers: ["links", "primary actions", "--primary", "--accent", "--ring", "--diagram-focus"] },
  accentFg: { cssVar: "--color-accent-fg", consumers: ["text on accent, --primary-foreground, --accent-foreground, BuildRevisionNotice.tsx (CAI-8377 / CAI-8392)"] },
  needsHuman: { cssVar: "--color-needs-human", consumers: ["critical status", "--destructive", "--diagram-chip-critical"] },
  needsHumanFg: { cssVar: "--color-needs-human-fg", consumers: ["text on needsHuman controls (CAI-8377 / CAI-8392)"] },
  caution: { cssVar: "--color-caution", consumers: ["warning status", "--diagram-chip-warning"] },
  cautionFg: { cssVar: "--color-caution-fg", consumers: ["text on caution controls (CAI-8377 / CAI-8392)"] },
  ok: { cssVar: "--color-ok", consumers: ["success status", "--diagram-chip-success"] },
  okFg: { cssVar: "--color-ok-fg", consumers: ["text on ok controls (CAI-8377 / CAI-8392)"] },
  diagramCritical: { cssVar: "--diagram-critical", consumers: ["critical-path diagram edges"] },
  codeBg: { cssVar: "--code-bg", consumers: ["code block background (CAI-8378 / CAI-8388)"] },
  codeFg: { cssVar: "--code-fg", consumers: ["code block text (CAI-8378 / CAI-8388)"] },
  codeBorder: { cssVar: "--code-border", consumers: ["code block border (CAI-8378 / CAI-8388)"] },
  diffAddBg: { cssVar: "--diff-add-bg", consumers: ["added diff fill (update-diff.tsx; wired in CAI-8377 / CAI-8385)"] },
  diffAddFg: { cssVar: "--diff-add-fg", consumers: ["added diff text (update-diff.tsx; wired in CAI-8377 / CAI-8385)"] },
  diffRemoveBg: { cssVar: "--diff-remove-bg", consumers: ["removed diff fill (update-diff.tsx; wired in CAI-8377 / CAI-8385)"] },
  diffRemoveFg: { cssVar: "--diff-remove-fg", consumers: ["removed diff text (update-diff.tsx; wired in CAI-8377 / CAI-8385)"] },
  backdrop: { cssVar: "--color-backdrop", consumers: ["overlay backdrop (CAI-8377 / CAI-8385)"] },
  backdropStrong: { cssVar: "--color-backdrop-strong", consumers: ["modal backdrop (CAI-8377 / CAI-8385)"] },
  termBg: { cssVar: "--color-term-bg", consumers: ["terminal container (TerminalPane.tsx; xterm in CAI-8385)"] },
  termFg: { cssVar: "--color-term-fg", consumers: ["terminal foreground (TerminalPane.tsx; xterm in CAI-8385)"] },
  termCursor: { cssVar: "--color-term-cursor", consumers: ["xterm cursor (CAI-8385)"] },
  termSelectionBg: { cssVar: "--color-term-selection-bg", consumers: ["xterm selectionBackground (CAI-8385)"] },
} as const;

export type ThemeTokenSlot = keyof typeof THEME_TOKEN_CONSUMERS;
export type ThemeModeName = "light" | "dark";
export const CHROMATIC_ANSI_KEYS = ["red", "green", "yellow", "blue", "magenta", "cyan", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan"] as const;
export const ANSI_KEYS = ["black", ...CHROMATIC_ANSI_KEYS.slice(0, 6), "white", "brightBlack", ...CHROMATIC_ANSI_KEYS.slice(6), "brightWhite"] as const;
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
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.charCodeAt(index);
    if (codePoint <= 0x1f || codePoint === 0x7f || codePoint === 0x061c || codePoint === 0x200e || codePoint === 0x200f || (codePoint >= 0x202a && codePoint <= 0x202e) || (codePoint >= 0x2066 && codePoint <= 0x2069)) return true;
  }
  return false;
}

const safeText = (maxLength: number) => zod.string().min(1).max(maxLength)
  .refine((value) => value.trim().length > 0, "Must not be blank.")
  .refine((value) => !hasUnsafeTextChar(value), "Control and bidirectional characters are not allowed.");
const fontListSchema = zod.array(zod.string().regex(FONT_FAMILY_RE, "Invalid font family name.")
  .refine((value) => !CSS_WIDE_KEYWORDS.has(value.toLowerCase()), "CSS-wide keywords are not valid font names.")).min(1).max(8);
const colorString = zod.string().min(1).max(80);
const ansiSchema = zod.object(Object.fromEntries(ANSI_KEYS.map((key) => [key, colorString.optional()])) as Record<AnsiColorKey, zod.ZodOptional<typeof colorString>>).strict();

const themeModeSchema = zod.object({
  bg: colorString, bgSunk: colorString, surface: colorString, surfaceRaised: colorString, border: colorString, borderStrong: colorString, inputBorder: colorString,
  ink: colorString, ink2: colorString, ink3: colorString, accent: colorString, accentFg: colorString, needsHuman: colorString, needsHumanFg: colorString,
  caution: colorString, cautionFg: colorString, ok: colorString, okFg: colorString, diagramCritical: colorString, termBg: colorString, termFg: colorString, termCursor: colorString,
  codeBg: colorString.optional(), codeFg: colorString.optional(), codeBorder: colorString.optional(), diffAddBg: colorString.optional(), diffAddFg: colorString.optional(),
  diffRemoveBg: colorString.optional(), diffRemoveFg: colorString.optional(), backdrop: colorString.optional(), backdropStrong: colorString.optional(), termSelectionBg: colorString.optional(), ansi: ansiSchema.optional(),
}).strict();

export const themeSchema = zod.object({
  version: zod.literal(THEME_FORMAT_VERSION),
  id: zod.string().regex(THEME_ID_RE, "Use 2-48 lowercase letters, digits, or hyphens.").refine((value) => !RESERVED_WIN_RE.test(value), "Windows reserved device names are not allowed."),
  name: safeText(64), author: safeText(64), description: safeText(240),
  modes: zod.object({ light: themeModeSchema, dark: themeModeSchema }).strict(),
  fonts: zod.object({ sans: fontListSchema.optional(), mono: fontListSchema.optional() }).strict().optional(),
  radius: zod.number().finite().min(0).max(16).optional(),
  spacingScale: zod.number().finite().min(0.85).max(1.15).optional(),
}).strict();

export type ThemeDocument = zod.infer<typeof themeSchema>;
export type ThemeModeInput = zod.infer<typeof themeModeSchema>;
export const themeJsonSchemaV1: Readonly<Record<string, unknown>> = zod.toJSONSchema(themeSchema, { unrepresentable: "any" });
export type CompiledColor = Readonly<{ hex: string; alpha: number; css: string }>;
export type ColorCompileResult = Readonly<{ ok: true; color: CompiledColor }> | Readonly<{ ok: false; reason: string }>;
export type CompiledModeColors = Readonly<{ tokens: Readonly<Record<ThemeTokenSlot, CompiledColor>>; ansi: Readonly<Record<AnsiColorKey, string>> }>;
export type ThemeFailureCode = "oversized" | "invalid-json" | "schema" | "color";
export type ThemeFailure = Readonly<{ code: ThemeFailureCode; path: string; message: string; mode?: ThemeModeName }>;
export type CompiledXtermTheme = Readonly<Record<AnsiColorKey, string> & { background: string; foreground: string; cursor: string; selectionBackground: string; minimumContrastRatio: number }>;
export type CompiledDiagramTheme = Readonly<{ canvas: string; dots: string; card: string; cardBorder: string; ink: string; edge: string; focus: string; critical: string; chipNeutral: string; chipInfo: string; chipSuccess: string; chipWarning: string; chipCritical: string; darkMode: boolean }>;
export type CompiledThemeMode = Readonly<{ cssVars: Readonly<Record<string, string>>; xterm: CompiledXtermTheme; diagram: CompiledDiagramTheme; themeColor: string }>;
export type CompiledTheme = Readonly<{ version: typeof THEME_FORMAT_VERSION; id: string; name: string; author: string; description: string; fonts: Readonly<{ sans: string; mono: string }>; radiusPx: number; spacingScale: number; modes: Readonly<{ light: CompiledThemeMode; dark: CompiledThemeMode }> }>;
export type ThemeCompileResult = Readonly<{ ok: true; theme: ThemeDocument; compiled: CompiledTheme }> | Readonly<{ ok: false; failures: readonly ThemeFailure[] }>;

export function validateThemeFilename(filename: string, id: string): Readonly<{ ok: true }> | Readonly<{ ok: false; message: string }> {
  if (!THEME_ID_RE.test(id) || RESERVED_WIN_RE.test(id)) return { ok: false, message: "Theme id is not a valid safe slug." };
  const expected = `${id}.theme.json`;
  return filename === expected ? { ok: true } : { ok: false, message: `Filename must match "${expected}".` };
}

function formatCompiledRgb(red: number, green: number, blue: number, alpha: number): CompiledColor {
  const [red8, green8, blue8] = [red, green, blue].map((channel) => Math.round(clampUnit(channel) * 255)) as [number, number, number];
  const hex = `#${[red8, green8, blue8].map((byteVal) => byteVal.toString(16).padStart(2, "0")).join("")}`;
  const cleanAlpha = Math.round(alpha * 10_000) / 10_000;
  return { hex, alpha: cleanAlpha, css: cleanAlpha >= 1 ? hex : `rgb(${red8} ${green8} ${blue8} / ${cleanAlpha})` };
}

function hasValidChannels(color: Color): boolean {
  if (color.alpha !== undefined && (!Number.isFinite(color.alpha) || color.alpha < 0 || color.alpha > 1)) return false;
  if (color.mode === "rgb") return [color.r, color.g, color.b].every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 1);
  if (color.mode === "hsl") return Number.isFinite(color.s) && color.s >= 0 && color.s <= 1 && Number.isFinite(color.l) && color.l >= 0 && color.l <= 1 && (color.h === undefined || Number.isFinite(color.h));
  if (color.mode === "oklch") return Number.isFinite(color.l) && color.l >= 0 && color.l <= 1 && Number.isFinite(color.c) && color.c >= 0 && (color.h === undefined || Number.isFinite(color.h));
  return false;
}

export function compileThemeColor(raw: string, allowAlpha: boolean): ColorCompileResult {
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

function serializeFontStack(families: readonly string[], fallback: "sans-serif" | "monospace"): string {
  const parts = families.map((family) => (GENERIC_FONTS.has(family.toLowerCase()) ? family.toLowerCase() : JSON.stringify(family)));
  if (parts[parts.length - 1] !== fallback) parts.push(fallback);
  return parts.join(", ");
}

function compileOptionalSlots(mode: ThemeModeName, input: ThemeModeInput, tokens: Partial<Record<ThemeTokenSlot, CompiledColor>>, readSlot: (slot: string, raw: string, allowAlpha: boolean) => CompiledColor | null): void {
  const resolveOpt = (slot: ThemeTokenSlot, raw: string | undefined, allowAlpha: boolean, fallback: () => CompiledColor | undefined): void => {
    const compiled = raw === undefined ? fallback() : (readSlot(slot, raw, allowAlpha) ?? undefined);
    if (compiled !== undefined) tokens[slot] = compiled;
  };
  resolveOpt("codeBg", input.codeBg, false, () => tokens.bgSunk);
  resolveOpt("codeFg", input.codeFg, false, () => tokens.ink);
  resolveOpt("codeBorder", input.codeBorder, false, () => tokens.border);
  resolveOpt("diffAddFg", input.diffAddFg, false, () => tokens.ok);
  resolveOpt("diffRemoveFg", input.diffRemoveFg, false, () => tokens.needsHuman);
  resolveOpt("diffAddBg", input.diffAddBg, true, () => (tokens.ok ? withAlpha(tokens.ok.hex, THEME_DERIVED_MIXES.diffAddAlpha) : undefined));
  resolveOpt("diffRemoveBg", input.diffRemoveBg, true, () => (tokens.needsHuman ? withAlpha(tokens.needsHuman.hex, THEME_DERIVED_MIXES.diffRemoveAlpha) : undefined));
  resolveOpt("backdrop", input.backdrop, true, () => withAlpha("#000000", mode === "light" ? THEME_DERIVED_MIXES.backdropLightAlpha : THEME_DERIVED_MIXES.backdropDarkAlpha));
  resolveOpt("backdropStrong", input.backdropStrong, true, () => withAlpha("#000000", mode === "light" ? THEME_DERIVED_MIXES.backdropStrongLightAlpha : THEME_DERIVED_MIXES.backdropStrongDarkAlpha));
  resolveOpt("termSelectionBg", input.termSelectionBg, true, () => (tokens.accent ? withAlpha(tokens.accent.hex, THEME_DERIVED_MIXES.termSelectionAlpha) : undefined));
}

export function compileThemeModeColors(mode: ThemeModeName, input: ThemeModeInput, failures: ThemeFailure[]): CompiledModeColors | null {
  const startCount = failures.length;
  const tokens: Partial<Record<ThemeTokenSlot, CompiledColor>> = {};
  const readSlot = (slot: string, raw: string, allowAlpha: boolean): CompiledColor | null => {
    const result = compileThemeColor(raw, allowAlpha);
    if (!result.ok) { failures.push({ code: "color", mode, path: `modes.${mode}.${slot}`, message: result.reason }); return null; }
    return result.color;
  };
  for (const key of OPAQUE_REQUIRED_SLOTS) { const compiled = readSlot(key, input[key], false); if (compiled !== null) tokens[key] = compiled; }
  compileOptionalSlots(mode, input, tokens, readSlot);
  const ansiDefaults = tokens.termBg && wcagLuminance(tokens.termBg.hex) >= 0.2 ? LIGHT_TERM_ANSI : DARK_TERM_ANSI;
  const ansi: Partial<Record<AnsiColorKey, string>> = {};
  for (const key of ANSI_KEYS) {
    const compiled = readSlot(`ansi.${key}`, input.ansi?.[key] ?? ansiDefaults[key], false);
    if (compiled !== null) ansi[key] = compiled.hex;
  }
  const allSlotsReady = (Object.keys(THEME_TOKEN_CONSUMERS) as ThemeTokenSlot[]).every((slot) => tokens[slot] !== undefined);
  const allAnsiReady = ANSI_KEYS.every((key) => ansi[key] !== undefined);
  return failures.length === startCount && allSlotsReady && allAnsiReady
    ? { tokens: tokens as Record<ThemeTokenSlot, CompiledColor>, ansi: ansi as Record<AnsiColorKey, string> }
    : null;
}

function buildCompiledMode(mode: ThemeModeName, compiled: CompiledModeColors, fonts: { sans: string; mono: string }, radiusPx: number, spacingScale: number): CompiledThemeMode {
  const { tokens, ansi } = compiled;
  const entries: [string, string][] = (Object.entries(THEME_TOKEN_CONSUMERS) as [ThemeTokenSlot, (typeof THEME_TOKEN_CONSUMERS)[ThemeTokenSlot]][]).map(([slot, meta]) => [meta.cssVar, tokens[slot].css]);
  entries.push(["--font-sans", fonts.sans], ["--font-mono", fonts.mono], ["--radius", `${radiusPx}px`], ["--theme-spacing-scale", String(spacingScale)]);
  SPACING_BASE_PX.forEach((basePx, index) => entries.push([`--spacing-${index + 1}`, `calc(${basePx}px * var(--ui-zoom) * var(--theme-spacing-scale))`]));
  return {
    cssVars: Object.fromEntries(entries), themeColor: tokens.bg.hex,
    xterm: { ...ansi, background: tokens.termBg.hex, foreground: tokens.termFg.hex, cursor: tokens.termCursor.hex, selectionBackground: tokens.termSelectionBg.css, minimumContrastRatio: XTERM_MINIMUM_CONTRAST_RATIO },
    diagram: { canvas: tokens.bg.hex, dots: tokens.borderStrong.hex, card: tokens.surface.hex, cardBorder: tokens.borderStrong.hex, ink: tokens.ink.hex, edge: tokens.ink3.hex, focus: tokens.accent.hex, critical: tokens.diagramCritical.hex, chipNeutral: tokens.ink2.hex, chipInfo: tokens.accent.hex, chipSuccess: tokens.ok.hex, chipWarning: tokens.caution.hex, chipCritical: tokens.needsHuman.hex, darkMode: mode === "dark" },
  };
}

export function parseAndCompileTheme(input: unknown): ThemeCompileResult {
  const parsed = themeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, failures: parsed.error.issues.map((issue) => ({ code: "schema", path: issue.path.join(".") || "$", message: issue.message })) };
  const doc = parsed.data;
  const failures: ThemeFailure[] = [];
  const light = compileThemeModeColors("light", doc.modes.light, failures);
  const dark = compileThemeModeColors("dark", doc.modes.dark, failures);
  if (failures.length > 0 || light === null || dark === null) return { ok: false, failures };
  const fonts = { sans: serializeFontStack(doc.fonts?.sans ?? DEFAULT_SANS_FONTS, "sans-serif"), mono: serializeFontStack(doc.fonts?.mono ?? DEFAULT_MONO_FONTS, "monospace") };
  const [radiusPx, spacingScale] = [doc.radius ?? DEFAULT_THEME_RADIUS, doc.spacingScale ?? DEFAULT_THEME_SPACING_SCALE];
  return {
    ok: true, theme: doc,
    compiled: {
      version: doc.version, id: doc.id, name: doc.name, author: doc.author, description: doc.description, fonts, radiusPx, spacingScale,
      modes: { light: buildCompiledMode("light", light, fonts, radiusPx, spacingScale), dark: buildCompiledMode("dark", dark, fonts, radiusPx, spacingScale) },
    },
  };
}

export function parseThemeJsonText(text: string): ThemeCompileResult {
  if (new TextEncoder().encode(text).byteLength > MAX_THEME_BYTES) return { ok: false, failures: [{ code: "oversized", path: "$", message: `Theme file exceeds ${MAX_THEME_BYTES} bytes.` }] };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (error) {
    return { ok: false, failures: [{ code: "invalid-json", path: "$", message: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}` }] };
  }
  return parseAndCompileTheme(parsed);
}

export const DEFAULT_THEME: ThemeDocument = {
  version: 1, id: "cairn-default", name: "Cairn Default", author: "Cairn",
  description: "Neutral baseline theme with light and dark palettes.",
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
