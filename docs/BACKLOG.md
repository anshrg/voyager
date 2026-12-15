# Voyager Backlog

Parked features and ideas — captured so scope stays disciplined without losing
anything. Promote items into a milestone deliberately, not casually.

## From the original plan (deferred)

- SAMP interop (broadcast/receive tables + sky positions with TOPCAT/Aladin/DS9)
- XPA-style scripting interface
- Plotting beyond a basic histogram (sky plots, column-vs-column scatter)
- Data cubes / 3-D (slice scrubbing, spectra)
- HiPS survey layers
- Windows/Linux packaging
- Object-name resolution via Sesame/SIMBAD in the goto box (needs network)
- Compressed FITS: `.fits.fz` (tile-compressed RICE), `.fits.gz`
- Manual bilinear filtering option in the shader (R32F is NEAREST-only in WebGL2)

## From M1 implementation (parked, not blocking)

- ~~Cancel/debounce tile requests during fast zoom bursts + keep the previous
  level drawn~~ **DONE 2026-07-05**: `viewer.ts draw()` paints all cached
  levels coarse→fine and only requests the backdrop + settled target
  (`ZOOM_SETTLE_MS`). Remaining nicety if ever needed: actually *cancel*
  in-flight stale requests (currently they just complete and get evicted).
- Block-AVERAGE downsampling option (current levels block-sample like DS9's
  default; averaging shows depth better when zoomed out — DS9 has it as an
  option too).
- zscale gather speedup: sampled rows currently fault in every page they
  cross; reading contiguous row chunks (or madvise) could cut the ~750 ms
  cold-start on 5 GiB mosaics further.
- Manual scale limits entry + percentile modes (99%, 99.5%…) next to
  zscale/minmax; histogram-driven limits UI is the M2 item.
- Colormap inversion (contrast/bias dragging was promoted into M2 by user
  request 2026-07-04 — right-drag: horizontal = bias, vertical = contrast).
- Keyboard shortcuts for zoom (+/-/0), stretch cycling, colormap cycling.
- NaN rendering color: currently fixed near-black; consider making it
  configurable (DS9 lets you pick the blank color).
- Full SIP distortion terms in WCS (M2 ignores `-SIP` suffixes; fine for
  drizzled mosaics, wrong by up to ~arcsec on distorted cal frames).
- Readout coordinate display options: decimal degrees toggle, galactic,
  epoch display (currently sexagesimal fk5-style only).
- Goto box: accept pixel coordinates (e.g. "px 512 400") in addition to sky.
- Histogram niceties: axis tick labels, linear/log y toggle, zoom into a
  sub-range, editable numeric limit fields.
- Contrast/bias: match DS9's exact bias/contrast→LUT mapping if the current
  one feels off side-by-side. (2026-07-04 user feedback applied: contrast
  now 5^(1−2y) i.e. ⅕…5×, bias extended to −0.5…1.5 so the drag edges fully
  saturate at contrast 1.)

## From M3 implementation (parked, not blocking)

- More shapes: line, vector, text regions, panda/epanda (parser currently
  warns + skips them). Annulus + region save landed 2026-07-05.
- Region save currently normalizes (decimal degrees, arcsec, icrs, globals
  baked into each line); preserving the source file's exact units/sexagesimal
  style would need the parser to keep the original tokens.
- Elliptical/box annuli (DS9 writes them as ellipse/box with 2n radii pairs)
  — parser currently treats extra ellipse/box args as an arg-count error.
- Exact fk5 ↔ icrs frame rotation (~23 mas; currently treated as equal —
  fine for JWST pixel scales, visible on sub-arcsec HST work).
