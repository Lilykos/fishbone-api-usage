# fishbone API Usage: brand assets

Part of the fishbone family of Orca plugins. Generated, not hand-edited: these files are exported from the
fishbone brand sources (the logos, the sidebar icons and the wordmarks), which are kept outside this repository.

| File | Use |
|---|---|
| `logo.svg` | Detailed logo on its tile (#5b4fd6), the master file |
| `icon.png` | 512 px, for `orca-plugin.json` `"icon"` (Orca wants PNG or WebP, square, at least 128 px, under 256 KB) |
| `logo-256.png`, `logo-128.png`, `logo-64.png` | Smaller exports (64 px is the size on Orca's plugin page) |
| `logo-light.svg`, `logo-light.png` | Ink on a transparent background, for README and docs on light pages |
| `sidebar-icon.svg` | The simplified 16 px sidebar icon, single colour (`currentColor`) |
| `sidebar-icon.json` | The same icon as the value for a panel's `"icon"` in `orca-plugin.json` |
| `wordmark.svg` | The wordmark alone, "fishbone" thin and faded above "API Usage" bold, for the panel header. Its viewBox is in logo heights × 100 (taller than 100 for the descenders): beside a logo of height h, draw it at h × viewBox height / 100 with its top on the logo's top. "fishbone" fills with `var(--fb-wm-faded)`, the name with `currentColor` |
| `wordmark-full.svg` | Logo and wordmark, dark ink, for light backgrounds (README, posters) |
| `wordmark-full-dark.svg` | The same with light ink, for dark backgrounds |
| `ANTONIO-OFL.txt` | The licence of Antonio, the typeface of the wordmark (SIL Open Font License 1.1); the wordmarks hold it as outlines, no font file |

## Using them

- Plugin icon: copy `icon.png` to where the manifest's `"icon"` points (or point `"icon"` here).
- Sidebar icon: set the panel's `"icon"` in `orca-plugin.json` to the object in `sidebar-icon.json`
  (shape: {"path": "<see sidebar-icon.json>", "mode": "fill"}). Path icons need `"engines": {"orca": ">=1.4.274"}` or newer.
- Panel header: the panel inlines `logo.svg` at 37 px and `wordmark.svg` beside it (see `headerHtml` in `panel/index.html`).
- README and listing images: `wordmark-full.svg` / `wordmark-full-dark.svg`.
- The brand name is lowercase, "fishbone", even at the start of a sentence.
