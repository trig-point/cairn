# Cairn Theme JSON v1

One JSON file named `<id>.theme.json` (max 64 KiB UTF-8) with `version: 1`. Sets colors, local-device font stacks, `radius` (`0..16` px), and `spacingScale` (`0.85..1.15`, composed beside `--ui-zoom`), with no code or external URLs. Generated JSON Schema: `themeJsonSchemaV1` from `@cairn/contract/theme`.

## Format Rules

- `id`: `^[a-z0-9][a-z0-9-]{1,47}$`, rejecting Windows device names (`con`, `prn`, `aux`, `nul`, `com1`..`com9`, `lpt1`..`lpt9`); filename must equal `<id>.theme.json`.
- `name` (<= 64), `author` (<= 64), `description` (<= 240): non-blank, rejecting ASCII control characters (`U+0000..U+001F`, `U+007F`) and Unicode bidi characters (`U+061C`, `U+200E`, `U+200F`, `U+202A..U+202E`, `U+2066..U+2069`).
- `fonts.sans` / `fonts.mono`: 1..8 local-device font names (`^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$`, no CSS-wide keywords). Cairn loads no remote web fonts; non-generic names are quoted and given a safe `sans-serif` or `monospace` fallback.
- Colors: `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb(...)`, `hsl(...)`, or `oklch(...)` only (no named colors, `color()`, `lab()`, `var()`, `calc()`, `url()`, comments, escapes, or `none`). Wide-gamut inputs are chroma-clamped into sRGB `#rrggbb` (or `rgb(r g b / a)` on alpha-allowed slots).
- Alpha `< 1` is allowed only on `diffAddBg`, `diffRemoveBg`, `backdrop`, `backdropStrong`, and `termSelectionBg`.
- Note: This format does not check color readability or contrast yet; the readability and contrast gate lands in `CAI-8436` before user theme storage (`CAI-8384`) or UI (`CAI-8385`).

## Fixed v1 Defaults and Derived Mixes

When optional fields are omitted, v1 fills them deterministically:
- `fonts`: `sans` = `["Inter", "system-ui", "sans-serif"]`, `mono` = `["IBM Plex Mono", "ui-monospace", "Menlo", "monospace"]`; `radius` = `3`; `spacingScale` = `1`.
- Optional opaque slots: `codeBg` -> `bgSunk`, `codeFg` -> `ink`, `codeBorder` -> `border`, `diffAddFg` -> `ok`, `diffRemoveFg` -> `needsHuman`.
- Optional translucent slots (fixed `THEME_DERIVED_MIXES`): `diffAddBg` -> `ok` at `0.16`, `diffRemoveBg` -> `needsHuman` at `0.16`, `backdrop` -> `#000000` at `0.25` (light) / `0.5` (dark), `backdropStrong` -> `#000000` at `0.5` (light) / `0.72` (dark), `termSelectionBg` -> `accent` at `0.28`. Shared badge tint alphas: `accentBadgeAlpha` = `0.15`, `statusBadgeAlpha` = `0.09`.
- `ansi`: missing keys use `DARK_TERM_ANSI` when `wcagLuminance(termBg) < 0.2`, otherwise `LIGHT_TERM_ANSI`; xterm sets `minimumContrastRatio: 4.5`.

## Wired Slots