- Galactic-frame regions (needs coordinate transform).
- Region interaction: ~~hover highlight, click-to-inspect~~,
  ~~drag-to-move/resize, create-new-region UI, save from in-memory regions~~,
  ~~multi-region select (cmd/shift+click, rubber-band)~~
  **all DONE 2026-07-05** (Edit-mode toggle; save serializes the live
  `PixelRegion[]` in image/sky frame; multi-select moves/deletes the group).
  ~~**New-polygon creation**~~ **DONE 2026-07-12, verified live** (click-to-add
  vertices; close via first-vertex click / Enter / dblclick; Escape discards).
  ~~Handle-hover cursors; numeric entry; per-region color/label UI;
  multi-select resize~~ **DONE 2026-11-23 (#7)** — Selected-region section in
  the Layers panel; multi-selection bounding box (corner scale, rotate knob).
- ~~**Region undo/redo (user request 2026-07-05)**~~ **DONE 2026-07-12,
  verified live**: ⌘Z/⌘⇧Z, bounded 50-state stack in `viewer.ts`, snapshots
  around every edit-mode mutation incl. polygon-draft commit.
- ~~**Edit polygon topology**~~ **DONE 2026-11-23 (#6)**: dblclick an edge
  inserts a vertex, a vertex deletes it (≥3 kept).
- Region tool bar v2: configurable single-letter tool shortcuts (user wants
  them configurable; left out of v1).
- Preference: filled lasso preview (closed + tinted while drawing) — parked
  as an optional user preference (issue #21); default is outline only. Now
  just a `PREF_DEFS` entry in `src/prefs.ts` (Preferences panel, ⌘,).
- Region text label size option (fixed 11px now).

## From M4 implementation (parked, not blocking)

- Vector / complex / bit (X) / variable-length (P/Q) columns render as a text
  placeholder (`[a, b, …]`, `<binary>`) and can't be sorted. Expanding vector
  columns into sub-columns or a cell-detail popover is a follow-up.
- ~~Per-column filters, column show/hide/reorder/resize, selection + copy,
  CSV export, sort speed~~ **done (#2)**. Remaining: VOTable export; column
  layout persisted across app restarts (today: per session); multi-column
  sort; a filter "not" operator / null tests.
- ASCII-table `repeat` is reported as the field byte width (not element
  count) — harmless for display but note if it ever matters semantically.
- Table sort is stable-ish (ties broken by row index); multi-column sort not
  supported.

## From M5 implementation (parked, not blocking)

- **M5 depth landed 2026-07-05** (implemented, not yet verified live):
  ~~overlay-all onto the linked image~~, ~~image→row reverse link~~,
  ~~side-by-side split view~~ all DONE (see STATE.md). Remaining follow-ups:
  - ~~**Cross-file marker → row**~~ **DONE 2026-07-11 (not yet verified live)**:
    a `Frame.sourceFrom` provenance record + passing native row ids to every
    overlay target lets a click on a marker on a pure *image* frame activate the
    catalog frame and reveal its row (`locateSourceRow` in `main.ts`).
  - ~~**Reverse link without resetting sort/filter**~~ **DONE 2026-07-12 (not
    yet verified live)**: `table_view_pos` backend lookup maps native row →
    view position; `revealRow` keeps the user's sort/filter, resetting only
    when the row is filtered out of the current view.
  - **Overlay perf on huge catalogs**: markers are a linear scan on click and a
    per-frame cull on draw. A grid/quadtree spatial index would help at 100k+.
  - ~~Manual position-column picker~~ **DONE 2026-07-12 (not yet verified
    live)**: auto/sky/pixel kind select + two column selects on the table tab,
    per-frame override for locate + overlay. Still open: UCD-based detection,
    more name heuristics.
  - **Split view polish**: both image + table toolbar control groups show at
    once (toolbar now wraps); a draggable split divider / vertical stack option;
    split currently pairs a frame's *own* image + table only (not cross-frame).
  - Sky-frame save of ellipse/box is exact only for conformal WCS (like
    astropy's SVD approximation); a sheared WCS drifts — revisit if it bites.
  - ~~**Cross-file catalog→image overlay (user request 2026-07-05)**~~ **DONE
    & verified live 2026-07-05**: an "Overlay ▸ image" button on the table tab
    projects the catalog's RA/Dec onto every other open WCS image frame (marker
    per row). Remaining: overlay a *single* selected catalog row onto another
    frame (per-source, not all); a target-frame picker (today it hits *all*
    other WCS image frames); manual RA/Dec column picker.

## From the crossmatch design discussion (2026-07-13, see docs/CROSSMATCH_PLAN.md)

- **Table export gaps** (writer landed 2026-07-13): ASCII-table sources
  (error cleanly today — re-encode as BINTABLE or copy as TABLE), TNULL/
  TDISP card carry-over (TNULL is now read and written; TDISP isn't
  parsed), VOTable format (CSV done), and a header-provenance card (e.g. HISTORY "exported by Voyager,
  view spec …").

- ~~Match output modes beyond "Best"~~ **done (#10)**: best1/best2/symmetric/
  all × all six join types. Remaining: one-sided joins could drop the empty
  side's columns from the FITS export too (today they're only hidden in the
  view); crossmatching a derived table (export first).
- **Table session edits follow-ups (#2 round 3–4)**: redo (⇧⌘Z); keeping
  edits across app restarts (sidecar file); a crossmatch result showing its
  parents' cleared/typed cells (today the parents' deleted rows and cleared
  positions are respected, but other edited cells show their file values in
  the result); type-to-edit (start typing on a selected cell, Sheets-style —
  skipped because b/g/[/] are app shortcuts); paste that adds rows past the
  end of the table.
- **Persistent sidecar column cache**: extracted sort/coord columns (~8 MB
  each) written to a cache dir keyed by (path, mtime, size) so re-opening a
  multi-GB catalog across sessions skips the cold full-file scan.
- **Expression filters / derived columns** (TOPCAT-style `mag_a - mag_b <
  0.5`): a small expression evaluator over cached columns — the natural
  extension of the column cache, still no SQL engine.

## RGB composites v2 (from #14, shipped 2026-11-23)

- ~~**Mismatched pixel grids**~~ **done (branch rgb-reproject)**: GPU mesh
  warp through both WCSs (src/render/warp.ts). Follow-ups:
  - **Bilinear sampling** toggle for reprojected bands (manual 4-tap in the
    band pass; needs a 1-px tile apron or neighbor-tile fetch to avoid seams).
  - **SIP distortion** support (today SIP-flagged WCSs are refused).
  - **Change the reference grid** of an existing composite (today: dialog only).
  - **PSF matching** (MIRI vs NIRCam halos) — a science step; probably out of scope.
- **Save the composite to a file** (optional): PNG of the current view and/or
  a full-resolution render.
- **Reset to defaults** button (next to ✦ rainbow, separate from it): restore
  the composite's initial state — mode, weights, included bands, trilogy
  sliders, color saturation, simple-mode channels/range/stretch, bias/contrast.
  Rainbow stays "re-spread weights only" so it never clobbers liked sliders.
- Wavelength-proportional rainbow option (hues spaced by log λ, not rank) —
  matters for mixed NIRCam+MIRI sets.
- Per-pixel weight renormalization at coverage edges (CAMPFIRE pipeline
  style) as an option; current shader follows fitsgl (missing band adds 0,
  so edges dim instead of shifting color).

## From the display lock (2026-12-09, branch `match-display`)

- Warn when a Limits lock or match spans images whose `BUNIT` differs
  (limits in data units mean nothing across MJy/sr vs counts).
- DS9's other locks: crosshair, frame, smooth, axes.
- Display lock for RGB composites (per-band stretch across composites).

## From the layout redesign (2026-12-06, branch `layout-redesign`)

- **Columns / Rows inspector panels** from the prototype: show/hide and
  reorder columns, and row selection actions, as dock panels. Skipped for v1
  because TableView already has its own Columns menu and right-click menus;
  revisit once the table pane settles.
- **Drag an extension row onto a pane** (like dragging a tab): "Show here" or
  "New pane". Today a row's click and "+" cover it.
- **Resizable docks and panes**: drag the dock edges and the gaps between
  panes; today the widths are fixed (right dock 292 px, left 272 px) and the
  panes split evenly.
- **Per-pane layout memory**: remember the open panes per session and restore
  them on relaunch (today the app reopens files, one pane).
- **Inspector state per pane**: a panel collapsed for images stays collapsed
  for tables too; maybe remember collapse per pane kind.
- **Menu shortcut hints for bare keys** (B, G, [, ]) are written into the item
  titles because a bare-letter accelerator would fire while typing. Could use
  a custom key-equivalent display if Tauri ever exposes one.
- **Old STATE.md sections** describe the pre-redesign shell; prune them once
  the redesign is verified.

- **`voyager` shell command** (user, 2026-12-11: a follow-up to the
  new-pane open rule). Nothing installs one today. A small shim calling
  `open -a Voyager "$@"` would reuse the running app (the raw binary starts a
  second copy: there's no single-instance handling) and arrive as one batch.
- **Image ▸ Compare** (optional, 2026-12-11): tile the image frames and turn
  on both locks (sky + display) in one step. Left out to see whether two
  lock clicks still bother once panes appear on their own.

## User ideas (add here as they come up)

- ~~**Multi-frame (2026-07-04)**~~ **first cut DONE 2026-07-05**: multiple
  files open, frame bar + chip switching, per-frame view state, tiled grid
  layout, pixel camera-lock, and blink all landed & verified live (see
  STATE.md). One `Viewer` per frame (own WebGL context). Remaining follow-ups:
  - ~~**WCS-locked pan/zoom**~~ **DONE & verified live 2026-07-05**: the Lock
    button cycles none→WCS→pixel; WCS mode aligns by sky (pix→world→pix per
    frame + plate-scale-ratio zoom), pixel fallback for no-WCS frames.
    ~~**WCS-lock direction alignment**~~ **DONE & verified live 2026-07-05**:
    `Lock·wcs` now also *rotates* each frame north-up (view rotation) so pan/
    zoom directions match. Remaining: **opposite-parity WCS-align** — north-up
    alignment rotates but does not *flip*, so two frames of opposite parity
    (one sky-flipped) would be north-up but east on opposite sides → horizontal
    pan still mirrored. Needs a parity flip in the shader/overlay (a sign on the
    x axis) keyed off sign(det CD). Same-parity pairs (the common JWST case)
    are fully aligned.
  - ~~**Zoom center-vs-cursor setting (user request 2026-07-05)**~~ **DONE
    2026-12-03**: Preferences panel (⌘,) → Navigation, persisted in
    `src/prefs.ts`; default stays view-center.
  - **Many-frame scaling** — WKWebView caps ~16 simultaneous WebGL contexts;
    one Viewer/context per frame (lazy-created, `WEBGL_lose_context` on close)
    is fine for a handful. If a user opens many, pool/destroy off-screen
    contexts or switch to a single-context multi-viewport renderer
    (`gl.viewport`+`gl.scissor` per cell) — a bigger Viewer rewrite.
  - Per-frame **blink subset / rate** control, drag-reorder frames, frame
    thumbnails, per-frame independent HDU in a grid cell.
  - Grid + non-image frames: a table/header-only frame shows blank in grid
    (grid is image-focused); fine, but a mixed layout is a possible polish.
- (the user has "many various improvements" to explicate — collect them here)
