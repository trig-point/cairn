# Cairn Theme JSON v1

One JSON file named `<id>.theme.json` (max 64 KiB UTF-8) with `version: 1`. Sets colors, local font stacks, `radius` (`0..16` px), and `spacingScale` (`0.85..1.15`, composed beside `--ui-zoom`), with no code or external URLs. Generated JSON Schema: `themeJsonSchemaV1` from `@cairn/contract/theme`.

## Rules

- `id`: `^[a-z0-9][a-z0-9-]{1,47}$`, rejecting Windows device names (`con`, `prn`, `aux`, `nul`, `com1`..`com9`, `lpt1`..`lpt9`); filename must equal `<id>.theme.json`.
- `name` (<= 64), `author` (<= 64), `description` (<= 240): non-blank, no ASCII control or Unicode bidi characters.
- `fonts.sans` / `fonts.mono`: 1..8 local-device font names (`^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$`, no CSS-wide keywords). Cairn loads no remote web fonts; non-generic names are quoted and given a safe `sans-serif` or `monospace` fallback.
- Colors: `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb(...)`, `hsl(...)`, or `oklch(...)` only (no named colors, `color()`, `lab()`, `var()`, `calc()`, `url()`, comments, escapes, or `none`). Every color is gamut-clamped to sRGB `#rrggbb` (or `rgb(r g b / a)` on translucent slots) before checking.
- Alpha `< 1` is allowed only on `diffAddBg`, `diffRemoveBg`, `scrim`, `scrimStrong`, and `termSelectionBg`; translucent slots are composited in linear sRGB over their backing surface before contrast checks.
- Contrast (WCAG 2.2 AA, unrounded comparison, displayed ratios floored): `>= 4.5:1` for text/accent/status on `bg`/`bgSunk`/`surface`/`surfaceRaised`, `*Fg` on fills, tinted badges, `codeFg` on `codeBg`, diff text on diff fills, and `termFg` on `termBg`/`termSelectionBg`; `>= 3.0:1` for `inputBorder`, `diagramCritical`, `termCursor`, and 12 chromatic ANSI colors on `termBg` (xterm `minimumContrastRatio: 4.5`); `>= 1.25:1` for `border`/`borderStrong`.
- Polarity: `light.bg` lighter than `light.ink`; `dark.bg` darker than `dark.ink`. Dark `termBg` is permitted in light mode.

## Wired Slots

| Slot | CSS variable | Consumers |
| --- | --- | --- |
| `bg`, `bgSunk`, `surface`, `surfaceRaised` | `--color-bg`, `--color-bg-sunk`, `--color-surface`, `--color-surface-raised` | Page ground, wells, panels, overlays, shadcn surfaces, diagram canvas/cards |
| `border`, `borderStrong`, `inputBorder` | `--color-border`, `--color-border-strong`, `--color-input-border` | Dividers, decorative edges, `--input` and Settings form controls |
| `ink`, `ink2`, `ink3` | `--color-ink`, `--color-ink-2`, `--color-ink-3` | Primary, secondary, tertiary text, diagram labels/edges |
| `accent`, `accentFg` | `--color-accent`, `--color-accent-fg` | Links, primary controls, focus ring, `--primary-foreground`, `--accent-foreground` |
| `needsHuman/Fg`, `caution/Fg`, `ok/Fg` | `--color-needs-human[-fg]`, `--color-caution[-fg]`, `--color-ok[-fg]` | Status indicators, controls, badges, diagram chips |
| `diagramCritical`, `codeBg/Fg/Border` | `--diagram-critical`, `--code-bg`, `--code-fg`, `--code-border` | Critical diagram paths; code blocks (optional, defaults to `bgSunk`/`ink`/`border`) |
| `diffAddBg/Fg`, `diffRemoveBg/Fg`, `scrim`, `scrimStrong` | `--diff-add-bg/fg`, `--diff-remove-bg/fg`, `--color-scrim[-strong]` | Diff rows (optional 16% tints) and overlay/modal scrims (optional) |
| `termBg/Fg/Cursor/SelectionBg`, `ansi` | `--color-term-bg/fg/cursor/selection-bg` | Terminal surface, cursor, selection, and 16-color xterm palette |

## Current `styles.css` Tokens Below the Gate

`apps/web/src/styles.css` is unchanged here; its current failing defaults are listed for retuning when themes are wired:
- Light `--color-ink-3` (`#85857d`): `3.46:1` on `bg`, `3.20:1` on `bgSunk`, `3.71:1` on `surface`; `--color-caution` (`#8a6a12`): `4.35:1` on `bgSunk`; `--color-border-strong` (`#b4b4ae`): `1.94:1` on `bg`, `2.08:1` on `surface` (split into `inputBorder`).
- Dark `--color-ink-3` (`#6f6f69`): `3.67:1` on `bg`, `3.84:1` on `bgSunk`, `3.39:1` on `surface`; `--color-border-strong` (`#45454c`): `1.95:1` on `bg`, `1.80:1` on `surface` (split into `inputBorder`).

## Passing Example (`cairn-default.theme.json`)

```json
{
  "version": 1, "id": "cairn-default", "name": "Cairn Default", "author": "Cairn",
  "description": "Checked neutral baseline theme with WCAG AA light and dark palettes.",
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