| Slot | CSS variable | Consumers (current vs follow-up ticket) |
| --- | --- | --- |
| `bg`, `bgSunk`, `surface` | `--color-bg`, `--color-bg-sunk`, `--color-surface` | Current `styles.css` / `theme.css`: page ground, wells, panels, shadcn surfaces, diagram canvas/cards |
| `border`, `borderStrong` | `--color-border`, `--color-border-strong` | Current `styles.css` / `theme.css`: dividers, decorative edges, diagram dots/borders |
| `ink`, `ink2`, `ink3` | `--color-ink`, `--color-ink-2`, `--color-ink-3` | Current `styles.css` / `theme.css`: primary, secondary, tertiary text, diagram labels/edges |
| `accent`, `needsHuman`, `caution`, `ok`, `diagramCritical` | `--color-accent`, `--color-needs-human`, `--color-caution`, `--color-ok`, `--diagram-critical` | Current `styles.css` / `theme.css`: links, status indicators, focus ring, diagram chips and critical path |
| `termBg`, `termFg` | `--color-term-bg`, `--color-term-fg` | Current `styles.css` / `TerminalPane.tsx`; full xterm palette wired in `CAI-8385` |
| `surfaceRaised`, `inputBorder`, `backdrop`, `backdropStrong` | `--color-surface-raised`, `--color-input-border`, `--color-backdrop`, `--color-backdrop-strong` | Wired in `CAI-8377` / `CAI-8385` (`--color-input-border` splits `--input` from `--color-border-strong`) |
| `accentFg`, `needsHumanFg`, `cautionFg`, `okFg` | `--color-accent-fg`, `--color-needs-human-fg`, `--color-caution-fg`, `--color-ok-fg` | Wired in `CAI-8377` / `CAI-8392` (`BuildRevisionNotice.tsx` moves from `text-white` on `bg-accent` to `--color-accent-fg` in `CAI-8392`) |
| `diffAddBg/Fg`, `diffRemoveBg/Fg` | `--diff-add-bg/fg`, `--diff-remove-bg/fg` | Read by `update-diff.tsx` (with fallbacks); theme wiring in `CAI-8377` / `CAI-8385` |
| `codeBg`, `codeFg`, `codeBorder` | `--code-bg`, `--code-fg`, `--code-border` | Wired in `CAI-8378` / `CAI-8388` |
| `termCursor`, `termSelectionBg`, `ansi` | `--color-term-cursor`, `--color-term-selection-bg`, xterm `ITheme` | Wired to `@xterm/xterm` in `CAI-8385` |

## Current `styles.css` Tokens Deferred to `CAI-8436`

`apps/web/src/styles.css` is unchanged here; its current low-contrast defaults are listed for retuning when `CAI-8436` and theme wiring land:
- Light: `--color-ink-3` (`#85857d`, `3.46:1` on `bg`, `3.20:1` on `bgSunk`, `3.71:1` on `surface`), `--color-caution` (`#8a6a12`, `4.35:1` on `bgSunk`), `--color-border-strong` (`#b4b4ae`, `1.94:1` on `bg`, `2.08:1` on `surface`).
- Dark: `--color-ink-3` (`#6f6f69`, `3.67:1` on `bg`, `3.84:1` on `bgSunk`, `3.39:1` on `surface`), `--color-border-strong` (`#45454c`, `1.95:1` on `bg`, `1.80:1` on `surface`).

## Example (`cairn-default.theme.json`)

```json
{
  "version": 1, "id": "cairn-default", "name": "Cairn Default", "author": "Cairn",
  "description": "Neutral baseline theme with light and dark palettes.",
  "fonts": { "sans": ["Inter", "system-ui", "sans-serif"], "mono": ["IBM Plex Mono", "ui-monospace", "Menlo", "monospace"] },
  "radius": 3, "spacingScale": 1,
  "modes": {
    "light": {
      "bg": "#f7f7f6", "bgSunk": "#eeeeec", "surface": "#ffffff", "surfaceRaised": "#fcfcfb", "border": "#d0d0ca", "borderStrong": "#b4b4ae", "inputBorder": "#7a7a74",
      "ink": "#1a1a18", "ink2": "#55554f", "ink3": "#64645d", "accent": "#2845bd", "accentFg": "#ffffff", "needsHuman": "#a32e1b", "needsHumanFg": "#ffffff",
      "caution": "#7a5b08", "cautionFg": "#ffffff", "ok": "#235f3b", "okFg": "#ffffff", "diagramCritical": "#b84e08", "termBg": "#16161a", "termFg": "#d8d8d2", "termCursor": "#d8d8d2"
    },
    "dark": {
      "bg": "#131315", "bgSunk": "#0d0d0f", "surface": "#1b1b1e", "surfaceRaised": "#232327", "border": "#38383f", "borderStrong": "#4b4b54", "inputBorder": "#7b7b86",
      "ink": "#e6e6e2", "ink2": "#a8a8a1", "ink3": "#8f8f88", "accent": "#cddbff", "accentFg": "#111626", "needsHuman": "#f88874", "needsHumanFg": "#240c08",
      "caution": "#e0b34c", "cautionFg": "#211805", "ok": "#69c792", "okFg": "#092114", "diffAddFg": "#9bf2be", "diffRemoveFg": "#ffc2b8",
      "diagramCritical": "#f0904c", "termBg": "#16161a", "termFg": "#e6e6e0", "termCursor": "#e6e6e0", "termSelectionBg": "rgb(138 165 255 / 0.24)"
    }
  }
}
```
