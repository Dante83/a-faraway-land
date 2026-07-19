# Handoff: Start Page → New Project → Loading (+ Project Properties)

## Overview
Design for the a-land terrain editor's missing "no project open" flow: a VS Code-style Start
Page listing recent projects, a New Project wizard, and a Loading screen — plus the standalone
Project Properties modal (edit-mode counterpart to the wizard's world-bounds fields). Today the
editor boots straight into one hardcoded project; this flow replaces that.

## About the Design Files
The bundled file (`Start Page Flow.dc.html`) is a **design reference built in HTML** — a static
mockup of every screen/state laid out side by side for review, not production code. The task is
to recreate these screens in the editor's real stack (plain React + the existing `modals.jsx` /
`styles.css` system already in this repo — see `reference/`), reusing its existing components,
CSS custom properties, and modal conventions rather than porting the HTML/inline-styles directly.

## Fidelity
**High-fidelity.** Colors, spacing, type sizes and the modal/button/field chrome are pulled
directly from the existing `styles.css` design tokens (see below) and existing modal patterns
(`UndoLimitModal`, `ImportModal`, `BakePopover`) in `reference/modals.jsx`. Recreate pixel-precise
using those existing CSS vars and classes — don't reinvent new chrome.

## Screens / Views

### Screen A — Start Page (Recent Projects)
Presented as a modal (scrim + panel), matching how every other overlay in this app works, rather
than an unstyled full-bleed page.
- **Modal**: 820×600, `background:#1d1f24` (`--bg-panel`), `border:1px solid #34373d`
  (`--border`), `border-radius:6px`, `box-shadow: var(--shadow-pop)`.
- **Title bar**: 1px bottom border `--border`; left: 9px diamond brand mark (`--accent`,
  rotated 45°) + "A-Land — Start Page" 12px `--text`; right: 22×22 close `×` button.
- **Body** padding 20×22: tagline "Terrain editor for real-time worlds" (12.5px `--text-dim`),
  then a two-pane grid `1fr / 260px` bordered `--border-soft`:
  - **Left — Recent Projects list** (VS Code style, no thumbnails): header row "Recent Projects"
    (9.5px uppercase `--text-faint`), then rows 38px tall, each: project name (12px `--text`) +
    path (10px mono `--text-faint`, truncated) inline-left, last-modified date (10px
    `--text-dim`) right-aligned. Selected row: `background: var(--accent-soft)` + 2px left
    accent bar (mirrors `.layer-row.active` / `.stack-node.active` convention). Footer bar:
    "Open…" (`.btn`) + "New Project" (`.btn.primary`), bottom-right.
  - **Right — Details panel**: shows the selected project's Name, Path, Last modified, World
    size, Vertical range, Schema version — plain label/value rows, 11px `--text-dim` labels,
    `--text` mono values.
  - **Right-click on a row** opens a `.dropdown`-style context menu (same shape as the app's
    existing menubar dropdown): "Remove from list" (removes from the local list only, doesn't
    touch disk) / "Show in folder". Click-away or Escape closes it.
- Clicking a row selects it (updates the Details panel); the brief's intended behavior is that a
  **double-click** (or an explicit "Open" action) loads that project straight into Screen C.
- Data source: no backend project registry exists yet — source this list from `localStorage`
  (same pattern as `aland.insolation.settings` / `aland.water.settings`), one entry per project:
  `{ name, path, lastOpened, thumbnailDataUrl? }`. Thumbnails were deliberately dropped from this
  iteration in favor of a plain list — leave the field optional for later.

### Screen B — New Project wizard
Modal, 460px wide (small-dialog convention), `.mtitle` "New Project" + close `×`.
- **Location**: text input (pre-filled with an auto-suggested path) + a disabled "Browse" button
  with a tooltip ("Folder picker coming soon") — no folder-picker backend exists yet.
- **Project Name*** (required, red `--danger` asterisk): auto-fills a folder-name suggestion,
  editable.
- **World** section (9.5px uppercase `--text-faint` label, top border): reuses Brief 2's exact
  field set — do not build a separate properties form:
  - **World Size**: Width / Dep32 numeric fields side by side, `m` suffix, default 4096 × 4096.
  - **Vertical Ceiling (max height)**: slider, default 220 m.
  - **Vertical Floor (min height)**: slider, default -50 m, with hint "Below 0 authors terrain
    below sea level."
- **Footer**: hint text left ("Ready — Create adds it to the project", or inline validation like
  "Name your project" when empty — same `.mfoot .hint` convention as `ImportModal`), Cancel
  (left) / Create Project `.btn.primary` (right).
- On Create → transitions into Screen C with a "Generating project folder" step prepended.

### Screen C — Loading
Compact card reusing the `.bake-pop` shape (icon chip + title + subtitle, progress bar, step
list) — no scrim, this is a full-viewport state before the editor exists. Three states shown:
1. **Existing project** (5 steps): Reading project (map.json) → Loading grid assets → Loading
   layers (layers.json) → Loading objects/sounds/cookies manifests → Recomputing terrain.
