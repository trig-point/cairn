# Cairn Theme JSON v1

One JSON file named `<id>.theme.json` (max 64 KiB UTF-8) with `version: 1`. Sets colors, local-device font stacks, `radius` (`0..16` px), and `spacingScale` (`0.85..1.15`, composed beside `--ui-zoom`), with no code or external URLs. Generated JSON Schema: `themeJsonSchemaV1` from `@cairn/contract/theme`.

## Format Rules

- `id`: `^[a-z0-9][a-z0-9-]{1,47}$`, rejecting Windows device names (`con`, `prn`, `aux`, `nul`, `com1`..`com9`, `lpt1`..`lpt9`); filename must equal `<id>.theme.json`.
- `name` (<= 64), `author` (<= 64), `description` (<= 240): non-blank, rejecting control, format, line-separator, and paragraph-separator characters (`[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]`, including ASCII controls, bidi marks such as `U+061C`, and zero-width spaces such as `U+200B`).
- `fonts.sans` / `fonts.mono`: 1..8 local-device font names (`^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$`, no CSS-wide keywords). Cairn loads no remote web fonts; non-generic names are quoted and given a safe `sans-serif` or `monospace` fallback.
- Colors: `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb(...)`, `hsl(...)`, or `oklch(...)` only (no named colors, `color()`, `lab()`, `var()`, `calc()`, `url()`, comments, escapes, or `none`). Wide-gamut inputs are chroma-clamped into sRGB `#rrggbb` (or `rgb(r g b / a)` on alpha-allowed slots).
- Alpha `< 1` is allowed only on `diffAddBg`, `diffRemoveBg`, `backdrop`, `backdropStrong`, and `termSelectionBg`.
- Parsing and compilation check file shape, text safety, font names, and color syntax; color contrast checks are not part of `parseAndCompileTheme`.

## Fixed v1 Defaults and Derived Mixes

When optional fields are omitted, v1 fills them deterministically:
- `fonts`: `sans` = `["Inter", "system-ui", "sans-serif"]`, `mono` = `["IBM Plex Mono", "ui-monospace", "Menlo", "monospace"]`; `radius` = `3`; `spacingScale` = `1`.
- Optional opaque slots: `codeBg` -> `bgSunk`, `codeFg` -> `ink`, `codeBorder` -> `border`, `diffAddFg` -> `ok`, `diffRemoveFg` -> `needsHuman`.
- Optional translucent slots (fixed `THEME_DERIVED_MIXES`): `diffAddBg` -> `ok` at `0.16`, `diffRemoveBg` -> `needsHuman` at `0.16`, `backdrop` -> `#000000` at `0.25` (light) / `0.5` (dark), `backdropStrong` -> `#000000` at `0.5` (light) / `0.72` (dark), `termSelectionBg` -> `accent` at `0.28`. Shared accent badge tint alpha: `accentBadgeAlpha` = `0.15`.
- `ansi`: missing keys use the dark terminal palette when `wcagLuminance(termBg) < 0.2`, otherwise the light terminal palette.

## Slots and CSS Variables

| Slot | CSS variable | Role |
| --- | --- | --- |
| `bg`, `bgSunk`, `surface`, `surfaceRaised` | `--color-bg`, `--color-bg-sunk`, `--color-surface`, `--color-surface-raised` | Page ground, sunken wells, panels, elevated overlays |
| `border`, `borderStrong`, `inputBorder` | `--color-border`, `--color-border-strong`, `--color-input-border` | Dividers, decorative edges, form input outlines |
| `ink`, `ink2`, `ink3` | `--color-ink`, `--color-ink-2`, `--color-ink-3` | Primary, secondary, and tertiary text |
| `accent`, `accentFg` | `--color-accent`, `--color-accent-fg` | Links, primary actions, focus rings, text on accent fills |
| `needsHuman`, `needsHumanFg`, `caution`, `cautionFg`, `ok`, `okFg` | `--color-needs-human[-fg]`, `--color-caution[-fg]`, `--color-ok[-fg]` | Status indicators and text on status fills |
| `diagramCritical` | `--diagram-critical` | Critical-path diagram edges |
| `codeBg`, `codeFg`, `codeBorder` | `--code-bg`, `--code-fg`, `--code-border` | Code block background, text, and border |
| `diffAddBg/Fg`, `diffRemoveBg/Fg` | `--diff-add-bg/fg`, `--diff-remove-bg/fg` | Added and removed diff fills and text |
| `backdrop`, `backdropStrong` | `--color-backdrop`, `--color-backdrop-strong` | Overlay and modal backdrops |
| `termBg`, `termFg`, `termCursor`, `termSelectionBg`, `ansi` | `--color-term-bg/fg/cursor/selection-bg` | Terminal surface, foreground, cursor, selection, and 16-color palette |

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
