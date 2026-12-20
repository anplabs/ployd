# Ployd brand

<img src="../assets/wordmark.svg" alt="ployd" width="420">

## Direction

- **Symbol.** Three agent execution paths converge into one orchestrator. The
  three nodes on the left are the parallel runs; the node on the right is
  Ployd, where their work comes together.
- **Lime `#91EF5B`.** Execution, energy, activity. It is the only accent. In the
  app it is the color of a running agent and of the primary action.
- **Background `#101119`.** Dark and developer-focused.
- **Typography.** A rounded geometric lowercase wordmark, `ployd`.
- **Icon.** The symbol stands on its own for the macOS Dock, the Windows app
  icon and the GitHub avatar.

## Palette

| Token | Hex | Use |
|---|---|---|
| Lime | `#91EF5B` | Symbol, accent, running state (dark theme) |
| Lime, deep | `#3A8419` | Accent in the light theme. Plain lime fails contrast as text on white. |
| Background | `#101119` | App background, hero, terminal |
| Surface | `#1C1E2A` | Cards, the icon plate |
| Cream | `#F5F1E8` | Wordmark and text on dark |
| Dim | `#9A9CAB` | Secondary text on dark |

These are the default (`ployd`) color theme in `public/styles.css`. The older
warm look is still available as the **Paper** color theme
(Settings → General → Appearance).

## Files

All artwork is vector. The PNGs are generated from it.

| File | What it is |
|---|---|
| `assets/logo.svg` | App icon master: the symbol on a dark squircle (macOS icon grid). |
| `assets/mark.svg` | The symbol alone, lime on transparent. |
| `assets/wordmark.svg` | Lockup: the symbol plus the `ployd` wordmark. |
| `assets/tray.svg` | Monochrome macOS menu-bar template glyph. |
| `docs/hero.html` | Source of the README banner `docs/hero.png`. |

The wordmark is drawn with strokes (stems and circular bowls, one stroke
weight), not typeset. It needs no font file and renders the same everywhere.
The app header carries no logo or wordmark; the toolbar is enough once the app is open.

Run `build/make-icons.sh` (macOS, needs Google Chrome) after you change a
master. It regenerates `assets/logo.png`, `build/icon.png`, `build/icon.icns`,
`assets/tray.png`, `assets/tray@2x.png`, `public/logo.png` and `docs/hero.png`.

## Rules

- Put the lime symbol on dark surfaces only. On a light surface, use the app
  icon (the symbol on its dark plate).
- Write the name in lowercase in the wordmark. In prose it is "Ployd".
- No emoji as brand marks. UI glyphs come from `public/icons.js`.
