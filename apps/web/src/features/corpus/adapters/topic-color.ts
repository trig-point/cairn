/*
 * C37 / CAI-299: per-topic color.
 *
 * A topic stores an opaque color string (`color: rose` or `color: #e0518a`)
 * in its markdown frontmatter; render sites resolve it to a CSS color via
 * `topicColorVar`. Two forms are supported:
 *
 *   1. A named palette KEY (e.g. "rose") → `var(--topic-<key>)`. The oklch
 *      values live in `packages/ui/src/tokens.css` under both the `:root`
 *      (light) and `.dark` palettes, so the token stays theme-correct, the
 *      runtime only selects WHICH token, never a literal color.
 *   2. An arbitrary hex (e.g. "#e0518a") → a `light-dark()` pair whose
 *      lightness is clamped into the same per-theme band the named swatches
 *      use (light L≈0.56, dark L≈0.75), holding the input's hue and (clamped)
 *      chroma. This keeps a user/agent-chosen hex readable in BOTH themes
 *      rather than dropping a fixed literal that breaks in one, honouring the
 *      theming rule ([[feedback_theming]]) in spirit. `light-dark()` requires
 *      `color-scheme` on the root, which tokens.css sets on `:root` / `.dark`.
 *
 * Keys are stable identifiers (persisted to disk), never rename one without
 * a migration. Labels are display-only.
 */
import {oklch} from "culori";

interface TopicColorOption {
	/** Persisted key. Stable, written to topic markdown. */
	key: string;
	/** Display label for the picker. */
	label: string;
}

/** Ordered palette shown in the swatch picker. */
const TOPIC_COLORS: readonly TopicColorOption[] = [
	{key: "blue", label: "Blue"},
	{key: "cyan", label: "Cyan"},
	{key: "teal", label: "Teal"},
	{key: "green", label: "Green"},
	{key: "amber", label: "Amber"},
	{key: "orange", label: "Orange"},
	{key: "rose", label: "Rose"},
	{key: "violet", label: "Violet"},
] as const;

const TOPIC_COLOR_KEYS: ReadonlySet<string> = new Set(TOPIC_COLORS.map((color) => color.key));

/** Token used when a topic has no color set, or an unrecognized one. Matches
 *  the static dense-view topic hue so uncolored topics look unchanged. */
const DEFAULT_TOPIC_COLOR_VAR = "var(--kind-topic)";

/** Per-theme lightness CLAMP bands for a custom hex. We keep the input's own
 *  lightness and only rein in the extremes that would lose contrast against the
 *  ground: so the picker's brightness registers. Asymmetric on purpose: on the
 *  near-white light ground the CEILING matters (too light = it washes out), on
 *  the dark ground the FLOOR matters (too dark = it vanishes).
 *
 *  The topic color is also used as FOREGROUND TEXT (topic titles), so the light
 *  ceiling is pinned to WCAG: 0.55 is the highest neutral L that still clears
 *  4.5:1 on the L≈0.99 light surfaces (0.56+ fails; verified in the tests).
 *  Named `--topic-*` swatches sit at the same ~0.55 light level. The dark band
 *  stays loose: L≈0.60–0.90 mostly clears 4.5:1 on the dark surfaces. */
const HEX_L_LIGHT_MIN = 0.32;
const HEX_L_LIGHT_MAX = 0.55;
const HEX_L_DARK_MIN = 0.6;
const HEX_L_DARK_MAX = 0.9;
/** Chroma ceiling so a neon input can't blow past the swatch vibrancy
 *  (named swatches top out around 0.16). */
const HEX_C_MAX = 0.16;

const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** True when `key` is a recognized named palette key. */
function isTopicColorKey(key: string | undefined): key is string {
	return key !== undefined && TOPIC_COLOR_KEYS.has(key);
}

/** True when `value` is a 3- or 6-digit hex color. */
function isHexColor(value: string | undefined): value is string {
	return value !== undefined && HEX_RE.test(value);
}

function round(value: number, places: number): number {
	const factor = 10 ** places;
	return Math.round(value * factor) / factor;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), max);
}

/**
 * Convert a hex to a theme-adaptive `light-dark()` CSS color: hue held, chroma
 * clamped, and the input's own lightness kept but clamped into the per-theme
 * readable band. Returns the gray fallback if the hex can't be parsed.
 */
function hexToThemeAdaptive(hex: string): string {
	const parsed = oklch(hex);
	if (parsed === undefined) return DEFAULT_TOPIC_COLOR_VAR;
	// Achromatic inputs (grays) have no hue; oklch() leaves h undefined.
	const hue = round(parsed.h ?? 0, 1);
	const chroma = round(Math.min(parsed.c, HEX_C_MAX), 3);
	const lightL = round(clamp(parsed.l, HEX_L_LIGHT_MIN, HEX_L_LIGHT_MAX), 3);
	const darkL = round(clamp(parsed.l, HEX_L_DARK_MIN, HEX_L_DARK_MAX), 3);
	const light = `oklch(${lightL} ${chroma} ${hue})`;
	const dark = `oklch(${darkL} ${chroma} ${hue})`;
	return `light-dark(${light}, ${dark})`;
}

/**
 * Resolve a topic's stored color to a CSS color value safe to drop into an
 * inline `style`. Named keys resolve to their theme token; a hex resolves to a
 * theme-adaptive `light-dark()` pair; anything else falls back to the default
 * topic hue.
 */
export function topicColorVar(color: string | undefined): string {
	if (isTopicColorKey(color)) return `var(--topic-${color})`;
	if (isHexColor(color)) return hexToThemeAdaptive(color);
	return DEFAULT_TOPIC_COLOR_VAR;
}