2. **New project scaffold** (6 steps): same tail, prefixed with "Generating project folder".
3. **Failure**: same steps, one marked failed (`--danger` icon chip + row + inline error detail
   line), footer swaps the in-flight "Cancel" for "Back to Start Page" / "Retry" (`.btn.primary`).
- Step row states: pending (`·`, faint, 50% opacity), active (`›`, `--accent-text`, spinning),
  done (`✓`, `--text-faint`), error (`!`, `--danger`) — glyphs match the existing `BakePopover`
  step convention exactly (don't introduce a new icon set for this).
- Drive the step list from the real async chain in `layer-bridge.js` (not simulated busywork):
  a. Reading project (map.json), b. Loading grid assets, c. Loading layers (layers.json),
  d. Loading objects/sounds/cookies manifests, e. Recomputing terrain. On completion,
  auto-transition into the main editor.

### Brief 2 — Project Properties (standalone modal)
Same field set as Screen B's "World" section, opened instead from File → Project Properties on
an already-open project. Modal 460px, `.mtitle` (small 2×2 dot-grid icon + "Project Properties" +
close), same World Size / Vertical Ceiling / Vertical Floor fields, plus a read-only footer strip
(edit-mode only, not shown during creation): schema version + folder path, small `--text-faint`
mono line. Footer hint doubles as inline validation (e.g. "Vertical floor must be below ceiling")
exactly like other modals — no separate error-banner pattern.

## Interactions & Behavior
- Recent-project row: click selects (updates Details panel); double-click / Open loads it
  directly into Screen C.
- Right-click row → context menu (Remove from list / Show in folder); click-away or Esc closes.
- New Project → Create Project transitions straight to Screen C (new-project variant).
- Loading: step rows update live as each async stage resolves; on error, stop and offer
  Retry / Back to Start Page; on success, auto-navigate into the editor (no manual continue).
- No existing open/close transition pattern exists elsewhere in the app (modals just
  appear/disappear instantly) — a subtle entrance treatment for the Start Page is fair to add
  since it's a new full-viewport state, but call it out as new, not "matching" the rest of the UI.

## State Management
- `recents: { id, name, path, lastModified, world, verticalRange, schema, thumbnailDataUrl? }[]`
  — persisted to `localStorage`.
- `selectedId` — currently highlighted recent project.
- `contextMenu: { id, x, y } | null`.
- Wizard form state: `location, projectName, worldWidth, worldDepth, verticalCeiling,
  verticalFloor`, plus a `submitted` flag to gate validation-hint display.
- Loading state: `steps: { label, status: pending|active|done|error }[]`, `progress`, and (on
  error) which step failed + error detail string, driven by real promises from the existing
  project-load chain — not a timer.

## Design Tokens
Pulled from the existing `reference/styles.css` (`:root`, dark theme — this app has no separate
light-mode requirement called out for this flow, but `[data-theme="light"]` equivalents already
exist in that file):
- `--bg-app:#14151a` `--bg-panel:#1d1f24` `--bg-panel-2:#25282e` `--bg-elev:#2e3138`
  `--bg-hover:#2a2d33` `--bg-active:#353940`
- `--border:#34373d` `--border-soft:#26292f`
- `--text:#e8e9ec` `--text-dim:#92959c` `--text-faint:#5e6168`
- `--accent:#6f8aa6` `--accent-soft:rgba(111,138,166,.18)` `--accent-text:#b9cfe3`
- `--danger:#c47a72` `--warn:#c9a86a` `--good:#7fae8c`
- `--shadow-pop: 0 8px 28px rgba(0,0,0,.55), 0 2px 6px rgba(0,0,0,.4)`
- Radii: panels/modals 6px, controls (`--r`) 3px, list rows 2px.
- Buttons: 24–28px tall, `.btn` / `.btn.primary` / `.btn.ghost` — Cancel/back left,
  primary action right, per the existing footer convention.
- Fonts: `"Geist"` UI (`--font-ui`), `"Geist Mono"` (`--font-mono`) for status/hint/path text.
  Base UI text 11px; never go below 10px for row metadata, 12–13px for titles.

## Assets
None — no thumbnails/screenshots are used in this iteration (the recent-project list is
text-only, VS Code style). If thumbnails are added later, treat `thumbnailDataUrl` as optional
in the schema above.

## Files
- `Start Page Flow.dc.html` — the design reference: Screen A (Start Page modal), Screen B (New
  Project wizard), Screen C (Loading × 3 states), and the standalone Project Properties modal,
  laid out side by side with labels above each.
- `reference/modals.jsx` — the app's existing modal components (`ImportModal`, `BakePopover`,
  `UndoLimitModal`, `ErosionModal`, etc.) — the source of truth for exact modal/field/button
  markup and conventions to reuse.
- `reference/styles.css` — the app's existing full stylesheet (CSS custom properties, `.btn`,
  `.modal`, `.bake-pop`, `.field`, `.dropdown`, `.layer-row` / `.stack-node`, etc.) — the source
  of truth for every token and class referenced above.
