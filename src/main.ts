// Voyager's UI shell (layout redesign). The model:
//
//   Frame      one open file or derived product (RGB composite, crossmatch
//              result): one tab. Frame tabs sit across the top or down the
//              left (a preference).
//   ImageView  one image extension of a frame, with its own Viewer (WebGL
//              context), display settings, region layers and markers. Created
//              when first shown; its Viewer may be retired off screen (the
//              WebKit context cap) and rebuilt with the same settings.
//   Pane       shows one extension of one frame: an image, a table, or a
//              header. Panes are opened explicitly (+ / Open All); Layout
//              (Single / Side by side / Stacked / Grid) only arranges them.
//              Clicking a tab or extension shows it in the focused pane.
//
// Around the panes: the tool palette (what the pointer does), the inspector
// docks (panels that follow the focused pane), the bottom dock (layout,
// compare, go to, readout) and the native menu bar (appmenu.ts).

import {
  closeFits,
  exportTable,
  exportTableCsv,
  getBandInfo,
  getHeader,
  getWcs,
  listOpenFiles,
  loadRegionFile,
  onOpenRequest,
  openFits,
  parseCoord,
  pickCsvSavePath,
  pickFitsFiles,
  pickFitsSavePath,
  pickRegionFiles,
  pickRegionSavePath,
  resolveCoord,
  savePixelRegions,
  tableColumns,
  tableColumnsF64,
  takePendingOpens,
  transferRegions,
  xmatchTables,
  type CardValue,
  type DetectedBand,
  type FileSummary,
  type HduInfo,
  type HeaderCard,
  type PixelRegion,
  type ScaleMode,
  type TableCell,
  type TableColumn,
  type XmatchJoin,
  type XmatchMode,
  type XmatchSummary,
} from "./api";
import { AppMenu, type AppMenuHost, type Lock, type PaneLayout } from "./appmenu";
import { DISPLAY_PARTS, DisplayLockControl, describeLocks, toggledAll, type DisplayPart } from "./displaylock";
import { Docks, type PanelDef } from "./docks";
import { FrameTabs, type ExtRow, type FrameTabsHost, type Part, type TabItem } from "./frametabs";
import { icon, iconButton, type IconName } from "./icons";
import { DEC_NAMES, RA_NAMES, X_NAMES, Y_NAMES, findColIndex, projectRows, rowPosition, type PosOverride } from "./positions";
import { getPref, onPrefChange, setChoicePref } from "./prefs";
import { PreferencesPanel } from "./prefspanel";
import { buildRegionPanel, newLayer, renderRegionLayers, type RegionLayer, type RegionPanelHost } from "./regionpanel";
import { RegionProps } from "./regionprops";
import { RegionTools } from "./regiontools";
import { HistogramPanel } from "./render/histogram";
import type { CreatableShape } from "./render/regionlayer";
import { TableView, presetHiddenColumns, tableExportColumns } from "./render/table";
import { MAX_BANDS } from "./render/trilogy";
import { COLORMAPS, STRETCHES, Viewer, type RegionTool, type Stretch } from "./render/viewer";
import { gridMapFor } from "./render/warp";
import { Wcs } from "./render/wcs";
import { compositeDraw, distinctUnits, initialRgbState, moveRgbBand, renderRgbPanel, type RgbState } from "./rgb";

// ---- model ------------------------------------------------------------------

/** What a pane shows, which decides the inspector panels that apply. */
type Kind = "image" | "composite" | "table" | "header";

interface Frame {
  file: FileSummary;
  /** The extension (and part) the frame was last shown on: its tab label,
   *  and what clicking its tab or + shows. */
  hdu: number;
  part: Part;
  /** Image views by HDU, created when first shown. */
  views: Map<number, ImageView>;
  /** RGB composite frame: its bands + display state. Its `file`/`hdu` are
   *  the reference band's (the grid it's drawn on; other bands are
   *  reprojected onto it), so WCS, lock, regions and goto work unchanged.
   *  null = an ordinary file frame. */
  composite: RgbState<Frame> | null;
  /** Band frame folded into this composite: its tab is listed under the
   *  composite's only while that is expanded. Kept open — the composite
   *  reads its pixels through it. */
  hiddenBy: Frame | null;
  /** The image's filter (header, else file name), for its tab name; null
   *  when unrecognized, and for tables, composites and derived frames. */
  band: DetectedBand | null;
}

/** A Viewer's user-visible state, kept across its destroy/rebuild. */
interface SavedView {
  colormap: string;
  stretch: Stretch;
  scaleMode: ScaleMode;
  limits: [number, number];
  bias: number;
  contrast: number;
  camera: { cx: number; cy: number; scale: number };
}

interface ImageView {
  frame: Frame;
  hdu: number;
  /** Holds the Viewer's canvases; moves into whichever pane shows the view. */
  cell: HTMLElement;
  viewer: Viewer | null;
  /** WCS of the image (null = none, or not loaded yet). */
  wcs: Wcs | null;
  /** Region layers (loaded .reg files + drawn layers); the regions
   *  themselves live in the Viewer. */
  regionLayers: RegionLayer[];
  /** Layer new regions are drawn into (null = none yet). */
  activeLayer: number | null;
  /** The catalog (frame + table HDU) whose sources are drawn on this view,
   *  for the marker→row link. */
  sourceFrom: { frame: Frame; tableHdu: number } | null;
  /** Display state saved when the Viewer was retired, reapplied on rebuild. */
  savedView: SavedView | null;
  /** Regions to install (instead of re-reading files) on the next load: a
   *  retired view's edits, copied layers, or band layers carried into a
   *  composite. */
  pendingRegions: PixelRegion[] | null;
  /** When it was last put on screen (retire the stalest first). */
  lastShown: number;
}

interface Pane {
  root: HTMLElement;
  bar: HTMLElement;
  body: HTMLElement;
  frame: Frame;
  hdu: number;
  part: Part;
  /** Table panes: their own TableView (layout memory is shared per table). */
  table: TableView | null;
  tableReady: Promise<void> | null;
  /** Shown at the last render (a table refreshes when it reappears). */
  wasVisible: boolean;
  /** What the head was last built for: an unchanged head isn't rebuilt
   *  (rebuilding on the press that focuses a pane would swallow a click on
   *  its × button). */
  barSig: string;
}

/** The catalog whose sources are drawn on every image (Positions panel). */
interface Overlay {
  frame: Frame;
  hdu: number;
  ra: number[] | null;
  dec: number[] | null;
  xs: number[] | null;
  ys: number[] | null;
  total: number;
}

const frames: Frame[] = [];
const panes: Pane[] = [];
let focus: Pane | null = null;
let layout: PaneLayout = "single";
/** Layout to return to when Blink (which shows one pane at a time) stops. */
let layoutBeforeBlink: PaneLayout | null = null;
/** Camera lock across image views: "wcs" aligns on the sky (north up),
 *  "pixel" mirrors raw pixel cameras, "none" leaves each alone. */
let lockMode: Lock = "none";
/** Display lock: which of scale / limits / colorbar follow the focused
 *  image view onto every other image view (composites excluded). */
let displayLocks = new Set<DisplayPart>();
/** The two copies of the display-lock control (bottom dock, Display panel). */
const displayLockControls: DisplayLockControl[] = [];
let blinkTimer: number | undefined;
/** Pointer tool + draw shape: shared, applied to the focused image. */
let regionTool: RegionTool = "pan";
let createShape: CreatableShape = "circle";
/** View whose readout is pinned (click in Pan), or null. */
let pinnedView: ImageView | null = null;
/** `${path}#${hdu}` the Display panel's histogram shows. */
let histLoadedFor: string | null = null;
let overlay: Overlay | null = null;
/** Manual position columns per table (`${path}#${hdu}`), for row→image
 *  locate, the overlay and find, bypassing the RA/Dec/X/Y name guesses. */
const posOverrides = new Map<string, PosOverride>();
/** Column lists per table (metadata only; tables don't change shape). */
const columnsCache = new Map<string, Promise<TableColumn[]>>();
/** Display names for derived (crossmatch) tables, by their synthetic path. */
const derivedNames = new Map<string, string>();
let viewClock = 0;
let inspectorOn = localStorage.getItem("voyager.inspector") !== "0";

const BLINK_MS = 500;
/** Live Viewers (WebGL contexts) kept for views that aren't on screen;
 *  WebKit caps a page at ~16 contexts. */
const MAX_LIVE_VIEWERS = 10;
/** Most panes one gesture makes (a batch open, or a layout filling itself
 *  from the tabs): a 4×3 grid. Past it, the rest open as tabs only. Kept
 *  under WebKit's ~16 WebGL contexts (MAX_LIVE_VIEWERS never retires a view
 *  that's on screen). */
const OPEN_PANES_MAX = 12;

// ---- small helpers ----------------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function must<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node as T;
}

function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}

function isDerivedPath(path: string): boolean {
  return path.startsWith("voyager-derived://");
}

/** User-facing name for a path (the match name for derived tables). */
function displayName(path: string): string {
  return derivedNames.get(path) ?? basename(path);
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

function kindLabel(hdu: HduInfo): string {
  switch (hdu.kind) {
    case "image":
      return hdu.shape.length === 0 ? "empty" : "image";
    case "bin_table":
      return "table";
    case "ascii_table":
      return "ascii table";
    default:
      return "unknown";
  }
}

function hduDetail(hdu: HduInfo): string {
  if (isTableHdu(hdu)) return `${(hdu.nrows ?? 0).toLocaleString()} rows × ${hdu.ncols ?? 0} cols`;
  if (hdu.shape.length === 0) return "no data";
  return `${hdu.shape.join(" × ")}  (BITPIX ${hdu.bitpix})`;
}

function valueText(v: CardValue | null): string {
  if (v === null) return "";
  switch (v.type) {
    case "Str":
      return v.value;
    case "Logical":
      return v.value ? "T" : "F";
    case "Int":
    case "Float":
      return String(v.value);
    case "Undefined":
      return "";
    case "Raw":
      return v.value;
  }
}

/** An image HDU the viewer can display (2-D or a cube's first plane). */
function isViewableImage(hdu: HduInfo): boolean {
  return hdu.kind === "image" && hdu.shape.length >= 2 && hdu.shape[0] > 0 && hdu.shape[1] > 0 && hdu.data_len > 0;
}

function isTableHdu(hdu: HduInfo): boolean {
  return hdu.kind === "bin_table" || hdu.kind === "ascii_table";
}

function hasData(hdu: HduInfo): boolean {
  return isViewableImage(hdu) || isTableHdu(hdu);
}

/** Typographic minus/dashes → ASCII hyphen-minus (readouts paste into code). */
function asciiMinus(t: string): string {
  return t.replace(/[−‒–—﹣－]/g, "-");
}

function tableKey(path: string, hdu: number): string {
  return `${path}#${hdu}`;
}

function columnsOf(path: string, hdu: number): Promise<TableColumn[]> {
  const key = tableKey(path, hdu);
  let p = columnsCache.get(key);
  if (!p) {
    p = tableColumns(path, hdu);
    columnsCache.set(key, p);
    p.catch(() => columnsCache.delete(key));
  }
  return p;
}

let msgTimer: number | undefined;

/** A message in the bottom dock (replaces the last; fades after a while). */
function say(text: string, error = false): void {
  const m = ui.msg;
  m.textContent = text;
  m.title = text;
  m.classList.toggle("error", error);
  clearTimeout(msgTimer);
  msgTimer = window.setTimeout(() => {
    if (m.textContent === text) m.textContent = "";
  }, error ? 30000 : 12000);
}

/** A "Loading …" overlay on a pane's content until the returned function is
 *  called. It fades in after a short delay (CSS), so fast loads don't
 *  flicker. */
function busy(host: HTMLElement, label: string): () => void {
  const o = el("div", "busy");
  o.append(el("span", "spinner"), el("span", "", label));
  host.append(o);
  return () => o.remove();
}

// ---- names, labels, kinds ---------------------------------------------------

/** Tab / pane name: "RGB (F115W+F277W+F444W)" for a composite; an image's
 *  filter ("F444W") when it has one and the Tab names pref is "filter",
 *  with its file name added when another open file has the same filter. */
function frameName(f: Frame): string {
  if (f.composite) return `RGB (${f.composite.bands.map((b) => b.label).join("+")})`;
  const file = displayName(f.file.path);
  const filt = f.band?.filter;
  if (!filt || getPref("tabNames") !== "filter") return file;
  const twin = frames.some((g) => g !== f && !g.composite && g.band?.filter === filt);
  return twin ? `${filt} · ${file.replace(/\.fits?(\.gz|\.fz)?$/i, "")}` : filt;
}

/** Short extension name: "SCI", "PRIMARY", "HDU 3", "composite", "result". */
function extLabel(f: Frame, hdu: number): string {
  if (f.composite) return "composite";
  if (isDerivedPath(f.file.path)) return "result";
  const h = f.file.hdus[hdu];
  if (!h) return `HDU ${hdu}`;
  return h.name || (h.index === 0 ? "PRIMARY" : `HDU ${h.index}`);
}

function partLabel(f: Frame, hdu: number, part: Part): string {
  return extLabel(f, hdu) + (part === "header" ? " · header" : "");
}

function frameTip(f: Frame): string {
  const c = f.composite;
  if (c) {
    const n = c.bands.filter((b) => b.include).length;
    return (
      `RGB composite (${c.mode === "trilogy" ? `trilogy, ${n} of ${c.bands.length} bands mixed` : "3-color"}), ${c.nx}×${c.ny}\n` +
      c.bands.map((b) => `${b.label}: ${b.path}`).join("\n")
    );
  }
  if (isDerivedPath(f.file.path)) {
    const rows = f.file.hdus[0]?.nrows ?? 0;
    return `${displayName(f.file.path)}: crossmatch result, ${rows.toLocaleString()} rows (in memory; File ▸ Export to save)`;
  }
  const n = f.file.hdus.length;
  return `${f.file.path}\n${formatBytes(f.file.size)} · ${n} HDU${n === 1 ? "" : "s"} · opened in ${f.file.open_ms.toFixed(1)} ms`;
}

function kindOf(f: Frame, hdu: number, part: Part): Kind {
  if (f.composite) return "composite";
  if (part === "header") return "header";
  const h = f.file.hdus[hdu];
  if (h && isViewableImage(h)) return "image";
  if (h && isTableHdu(h)) return "table";
  return "header";
}

function paneKind(p: Pane): Kind {
  return kindOf(p.frame, p.hdu, p.part);
}

function kindIcon(f: Frame, kind: Kind): IconName {
  if (kind === "composite") return "rgb";
  if (kind === "table" && isDerivedPath(f.file.path)) return "xmatch";
  return kind === "header" ? "header" : kind;
}

/** Normalize what to show: a composite has one view and no header; an HDU
 *  without data shows its header. */
function normalize(f: Frame, hdu: number, part: Part): { hdu: number; part: Part } {
  if (f.composite) return { hdu: f.hdu, part: "data" };
  const h = f.file.hdus[hdu];
  if (!h) return { hdu: f.hdu, part: f.part };
  return { hdu, part: part === "data" && !hasData(h) ? "header" : part };
}

/** A frame's image HDU to link to: its current one if an image, else the
 *  file's first viewable image. */
function defaultImageHdu(f: Frame): number | null {
  if (f.composite) return f.hdu;
  const cur = f.file.hdus[f.hdu];
  if (cur && isViewableImage(cur)) return f.hdu;
  return f.file.hdus.find(isViewableImage)?.index ?? null;
}

// ---- image views ------------------------------------------------------------

function viewFor(f: Frame, hdu: number): ImageView {
  let v = f.views.get(hdu);
  if (!v) {
    v = {
      frame: f,
      hdu,
      cell: el("div", "view-cell"),
      viewer: null,
      wcs: null,
      regionLayers: [],
      activeLayer: null,
      sourceFrom: null,
      savedView: null,
      pendingRegions: null,
      lastShown: 0,
    };
    f.views.set(hdu, v);
  }
  return v;
}

/** The image view a pane shows, or null for tables and headers. */
function paneView(p: Pane): ImageView | null {
  const k = paneKind(p);
  return k === "image" || k === "composite" ? viewFor(p.frame, p.hdu) : null;
}

function focusView(): ImageView | null {
  return focus ? paneView(focus) : null;
}

function allViews(): ImageView[] {
  return frames.flatMap((f) => [...f.views.values()]);
}

function liveViews(): ImageView[] {
  return allViews().filter((v) => v.viewer !== null);
}

function visiblePanes(): Pane[] {
  if (layout === "single") return focus ? [focus] : [];
  return panes;
}

function viewName(v: ImageView): string {
  return `${frameName(v.frame)} · ${extLabel(v.frame, v.hdu)}`;
}

/** Loads in flight, so a second ensureViewer waits for the first. */
const pendingLoads = new Map<ImageView, Promise<void>>();

/** Create the view's Viewer (and load its image) if it has none. */
function ensureViewer(view: ImageView): Promise<void> {
  if (view.viewer) return pendingLoads.get(view) ?? Promise.resolve();
  view.viewer = makeViewer(view);
  // Nothing draws until the display limits (zscale) are in: say so.
  const done = busy(view.cell, `Loading ${viewName(view)}…`);
  const p = loadViewImage(view)
    .catch((err: unknown) => say(`couldn't show ${viewName(view)}: ${String(err)}`, true))
    .finally(() => {
      done();
      pendingLoads.delete(view);
    });
  pendingLoads.set(view, p);
  return p;
}

/** Destroy a view's Viewer, keeping its display settings and regions
 *  (unsaved edits too) for when it's rebuilt. */
function retireViewer(view: ImageView): void {
  const v = view.viewer;
  if (!v) return;
  const cb = v.getContrastBias();
  view.savedView = {
    colormap: v.getColormap(),
    stretch: v.getStretch(),
    scaleMode: v.getScaleMode(),
    limits: v.getLimits(),
    bias: cb.bias,
    contrast: cb.contrast,
    camera: v.getCamera(),
  };
  view.pendingRegions = structuredClone(v.getRegions());
  if (pinnedView === view) setPinned(null);
  v.destroy();
  view.viewer = null;
}

/** Keep the live WebGL contexts under the cap: retire the views off screen
 *  that were shown least recently. */
function enforceViewerBudget(): void {
  const live = liveViews();
  if (live.length <= MAX_LIVE_VIEWERS) return;
  const onScreen = new Set(visiblePanes().map(paneView));
  const spare = live.filter((v) => !onScreen.has(v)).sort((a, b) => a.lastShown - b.lastShown);
  let n = live.length;
  for (const v of spare) {
    if (n <= MAX_LIVE_VIEWERS) break;
    retireViewer(v);
    n--;
  }
}

/** Reapply a retired Viewer's settings once its image has loaded (zscale has
 *  run by then, so the saved limits win). */
async function restoreSavedView(view: ImageView): Promise<void> {
  const v = view.viewer;
  const sv = view.savedView;
  if (!v || !sv || view.frame.composite) return;
  view.savedView = null;
  v.setColormap(sv.colormap);
  v.setStretch(sv.stretch);
  if (sv.scaleMode !== v.getScaleMode()) await v.applyScaleMode(sv.scaleMode);
  v.setLimits(sv.limits[0], sv.limits[1]);
  v.setContrastBias(sv.bias, sv.contrast);
  if (lockMode === "none") v.setCamera(sv.camera.cx, sv.camera.cy, sv.camera.scale);
  if (view === focusView()) syncDisplay();
}

function setPinned(view: ImageView | null): void {
  pinnedView = view;
  ui.readout.classList.toggle("pinned", view !== null);
  ui.readout.title = view ? "Pinned readout: select to copy; Esc releases it" : "";
}

/** The Viewer callbacks close over their view. The readout follows whichever
 *  view the pointer is over; panel-driving callbacks act for the focused one
 *  (a press on a pane focuses it first). */
function makeViewer(view: ImageView): Viewer {
  return new Viewer(view.cell, {
    onReadout: (info) => {
      // A pinned readout belongs to its view: hovering others doesn't move it.
      if (pinnedView && view !== pinnedView) return;
      ui.readout.textContent = asciiMinus(
        info.x === null ? "" : `x ${info.x}  y ${info.y}  ${info.value}${info.sky ? `  ${info.sky}` : ""}`,
      );
    },
    onPin: (pinned) => {
      if (!pinned && pinnedView !== view) return;
      if (pinned && pinnedView && pinnedView !== view) pinnedView.viewer?.escape();
      setPinned(pinned ? view : null);
    },
    onLimits: (lo, hi) => {
      if (view !== focusView()) return;
      showLimits(lo, hi);
      hist.setLimits(lo, hi);
      mirrorDisplay(view, "limits");
    },
    onContrastBias: (bias, contrast) => {
      if (view !== focusView()) return;
      showContrastBias(bias, contrast);
      mirrorDisplay(view, "colorbar");
    },
    onRegionPick: (desc) => {
      if (view !== focusView()) return;
      ui.regionInfo.textContent = desc ?? "";
      if (docks.isShown("selection")) regionProps.sync();
      syncTools();
    },
    onRegionsChanged: () => {
      if (view === focusView()) renderRegionPanel();
    },
    drawLayer: () => drawLayerFor(view),
    onCameraChange: (cx, cy, scale) => mirrorCameraFrom(view, cx, cy, scale),
    onSourcePick: (row) => void locateSourceRow(view, row),
  });
}

/** Load a view's image (or composite) into its Viewer, then its WCS,
 *  regions, saved settings, catalog markers and the shared lock camera. */
async function loadViewImage(view: ImageView): Promise<void> {
  const v = view.viewer;
  if (!v) return;
  const { frame, hdu } = view;
  v.setTool(view === focusView() ? regionTool : "pan");
  v.setCreateShape(createShape);
  if (frame.composite) {
    const c = frame.composite;
    const { sources, display } = compositeDraw(c);
    v.setComposite(sources, { path: frame.file.path, hdu, nx: c.nx, ny: c.ny, wcs: c.wcs });
    v.setCompositeDisplay(display);
  } else {
    const info = frame.file.hdus[hdu];
    await v.setImage(frame.file.path, hdu, info.shape[0], info.shape[1]);
  }
  if (view.viewer !== v) return; // retired while loading
  await loadViewWcs(view);
  await applyRegionsFor(view);
  await restoreSavedView(view);
  applyOverlayTo(view);
  // Under lock, a newly shown view adopts the shared camera (and north-up
  // rotation; setImage reset rotation to 0).
  if (lockMode !== "none") {
    const fv = focusView();
    const ref = fv && fv !== view && fv.viewer ? fv : liveViews().find((o) => o !== view);
    if (ref?.viewer) {
      const c = ref.viewer.getCamera();
      applyLockedCamera(ref, view, c.cx, c.cy, c.scale);
    } else {
      v.setRotation(alignRotation(view));
    }
  }
  // Under a display lock, it adopts the locked parts of the look too.
  if (displayLocks.size > 0) {
    const ref = displayRef(view);
    if (ref) await applyDisplay(ref, view, displayLocks, false);
  }
  if (view === focusView()) {
    syncDisplay();
    syncTools();
  }
}

async function loadViewWcs(view: ImageView): Promise<void> {
  view.wcs = null;
  try {
    const params = await getWcs(view.frame.file.path, view.hdu);
    if (params) view.wcs = new Wcs(params);
  } catch {
    // No WCS is normal; lock and overlays fall back to pixels.
  }
}

// ---- camera lock ------------------------------------------------------------

/** Broadcast one view's camera to every other live view under the lock.
 *  setCamera doesn't re-emit onCameraChange, so this doesn't recurse. */
function mirrorCameraFrom(src: ImageView, cx: number, cy: number, scale: number): void {
  if (lockMode === "none") return;
  for (const v of liveViews()) if (v !== src) applyLockedCamera(src, v, cx, cy, scale);
}

/** Map a source camera onto `dst`. Under "wcs" lock with a WCS on both, align
 *  on the sky (center pixel → world → dst pixel, zoom by plate-scale ratio);
 *  otherwise (or off dst's sky) mirror raw pixels. */
function applyLockedCamera(src: ImageView, dst: ImageView, cx: number, cy: number, scale: number): void {
  if (!dst.viewer) return;
  dst.viewer.setRotation(alignRotation(dst));
  if (lockMode === "wcs" && src.wcs && dst.wcs) {
    const [ra, dec] = src.wcs.pixToWorld(cx, cy);
    const p = dst.wcs.worldToPix(ra, dec);
    if (p) {
      dst.viewer.setCamera(p[0], p[1], (scale * dst.wcs.pixScale()) / src.wcs.pixScale());
      return;
    }
  }
  dst.viewer.setCamera(cx, cy, scale);
}

/** Rotation that renders a view north-up (wcs lock only), so every view
 *  shares one sky orientation. */
function alignRotation(view: ImageView): number {
  if (lockMode !== "wcs" || !view.wcs || !view.viewer) return 0;
  const c = view.viewer.getCamera();
  return northUpRotation(view.wcs, c.cx, c.cy);
}

/** Angle to rotate the image so +Dec points up, at the view-center pixel. */
function northUpRotation(wcs: Wcs, cx: number, cy: number): number {
  const [ra, dec] = wcs.pixToWorld(cx, cy);
  const north = wcs.worldToPix(ra, dec + 1 / 3600);
  if (!north) return 0;
  const nx = north[0] - cx;
  const ny = north[1] - cy;
  if (nx === 0 && ny === 0) return 0;
  // Image y is up; the shader rotates CCW: bring atan2(ny, nx) to 90°.
  return Math.PI / 2 - Math.atan2(ny, nx);
}

/** A pane switched images: the new one looks at the same place (same sky
 *  through the WCS, else the same pixels when the grids match). */
function carryCamera(src: ImageView, cam: { cx: number; cy: number; scale: number }, dst: ImageView): void {
  const v = dst.viewer;
  if (!v || lockMode !== "none") return;
  if (src.wcs && dst.wcs) {
    const [ra, dec] = src.wcs.pixToWorld(cam.cx, cam.cy);
    const p = dst.wcs.worldToPix(ra, dec);
    if (p) v.setCamera(p[0], p[1], (cam.scale * dst.wcs.pixScale()) / src.wcs.pixScale());
    return;
  }
  const a = src.frame.file.hdus[src.hdu];
  const b = dst.frame.file.hdus[dst.hdu];
  if (a && b && a.shape[0] === b.shape[0] && a.shape[1] === b.shape[1]) v.setCamera(cam.cx, cam.cy, cam.scale);
}

function setLock(mode: Lock): void {
  lockMode = mode;
  const fv = focusView();
  if (mode !== "none" && fv?.viewer) {
    // Orient the focused view (north-up under wcs), then broadcast.
    fv.viewer.setRotation(alignRotation(fv));
    const c = fv.viewer.getCamera();
    mirrorCameraFrom(fv, c.cx, c.cy, c.scale);
  } else {
    for (const v of liveViews()) v.viewer?.setRotation(0);
  }
  syncDock();
  syncMenu();
}

function cycleLock(): void {
  setLock(lockMode === "none" ? "wcs" : lockMode === "wcs" ? "pixel" : "none");
  say(
    lockMode === "none"
      ? "Lock off: image panes pan and zoom on their own"
      : `Lock ${lockMode === "wcs" ? "sky (WCS, north up)" : "pixel"}: image panes pan and zoom together`,
  );
}

// ---- display lock -------------------------------------------------------------

/** Image views the display lock and Match act on (composites have their own
 *  per-band display). */
function displayViews(): ImageView[] {
  return liveViews().filter((v) => !v.frame.composite);
}

/** The view a newly loaded `view` copies its look from: the focused image
 *  view, else any other live one. */
function displayRef(view: ImageView): ImageView | null {
  const fv = focusView();
  if (fv && fv !== view && fv.viewer && !fv.frame.composite) return fv;
  return displayViews().find((o) => o !== view) ?? null;
}

/** Copy `parts` of src's look onto dst. `rescale` re-runs the scale mode on
 *  dst even when it already matches (Match and turning a lock on reset dst
 *  to the mode, as DS9 does); a stretch change under lock leaves dst's own
 *  limits alone. With Limits copied too, dst only records the mode. */
async function applyDisplay(src: ImageView, dst: ImageView, parts: ReadonlySet<DisplayPart>, rescale: boolean): Promise<void> {
  const s = src.viewer;
  const d = dst.viewer;
  if (!s || !d || src === dst || dst.frame.composite || src.frame.composite) return;
  if (parts.has("colorbar")) {
    // Skip the LUT upload when unchanged (a contrast drag sends this per move).
    if (d.getColormap() !== s.getColormap()) d.setColormap(s.getColormap());
    const cb = s.getContrastBias();
    d.setContrastBias(cb.bias, cb.contrast);
  }
  if (parts.has("scale")) {
    d.setStretch(s.getStretch());
    const mode = s.getScaleMode();
    if (parts.has("limits")) d.setScaleMode(mode);
    else if (rescale || mode !== d.getScaleMode()) await d.applyScaleMode(mode);
  }
  // Read src's limits now, after any await: they may have moved meanwhile.
  if (parts.has("limits") && dst.viewer === d && src.viewer === s) d.setLimits(...s.getLimits());
}

/** The focused view changed one part of its look: copy it to every other
 *  image view if that part is locked. Only the focused, settled view
 *  broadcasts — a view's own load (initial zscale, restored settings) and
 *  the copies themselves never do, so nothing ping-pongs. */
function mirrorDisplay(src: ImageView, part: DisplayPart, rescale = false): void {
  if (!displayLocks.has(part) || src !== focusView() || src.frame.composite || pendingLoads.has(src)) return;
  const only = keepLockedLimits(new Set<DisplayPart>([part]));
  for (const v of displayViews()) if (v !== src) void applyDisplay(src, v, only, rescale);
}

/** Copying Scale under a Limits lock would rescale each view to its own
 *  limits and break that lock: carry the limits along instead (dst then only
 *  records the mode). */
function keepLockedLimits(parts: Set<DisplayPart>): Set<DisplayPart> {
  if (parts.has("scale") && displayLocks.has("limits")) parts.add("limits");
  return parts;
}

function setDisplayLocks(next: Set<DisplayPart>): void {
  const added = new Set([...next].filter((p) => !displayLocks.has(p)));
  displayLocks = next;
  // Newly locked parts take the focused view's look straight away.
  const fv = focusView();
  if (added.size > 0 && fv?.viewer && !fv.frame.composite) {
    const parts = keepLockedLimits(new Set(added));
    for (const v of displayViews()) if (v !== fv) void applyDisplay(fv, v, parts, true);
  }
  say(
    next.size === 0
      ? "Display lock off: image panes keep their own scale, limits and colorbar"
      : `Display lock: ${describeLocks(next)} follow the focused image pane`,
  );
  syncDock();
  syncMenu();
}

/** A display-lock control (dock or Display panel header); syncDock keeps
 *  every copy current. */
function makeDisplayLock(size: "sm" | "xs"): DisplayLockControl {
  const c = new DisplayLockControl(
    {
      toggleAll: () => setDisplayLocks(toggledAll(displayLocks)),
      setPart: (part, on) => toggleDisplayLockPart(part, on),
    },
    { size },
  );
  displayLockControls.push(c);
  return c;
}

function toggleDisplayLockPart(part: DisplayPart, on: boolean): void {
  const next = new Set(displayLocks);
  if (on) next.add(part);
  else next.delete(part);
  setDisplayLocks(next);
}

/** One-shot Match: copy `parts` of the focused view's look to every other
 *  image view, without locking. */
function matchDisplay(parts: readonly DisplayPart[]): void {
  const fv = focusView();
  if (!fv?.viewer || fv.frame.composite) return;
  const set = new Set(parts);
  const others = displayViews().filter((v) => v !== fv);
  const apply = keepLockedLimits(new Set(set));
  for (const v of others) void applyDisplay(fv, v, apply, true);
  say(`Matched ${describeLocks(set)} on ${others.length} other image ${others.length === 1 ? "view" : "views"}`);
}

// ---- regions (per image view) -----------------------------------------------

/** Visibility of a view's layers, for its viewer. */
function layerStyleOf(view: ImageView): { hidden: Set<number> } {
  return { hidden: new Set(view.regionLayers.filter((l) => !l.visible).map((l) => l.id)) };
}

/** (Re)load a view's file layers against its image (sky regions resolve
 *  through its WCS), or install pending regions as they are. */
async function applyRegionsFor(view: ImageView): Promise<void> {
  const v = view.viewer;
  if (!v) return;
  const pending = view.pendingRegions;
  if (pending) {
    view.pendingRegions = null;
    v.setRegions(pending.length > 0 || view.regionLayers.length > 0 ? pending : null);
  } else {
    const all: PixelRegion[] = [];
    for (const layer of view.regionLayers) {
      if (!layer.path) continue;
      try {
        const result = await loadRegionFile(view.frame.file.path, view.hdu, layer.path);
        layer.warnings = result.warnings;
        for (const r of result.regions) all.push({ ...r, layer: layer.id });
      } catch (err) {
        layer.warnings = [String(err)];
      }
    }
    v.setRegions(all.length > 0 || view.regionLayers.length > 0 ? all : null);
  }
  v.setLayerStyle(layerStyleOf(view));
  if (view === focusView()) renderRegionPanel();
}

/** Load .reg files as new layers on a view (each appended). */
async function loadRegionLayers(view: ImageView, paths: string[]): Promise<void> {
  if (!view.viewer || paths.length === 0) return;
  const msgs: string[] = [];
  for (const path of paths) {
    try {
      const result = await loadRegionFile(view.frame.file.path, view.hdu, path);
      const layer = newLayer(basename(path), path);
      layer.warnings = result.warnings;
      view.regionLayers.push(layer);
      view.viewer.addRegions(result.regions.map((r) => ({ ...r, layer: layer.id })));
      if (view.activeLayer === null) view.activeLayer = layer.id;
      const nw = result.warnings.length;
      msgs.push(`${layer.name}: ${result.regions.length}${nw > 0 ? ` (${nw} warning${nw === 1 ? "" : "s"})` : ""}`);
      if (nw > 0) console.warn(`region warnings (${path}):`, result.warnings);
    } catch (err) {
      msgs.push(`${basename(path)}: ${String(err)}`);
    }
  }
  view.viewer.setLayerStyle(layerStyleOf(view));
  say(`regions: ${msgs.join(" · ")}`);
  if (docks.isHidden("regions")) docks.setHidden("regions", false);
  if (view === focusView()) renderRegionPanel();
}

async function loadRegionsViaDialog(): Promise<void> {
  const view = focusView();
  if (!view?.viewer) {
    say("Focus an image pane to load regions onto it");
    return;
  }
  await loadRegionLayers(view, await pickRegionFiles());
}

/** The layer a new region goes into: the active layer (re-shown if hidden),
 *  else a new "untitled" one. The viewer asks at the start of a draw. */
function drawLayerFor(view: ImageView): number {
  let layer = view.regionLayers.find((l) => l.id === view.activeLayer);
  if (!layer) {
    layer = newLayer(`untitled ${view.regionLayers.filter((l) => !l.path).length + 1}`, null);
    view.regionLayers.push(layer);
    view.activeLayer = layer.id;
  }
  if (!layer.visible) {
    layer.visible = true;
    view.viewer?.setLayerStyle(layerStyleOf(view));
  }
  if (view === focusView()) renderRegionPanel();
  return layer.id;
}

/** Save one layer as a .reg (image or sky frame); the layer then points at
 *  the saved file. */
async function saveRegionLayer(view: ImageView, id: number): Promise<void> {
  const layer = view.regionLayers.find((l) => l.id === id);
  if (!layer || !view.viewer) return;
  const regions = view.viewer.layerRegions(id).map(({ layer: _l, ...r }) => r as PixelRegion);
  if (regions.length === 0) {
    say(`layer ${layer.name} has no regions to save`);
    return;
  }
  const out = await pickRegionSavePath(layer.path ?? `${layer.name.replace(/\s+/g, "_")}.reg`);
  if (!out) return;
  try {
    const frameSel = ui.regionSaveFrame.value === "sky" ? "sky" : "image";
    const result = await savePixelRegions(view.frame.file.path, view.hdu, regions, frameSel, out);
    layer.path = out;
    layer.name = basename(out);
    say(
      result.warnings.length > 0
        ? `saved ${result.count} regions (${result.warnings.length} warned; see the console)`
        : `saved ${result.count} region${result.count === 1 ? "" : "s"} to ${out}`,
    );
    if (result.warnings.length > 0) console.warn("region save warnings:", result.warnings);
    renderRegionPanel();
  } catch (err) {
    say(`region save failed: ${String(err)}`, true);
  }
}

/** Save the focused view's active layer (File ▸ Save Region Layer, ⌘S). */
function saveActiveLayer(): void {
  const view = focusView();
  if (!view) return;
  const id = view.activeLayer ?? view.regionLayers[view.regionLayers.length - 1]?.id;
  if (id === undefined) {
    say("no region layer to save on this image");
    return;
  }
  void saveRegionLayer(view, id);
}

/** Copy one layer onto other image views as new layers (same name, unsaved),
 *  matched on the sky when both have a WCS, else pixel for pixel. A target
 *  without a live Viewer gets it when shown. */
async function copyRegionLayer(src: ImageView, id: number, targets: ImageView[]): Promise<void> {
  const layer = src.regionLayers.find((l) => l.id === id);
  if (!layer || !src.viewer) return;
  const regions = src.viewer.layerRegions(id).map(({ layer: _l, ...r }) => r as PixelRegion);
  if (regions.length === 0) {
    say(`layer ${layer.name} has no regions to copy`);
    return;
  }
  const msgs: string[] = [];
  for (const t of targets) {
    try {
      const res = await transferRegions(src.frame.file.path, src.hdu, t.frame.file.path, t.hdu, regions);
      const copy = newLayer(layer.name, null);
      copy.warnings = res.warnings;
      t.regionLayers.push(copy);
      if (t.activeLayer === null) t.activeLayer = copy.id;
      const tagged = res.regions.map((r) => ({ ...r, layer: copy.id }));
      if (t.viewer) {
        t.viewer.addRegions(tagged);
        t.viewer.setLayerStyle(layerStyleOf(t));
      } else {
        t.pendingRegions = [...(t.pendingRegions ?? []), ...tagged];
      }
      msgs.push(
        `${viewName(t)}: ${res.regions.length}${res.sky ? "" : " (pixel copy, no WCS)"}` +
          (res.warnings.length > 0 ? ` (${res.warnings.length} skipped)` : ""),
      );
    } catch (err) {
      msgs.push(`${viewName(t)}: ${String(err)}`);
    }
  }
  say(`copied ${layer.name} → ${msgs.join(" · ")}`);
}

/** Views offered by a layer's Copy to… menu, in the order last listed. */
let copyTargetList: ImageView[] = [];

const regionHost: RegionPanelHost = {
  counts: () => focusView()?.viewer?.layerCounts() ?? new Map(),
  colors: () => focusView()?.viewer?.layerColors() ?? new Map(),
  toggleVisible: (id) => {
    const v = focusView();
    const l = v?.regionLayers.find((x) => x.id === id);
    if (!v || !l) return;
    l.visible = !l.visible;
    v.viewer?.setLayerStyle(layerStyleOf(v));
    renderRegionPanel();
  },
  setActive: (id) => {
    const v = focusView();
    if (!v) return;
    v.activeLayer = id;
    renderRegionPanel();
  },
  setColor: (id, color, session) => {
    // Each region's own color (undoable, saved with the layer). No re-render:
    // it would detach the open picker.
    const viewer = focusView()?.viewer;
    viewer?.editRegions(viewer.layerIndices(id), (r) => {
      r.color = color;
    }, `layer-color-${id}-${session}`);
  },
  save: (id) => {
    const v = focusView();
    if (v) void saveRegionLayer(v, id);
  },
  copyTargets: () => {
    const src = focusView();
    const out: ImageView[] = [];
    const add = (v: ImageView): void => {
      if (v !== src && !out.includes(v)) out.push(v);
    };
    for (const p of panes) {
      const v = paneView(p);
      if (v) add(v);
    }
    for (const f of frames) {
      if (isDerivedPath(f.file.path)) continue;
      const h = defaultImageHdu(f);
      if (h !== null) add(viewFor(f, h));
    }
    copyTargetList = out;
    return out.map((v, i) => ({ key: i, name: viewName(v) }));
  },
  copyTo: (id, keys) => {
    const v = focusView();
    if (!v) return;
    const targets = keys.map((k) => copyTargetList[k]).filter((t): t is ImageView => t !== undefined);
    void copyRegionLayer(v, id, targets);
  },
  close: (id) => {
    const v = focusView();
    if (!v) return;
    v.regionLayers = v.regionLayers.filter((l) => l.id !== id);
    if (v.activeLayer === id) v.activeLayer = v.regionLayers[v.regionLayers.length - 1]?.id ?? null;
    v.viewer?.removeLayer(id);
    renderRegionPanel();
  },
  load: () => void loadRegionsViaDialog(),
  newLayer: () => newRegionLayer(),
  showAll: (visible) => {
    const v = focusView();
    if (!v) return;
    for (const l of v.regionLayers) l.visible = visible;
    v.viewer?.setLayerStyle(layerStyleOf(v));
    renderRegionPanel();
  },
};

function newRegionLayer(): void {
  const v = focusView();
  if (!v) return;
  const layer = newLayer(`untitled ${v.regionLayers.filter((l) => !l.path).length + 1}`, null);
  v.regionLayers.push(layer);
  v.activeLayer = layer.id;
  renderRegionPanel();
}

/** Refresh the Regions + Selected region panels and the tool palette. */
function renderRegionPanel(): void {
  syncTools();
  renderRegionLayerList();
  if (docks.isShown("selection")) regionProps.sync();
}

function renderRegionLayerList(): void {
  if (!docks.isShown("regions")) return;
  const v = focusView();
  renderRegionLayers(ui.regionBody, v?.regionLayers ?? [], v?.activeLayer ?? null, regionHost);
}

// ---- panes ------------------------------------------------------------------

function createPane(f: Frame, hdu: number, part: Part): Pane {
  const root = el("section", "pane");
  const bar = el("div", "pane-head");
  const body = el("div", "pane-body");
  root.append(bar, body);
  const pane: Pane = { root, bar, body, frame: f, hdu, part, table: null, tableReady: null, wasVisible: false, barSig: "" };
  // A press anywhere in a pane focuses it before the press acts (the
  // viewer's callbacks then see it as focused).
  root.addEventListener(
    "pointerdown",
    () => {
      if (focus !== pane) setFocus(pane);
    },
    true,
  );
  f.hdu = hdu;
  f.part = part;
  fillPane(pane);
  return pane;
}

/** Build a pane's body for what it shows. */
function fillPane(pane: Pane): void {
  pane.table?.destroy();
  pane.table = null;
  pane.tableReady = null;
  const kind = paneKind(pane);
  if (kind === "image" || kind === "composite") {
    const v = viewFor(pane.frame, pane.hdu);
    pane.body.replaceChildren(v.cell);
    v.lastShown = ++viewClock;
  } else if (kind === "table") {
    pane.body.replaceChildren();
    const t = new TableView(pane.body, (cells, columns) => void locateRow(pane, cells, columns));
    pane.table = t;
    const done = busy(pane.body, `Loading ${frameName(pane.frame)} · ${extLabel(pane.frame, pane.hdu)}…`);
    pane.tableReady = t.load(pane.frame.file.path, pane.hdu).finally(done);
  } else {
    buildHeaderPane(pane);
  }
}

/** A header pane: the cards, with a filter. */
function buildHeaderPane(pane: Pane): void {
  const { frame, hdu } = pane;
  const bar = el("div", "pane-bar");
  const filter = el("input", "field");
  filter.type = "search";
  filter.placeholder = "Filter cards";
  filter.setAttribute("aria-label", "Filter header cards");
  const count = el("span", "dim small");
  bar.append(filter, count);
  const table = el("table", "cards");
  const thead = el("thead");
  const hr = el("tr");
  hr.append(el("th", "", "Keyword"), el("th", "", "Value"), el("th", "", "Comment"));
  thead.append(hr);
  const tbody = el("tbody");
  table.append(thead, tbody);
  const scroll = el("div", "header-scroll");
  scroll.append(table);
  pane.body.replaceChildren(bar, scroll);
  let cards: HeaderCard[] = [];
  const render = (): void => {
    const needle = filter.value.toLowerCase();
    tbody.replaceChildren();
    let shown = 0;
    for (const card of cards) {
      const value = valueText(card.value);
      if (
        needle &&
        !card.key.toLowerCase().includes(needle) &&
        !value.toLowerCase().includes(needle) &&
        !(card.comment ?? "").toLowerCase().includes(needle)
      ) {
        continue;
      }
      shown++;
      const tr = el("tr");
      tr.append(el("td", "card-key", card.key), el("td", "card-value", value), el("td", "card-comment", card.comment ?? ""));
      tbody.append(tr);
    }
    count.textContent = `${shown} of ${cards.length} cards`;
  };
  filter.addEventListener("input", render);
  const done = busy(pane.body, "Loading header…");
  getHeader(frame.file.path, hdu)
    .finally(done)
    .then((c) => {
      if (pane.frame !== frame || pane.hdu !== hdu || pane.part !== "header") return;
      cards = c;
      render();
    })
    .catch((err: unknown) => {
      count.textContent = `couldn't read the header: ${String(err)}`;
    });
}

/** Show something else in an existing pane. An image replacing an image
 *  the user has panned or zoomed keeps looking at the same place (else it
 *  starts fitted, like a fresh open). */
function setPaneContent(pane: Pane, f: Frame, hdu: number, part: Part): void {
  const prev = paneView(pane);
  const cam = prev?.viewer?.isNavigated() ? prev.viewer.getCamera() : null;
  pane.frame = f;
  pane.hdu = hdu;
  pane.part = part;
  f.hdu = hdu;
  f.part = part;
  fillPane(pane);
  const next = paneView(pane);
  if (prev && cam && next && next !== prev) {
    void ensureViewer(next).then(() => carryCamera(prev, cam, next));
  }
}

function setFocus(p: Pane): void {
  if (focus === p) return;
  focus = p;
  const fv = focusView();
  // Only the focused image is editable.
  for (const v of liveViews()) v.viewer?.setTool(v === fv ? regionTool : "pan");
  ui.regionInfo.textContent = "";
  renderAll();
}

/** Show (frame, hdu, part) in the focused pane, a new pane, or a given
 *  pane. Each thing shows in one pane at most: if it's already open, that
 *  pane takes focus instead. */
function show(f: Frame, hdu: number, part: Part, where: "focus" | "new" | Pane, at?: number): void {
  const n = normalize(f, hdu, part);
  tabs.hidePopover();
  if (where !== "focus") stopBlink(true);
  const existing = panes.find((p) => p.frame === f && p.hdu === n.hdu && p.part === n.part);
  if (existing) {
    if (where !== "focus" && where !== existing) {
      say(`${frameName(f)} · ${partLabel(f, n.hdu, n.part)} is already in pane ${panes.indexOf(existing) + 1}`);
    }
    setFocus(existing);
    renderAll();
    return;
  }
  if (where === "new" || panes.length === 0 || !focus) {
    const p = createPane(f, n.hdu, n.part);
    panes.splice(Math.min(at ?? panes.length, panes.length), 0, p);
    focus = p;
    if (layout === "single" && panes.length === 2) layout = "side";
  } else {
    const target = where === "focus" ? focus : where;
    setPaneContent(target, f, n.hdu, n.part);
    focus = target;
  }
  const fv = focusView();
  for (const v of liveViews()) v.viewer?.setTool(v === fv ? regionTool : "pan");
  renderAll();
}

/** Open every extension of a file that has data, each in its own pane. */
function openAll(f: Frame): void {
  tabs.hidePopover();
  const hdus = f.composite ? [f.hdu] : f.file.hdus.filter(hasData).map((h) => h.index);
  const add = hdus.filter((h) => !panes.some((p) => p.frame === f && p.hdu === h && p.part === "data"));
  if (add.length === 0) {
    say(`Everything in ${frameName(f)} is already open`);
    return;
  }
  stopBlink(false);
  const first = panes.length;
  for (const h of add) panes.push(createPane(f, h, "data"));
  focus = panes[first];
  if (layout === "single") layout = panes.length > 2 ? "grid" : "side";
  renderAll();
}

/** A pane for a frame on its current extension (its data, where it has
 *  any, rather than a bare header). */
function framePane(f: Frame): Pane {
  let { hdu, part } = normalize(f, f.hdu, f.part);
  if (part === "header" && !f.composite) {
    const d = f.file.hdus.find(hasData);
    if (d) {
      hdu = d.index;
      part = "data";
    }
  }
  return createPane(f, hdu, part);
}

/** One pane per frame (the tab strip's frames, each on its extension). */
function showAllFrames(): void {
  stopBlink(false);
  const cur = focus?.frame ?? null;
  for (const p of panes) p.table?.destroy();
  panes.length = 0;
  for (const f of frames) {
    if (f.hiddenBy) continue;
    panes.push(framePane(f));
  }
  focus = panes.find((p) => p.frame === cur) ?? panes[0] ?? null;
  layout = panes.length > 1 ? "grid" : "single";
  renderAll();
}

function closePane(p: Pane): void {
  if (panes.length < 2) return;
  const i = panes.indexOf(p);
  if (i < 0) return;
  p.table?.destroy();
  p.root.remove();
  panes.splice(i, 1);
  if (focus === p) focus = panes[Math.min(i, panes.length - 1)];
  if (panes.length === 1) {
    stopBlink(false);
    layout = "single";
  }
  renderAll();
}

/** ⌘W: the focused pane when there are several, else its frame. */
function closeFocused(): void {
  if (!focus) return;
  if (panes.length > 1) closePane(focus);
  else void closeFrame(focus.frame);
}

function cyclePane(dir: number): void {
  if (panes.length < 2 || !focus) return;
  stopBlink(false);
  const i = panes.indexOf(focus);
  setFocus(panes[(i + dir + panes.length) % panes.length]);
}

function setLayout(l: PaneLayout): void {
  stopBlink(false);
  layoutBeforeBlink = null;
  layout = l;
  // A multi-pane layout with one pane would look like nothing happened:
  // give the frames that aren't on screen their own panes, in tab order.
  if (l !== "single" && panes.length === 1) {
    for (const f of frames) {
      if (panes.length >= OPEN_PANES_MAX) break;
      if (f.hiddenBy || panes.some((p) => p.frame === f)) continue;
      panes.push(framePane(f));
    }
  }
  renderAll();
}

function imagePanes(): Pane[] {
  return panes.filter((p) => paneView(p) !== null);
}

/** Stop blinking; `restore` returns to the layout from before it started. */
function stopBlink(restore: boolean): void {
  if (blinkTimer === undefined) return;
  clearInterval(blinkTimer);
  blinkTimer = undefined;
  if (restore && layoutBeforeBlink) layout = layoutBeforeBlink;
  layoutBeforeBlink = null;
}

/** B: cycle the image panes one at a time (Single layout while it runs). */
function toggleBlink(): void {
  if (blinkTimer !== undefined) {
    stopBlink(true);
    renderAll();
    return;
  }
  const imgs = imagePanes();
  if (imgs.length < 2) {
    say("Blink needs two image panes: open another image with + on its tab");
    return;
  }
  layoutBeforeBlink = layout;
  layout = "single";
  if (!focus || !imgs.includes(focus)) setFocus(imgs[0]);
  blinkTimer = window.setInterval(() => {
    const list = imagePanes();
    if (list.length < 2) {
      stopBlink(true);
      renderAll();
      return;
    }
    const i = focus ? list.indexOf(focus) : -1;
    setFocus(list[(i + 1) % list.length]);
  }, BLINK_MS);
  renderAll();
}

function fitFocused(): void {
  focusView()?.viewer?.fit();
}

// ---- frames -----------------------------------------------------------------

function frameForPath(path: string): Frame | undefined {
  return frames.find((f) => f.file.path === path && !f.composite);
}

/** Open one file in a new pane (`where: "tab"`: as a tab only). A file
 *  that's already open takes focus instead. True if it opened a new frame. */
async function openPath(path: string, where: "new" | "tab" = "new"): Promise<boolean> {
  const existing = frameForPath(path);
  if (existing) {
    const shown = panes.find((p) => p.frame === existing);
    if (shown) setFocus(shown);
    else show(existing, existing.hdu, existing.part, "new");
    return false;
  }
  try {
    const msg = `Opening ${path}…`;
    say(msg);
    await addFrame(await openFits(path), where);
    // Keep the message until the new frame's image is on screen.
    const v = where === "new" ? focusView() : null;
    const loading = v ? pendingLoads.get(v) : undefined;
    if (loading) await loading;
    if (ui.msg.textContent === msg) say("");
    return true;
  } catch (err) {
    say(`Failed to open ${path}: ${String(err)}`, true);
    return false;
  }
}

/** Batches open one after another, so two requests for the same file can't
 *  race past the already-open check. */
let openQueue: Promise<void> = Promise.resolve();

/** Open files from one gesture (dialog, Finder, command line): each in its
 *  own pane, so nothing on screen is replaced. Three or more tile as a
 *  grid; past OPEN_PANES_MAX new panes, the rest open as tabs only. */
function openPaths(paths: string[]): Promise<void> {
  openQueue = openQueue.then(() => openBatch(paths));
  return openQueue;
}

async function openBatch(paths: string[]): Promise<void> {
  const uniq = [...new Set(paths)];
  // Single with several panes is the user's choice (one at a time): keep it.
  const keepSingle = layout === "single" && panes.length > 1;
  let opened = 0;
  for (const path of uniq) {
    if (await openPath(path, opened < OPEN_PANES_MAX ? "new" : "tab")) opened++;
  }
  if (opened >= 3 && !keepSingle && layout !== "grid") {
    layout = "grid";
    renderAll();
  }
  if (opened > OPEN_PANES_MAX) {
    say(`Opened ${opened} files: the first ${OPEN_PANES_MAX} in panes, the rest as tabs`);
  }
}

async function openViaDialog(): Promise<void> {
  await openPaths(await pickFitsFiles());
}

/** Add a frame for an open file (real or derived), or with `rgb` an RGB
 *  composite drawn on that (reference band's) file. `where`: a new pane
 *  (opening never replaces what's on screen), the focused pane (a composite
 *  takes its bands' place), or a tab only. */
async function addFrame(
  file: FileSummary,
  where: "new" | "focus" | "tab",
  rgb?: { composite: RgbState<Frame>; hdu: number },
): Promise<void> {
  // JWST-style files have an empty primary: start on the first image with
  // pixels (usually SCI), else the first table, else the primary header.
  const first = file.hdus.find(isViewableImage) ?? file.hdus.find(isTableHdu);
  const hdu = rgb ? rgb.hdu : first?.index ?? 0;
  // Header-only band lookup (instant) for the tab name.
  let band: DetectedBand | null = null;
  const img = rgb ? undefined : file.hdus.find(isViewableImage);
  if (img && !isDerivedPath(file.path)) {
    try {
      band = (await getBandInfo(file.path, img.index, false)).band;
    } catch {
      band = null;
    }
  }
  const frame: Frame = {
    file,
    hdu,
    part: hasData(file.hdus[hdu]) || rgb ? "data" : "header",
    views: new Map(),
    composite: rgb?.composite ?? null,
    hiddenBy: null,
    band,
  };
  if (rgb) await carryBandRegions(frame, rgb.composite, rgb.hdu);
  frames.push(frame);
  if (where === "tab") renderAll();
  else show(frame, frame.hdu, frame.part, where);
}

/** Paint the bands' region layers onto a new composite as copies
 *  ("F444W · sources.reg"); edits don't flow back. A band on the reference
 *  grid carries its pixel regions 1:1; a reprojected band's go through the
 *  sky. */
async function carryBandRegions(frame: Frame, comp: RgbState<Frame>, refHdu: number): Promise<void> {
  const view = viewFor(frame, refHdu);
  const carried: PixelRegion[] = [];
  const ref = { nx: comp.nx, ny: comp.ny, wcs: comp.wcs };
  for (const b of comp.bands) {
    b.frame.hiddenBy = frame;
    const bv = b.frame.views.get(b.hdu);
    if (!bv || bv.regionLayers.length === 0) continue;
    const regs = bv.viewer ? structuredClone(bv.viewer.getRegions()) : bv.pendingRegions ?? [];
    const m = gridMapFor(ref, b);
    const sameGrid = typeof m !== "string" && m.identity;
    for (const l of bv.regionLayers) {
      const copy = newLayer(`${b.label} · ${l.name}`, null);
      copy.visible = l.visible;
      copy.warnings = l.warnings;
      view.regionLayers.push(copy);
      const mine = regs.filter((r) => r.layer === l.id);
      if (sameGrid) {
        for (const r of mine) carried.push({ ...structuredClone(r), layer: copy.id });
        continue;
      }
      try {
        const plain = mine.map(({ layer: _l, ...r }) => r as PixelRegion);
        const res = await transferRegions(b.path, b.hdu, frame.file.path, refHdu, plain);
        copy.warnings = [...copy.warnings, ...res.warnings];
        for (const r of res.regions) carried.push({ ...r, layer: copy.id });
      } catch (err) {
        copy.warnings = [...copy.warnings, `couldn't reproject from ${b.label}: ${String(err)}`];
      }
    }
  }
  if (view.regionLayers.length > 0) {
    view.pendingRegions = carried;
    view.activeLayer = view.regionLayers[0].id;
  }
}

/** Open a crossmatch result as a frame: a synthetic one-table file the
 *  backend serves under its derived path. */
async function openDerivedFrame(sum: XmatchSummary): Promise<void> {
  derivedNames.set(sum.path, sum.name);
  const hdu: HduInfo = {
    index: 0,
    kind: "bin_table",
    name: sum.name,
    bitpix: 8,
    shape: [],
    header_offset: 0,
    data_offset: 0,
    data_len: 0,
    ncards: 0,
    nrows: sum.nrows,
    ncols: sum.columns.length,
  };
  await addFrame({ path: sum.path, size: 0, hdus: [hdu], open_ms: 0 }, "new");
}

async function closeFrame(f: Frame): Promise<void> {
  if (f.hiddenBy) {
    say("This band belongs to an RGB composite: close the composite first (or untick the band in its panel)");
    return;
  }
  tabs.hidePopover();
  const i = frames.indexOf(f);
  if (i < 0) return;
  // Its panes go; the others stay as they are.
  for (const p of panes.filter((x) => x.frame === f)) {
    p.table?.destroy();
    p.root.remove();
    panes.splice(panes.indexOf(p), 1);
    if (focus === p) focus = null;
  }
  for (const v of f.views.values()) {
    if (pinnedView === v) setPinned(null);
    v.viewer?.destroy();
    v.viewer = null;
  }
  if (overlay?.frame === f) clearOverlay();
  if (f.composite) {
    // The composite shares its reference band's file: un-fold the bands and
    // leave every file open.
    for (const g of frames) if (g.hiddenBy === f) g.hiddenBy = null;
  } else {
    try {
      await closeFits(f.file.path);
    } catch {
      // Best effort; the frame is gone from the UI regardless.
    }
    for (const k of [...columnsCache.keys()]) if (k.startsWith(`${f.file.path}#`)) columnsCache.delete(k);
  }
  frames.splice(i, 1);
  if (histLoadedFor?.startsWith(`${f.file.path}#`)) histLoadedFor = null;
  if (!focus) focus = panes[0] ?? null;
  if (panes.length === 0) {
    const g = frames.find((x) => !x.hiddenBy);
    if (g) {
      const n = normalize(g, g.hdu, g.part);
      panes.push(createPane(g, n.hdu, n.part));
      focus = panes[0];
    }
  }
  if (panes.length <= 1) {
    stopBlink(false);
    layout = "single";
  }
  if (frames.length === 0) hist.clear();
  renderAll();
}

/** Rebuild `frames` from top-level frames in order, each composite followed
 *  by its band frames (band order). */
function syncFrameOrder(units: Frame[]): void {
  const flat: Frame[] = [];
  for (const u of units) {
    flat.push(u);
    if (u.composite) for (const b of u.composite.bands) flat.push(b.frame);
  }
  for (const x of frames) if (!flat.includes(x)) flat.push(x); // defensive
  frames.splice(0, frames.length, ...flat);
}

/** Move `f` before/after `target` (same level). Band tabs reorder the
 *  composite's bands, which re-spreads the rainbow unless weights were
 *  hand-edited. */
function reorderFrame(f: Frame, target: Frame, after: boolean): void {
  if (f === target || f.hiddenBy !== target.hiddenBy) return;
  const comp = f.hiddenBy;
  if (comp?.composite) {
    const bands = comp.composite.bands;
    const from = bands.findIndex((b) => b.frame === f);
    const ti = bands.findIndex((b) => b.frame === target);
    if (from < 0 || ti < 0) return;
    // Index after removing `from`, so the drop side stays right either way.
    moveRgbBand(comp.composite, from, (ti > from ? ti - 1 : ti) + (after ? 1 : 0));
    syncFrameOrder(frames.filter((x) => !x.hiddenBy));
    pushComposite(comp, true);
  } else {
    const units = frames.filter((x) => !x.hiddenBy);
    units.splice(units.indexOf(f), 1);
    units.splice(units.indexOf(target) + (after ? 1 : 0), 0, f);
    syncFrameOrder(units);
  }
  renderAll();
}

// ---- frame tabs ---------------------------------------------------------------

/** Where a tab dragged out of the strip would land: shown in a pane, in a
 *  new pane right after one, or in a new pane at the end (the grid's slot). */
type DropTarget = { kind: "replace" | "after"; pane: Pane } | { kind: "end" };

/** The grid's "New pane" slot is on screen (while a tab is dragged over the
 *  panes in Grid layout). */
let ghostOn = false;

function within(r: DOMRect, x: number, y: number): boolean {
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}

function setGhost(on: boolean): void {
  if (ghostOn === on) return;
  ghostOn = on;
  renderPanes();
}

/** The drop target under a point. New panes come from a pane's right edge
 *  (Side by side, Single), its bottom edge (Stacked), or the grid's slot at
 *  the end (Grid: inserting mid-grid would reflow every pane after it). */
function dropTargetAt(x: number, y: number): DropTarget | null {
  if (ghostOn && within(ui.ghost.getBoundingClientRect(), x, y)) return { kind: "end" };
  for (const p of visiblePanes()) {
    const r = p.root.getBoundingClientRect();
    if (!within(r, x, y)) continue;
    if (layout === "grid") return { kind: "replace", pane: p };
    const edge = layout === "stack" ? y > r.top + r.height * 0.62 : x > r.left + r.width * 0.62;
    return { kind: edge ? "after" : "replace", pane: p };
  }
  return null;
}

function clearDropMarks(): void {
  for (const p of panes) {
    p.root.classList.remove("dz-new", "dz-below", "dz-replace");
    delete p.root.dataset.dz;
  }
  ui.ghost.classList.remove("hot");
}

const tabsHost: FrameTabsHost<Frame> = {
  items: () => {
    const out: TabItem<Frame>[] = [];
    const add = (f: Frame, nested: boolean): void => {
      const n = normalize(f, f.hdu, f.part);
      const shown = panes.filter((p) => p.frame === f).map((p) => panes.indexOf(p) + 1);
      out.push({
        frame: f,
        name: frameName(f),
        tip: frameTip(f),
        icon: kindIcon(f, kindOf(f, n.hdu, n.part)),
        // The extension only when it tells tabs apart: a header, or a file
        // with several data HDUs. A single-image file's "PRIMARY" and a
        // composite's "composite" (its RGB icon says it) only cost the name
        // room.
        ext:
          n.part === "header" || (!f.composite && f.file.hdus.filter(hasData).length > 1)
            ? partLabel(f, n.hdu, n.part)
            : "",
        panes: panes.length > 1 ? shown : [],
        inPane: shown.length > 0,
        active: focus?.frame === f,
        nested,
        expanded: f.composite ? f.composite.expanded : null,
        closeTip: f.composite ? "Close the composite (its band frames come back)" : `Close ${frameName(f)}`,
      });
    };
    for (const f of frames) {
      if (f.hiddenBy) continue;
      add(f, false);
      if (f.composite?.expanded) for (const b of f.composite.bands) add(b.frame, true);
    }
    return out;
  },
  exts: (f) => {
    const shownPart = (hdu: number): Part | null => (focus?.frame === f && focus.hdu === hdu ? focus.part : null);
    if (f.composite) {
      return [
        { hdu: f.hdu, label: "composite", detail: `${f.composite.nx}×${f.composite.ny}`, icon: "rgb", hasData: true, hasHeader: false, shown: shownPart(f.hdu) },
      ];
    }
    const derived = isDerivedPath(f.file.path);
    return f.file.hdus.map((h): ExtRow => {
      const img = isViewableImage(h);
      const tbl = isTableHdu(h);
      return {
        hdu: h.index,
        label: derived ? "result" : `${h.index} ${h.name || (h.index === 0 ? "PRIMARY" : "(unnamed)")}`,
        detail: tbl ? `${(h.nrows ?? 0).toLocaleString()} rows` : img ? h.shape.slice(0, 2).join("×") : "no data",
        icon: img ? "image" : tbl ? (derived ? "xmatch" : "table") : "nodata",
        hasData: img || tbl,
        hasHeader: !derived,
        shown: shownPart(h.index),
      };
    });
  },
  focusedPane: () => (focus ? panes.indexOf(focus) + 1 : 1),
  activate: (f) => show(f, f.hdu, f.part, "focus"),
  openNew: (f) => show(f, f.hdu, f.part, "new"),
  close: (f) => void closeFrame(f),
  toggleExpand: (f) => {
    if (!f.composite) return;
    f.composite.expanded = !f.composite.expanded;
    renderAll();
  },
  canReorder: (f, target) => f.hiddenBy === target.hiddenBy,
  reorder: (f, target, after) => reorderFrame(f, target, after),
  showExt: (f, hdu, part) => show(f, hdu, part, "focus"),
  openExtNew: (f, hdu, part) => show(f, hdu, part, "new"),
  openAll: (f) => openAll(f),
  newRgb: () => void openRgbDialog(),
  newXmatch: () => void openMatchPanel(),
  dragOver: (_f, x, y) => {
    clearDropMarks();
    if (layout === "grid" && panes.length > 0) setGhost(within(ui.panes.getBoundingClientRect(), x, y));
    const t = dropTargetAt(x, y);
    if (!t) return false;
    if (t.kind === "end") {
      ui.ghost.classList.add("hot");
    } else {
      t.pane.root.classList.add(t.kind === "replace" ? "dz-replace" : layout === "stack" ? "dz-below" : "dz-new");
      t.pane.root.dataset.dz = t.kind === "replace" ? "Show here" : "New pane";
    }
    return true;
  },
  drop: (f, x, y) => {
    const t = dropTargetAt(x, y);
    clearDropMarks();
    ghostOn = false; // show() re-renders the panes without the slot
    if (!t) renderPanes();
    else if (t.kind === "end") show(f, f.hdu, f.part, "new");
    else if (t.kind === "after") show(f, f.hdu, f.part, "new", panes.indexOf(t.pane) + 1);
    else show(f, f.hdu, f.part, t.pane);
  },
  dragEnd: () => {
    clearDropMarks();
    setGhost(false);
  },
};

// ---- catalog ↔ image linking --------------------------------------------------

/** The focused pane's table, if it shows one. */
function focusTable(): { pane: Pane; frame: Frame; hdu: number; key: string } | null {
  if (!focus || paneKind(focus) !== "table") return null;
  return { pane: focus, frame: focus.frame, hdu: focus.hdu, key: tableKey(focus.frame.file.path, focus.hdu) };
}

/** RA/Dec and X/Y column indices for a table: its manual pick, else by name. */
function positionColumns(
  columns: TableColumn[],
  key: string,
): { raCol: number | null; decCol: number | null; xCol: number | null; yCol: number | null } {
  const o = posOverrides.get(key);
  if (o?.kind === "sky") return { raCol: o.raCol, decCol: o.decCol, xCol: null, yCol: null };
  if (o?.kind === "pixel") return { raCol: null, decCol: null, xCol: o.xCol, yCol: o.yCol };
  return {
    raCol: findColIndex(columns, RA_NAMES),
    decCol: findColIndex(columns, DEC_NAMES),
    xCol: findColIndex(columns, X_NAMES),
    yCol: findColIndex(columns, Y_NAMES),
  };
}

/** A row was clicked: centre every visible image pane on the source and mark
 *  it. With no image on screen, the table's own file's image opens beside it. */
async function locateRow(pane: Pane, cells: TableCell[], columns: TableColumn[]): Promise<void> {
  const key = tableKey(pane.frame.file.path, pane.hdu);
  const pos = rowPosition(cells, columns, posOverrides.get(key) ?? null);
  if (!pos) {
    say(posOverrides.has(key) ? "the picked position columns aren't numeric for this row" : "no RA/Dec or X/Y columns found in this table (pick them in Positions)");
    return;
  }
  const views = (list: Pane[]): ImageView[] => list.map(paneView).filter((v): v is ImageView => v !== null);
  // The images on screen; else (Single layout) the open image panes, so
  // switching to one shows the source.
  let targets = views(visiblePanes());
  if (targets.length === 0) targets = views(panes);
  if (targets.length === 0) {
    const img = defaultImageHdu(pane.frame);
    if (img === null) {
      say("Open an image to locate this source on");
      return;
    }
    show(pane.frame, img, "data", "new");
    setFocus(pane);
    const v = viewFor(pane.frame, img);
    await ensureViewer(v);
    targets = [v];
  }
  let hit = 0;
  for (const v of targets) {
    await ensureViewer(v);
    if (!v.viewer) continue;
    let x: number;
    let y: number;
    if (pos.kind === "pixel") {
      // Catalog pixels are FITS 1-based and only mean something on their own
      // file's grid.
      if (v.frame.file.path !== pane.frame.file.path) continue;
      x = pos.x - 1;
      y = pos.y - 1;
    } else {
      try {
        const r = await resolveCoord(v.frame.file.path, v.hdu, `${pos.ra} ${pos.dec}`);
        x = r.x;
        y = r.y;
      } catch {
        continue; // no WCS on this image
      }
    }
    v.viewer.centerOn(x, y);
    v.viewer.setMarker(x, y);
    hit++;
  }
  if (hit === 0) {
    say(pos.kind === "pixel" ? "X/Y positions only locate on this file's own image" : "none of the image panes has a WCS to locate this source");
  }
}

/** Draw a table's sources on every image (Positions ▸ On images). */
async function startOverlay(f: Frame, hdu: number): Promise<void> {
  const key = tableKey(f.file.path, hdu);
  let columns: TableColumn[];
  try {
    columns = await columnsOf(f.file.path, hdu);
  } catch (err) {
    say(`overlay failed: ${String(err)}`, true);
    return;
  }
  const { raCol, decCol, xCol, yCol } = positionColumns(columns, key);
  const sky = raCol !== null && decCol !== null ? [raCol, decCol] : null;
  const pix = xCol !== null && yCol !== null ? [xCol, yCol] : null;
  if (!sky && !pix) {
    say("no RA/Dec or X/Y columns found in this table (pick them in Positions)");
    return;
  }
  const o: Overlay = { frame: f, hdu, ra: null, dec: null, xs: null, ys: null, total: 0 };
  try {
    if (sky) [o.ra, o.dec] = await tableColumnsF64(f.file.path, hdu, sky);
    if (pix) [o.xs, o.ys] = await tableColumnsF64(f.file.path, hdu, pix);
  } catch (err) {
    say(`overlay failed: ${String(err)}`, true);
    return;
  }
  o.total = o.ra?.length ?? o.xs?.length ?? 0;
  clearOverlay();
  overlay = o;
  let n = 0;
  for (const v of liveViews()) if (applyOverlayTo(v)) n++;
  say(
    n > 0
      ? `${o.total.toLocaleString()} sources drawn on ${n} image${n === 1 ? "" : "s"}; click a marker (Pan tool) to find its row`
      : `${o.total.toLocaleString()} sources will be drawn on images as they open`,
  );
  renderInspector();
  syncMenu();
}

/** Draw the overlay on one view (sky through its WCS; X/Y on the catalog's
 *  own file's grid). True if any source landed. */
function applyOverlayTo(view: ImageView): boolean {
  if (!overlay || !view.viewer) return false;
  const o = overlay;
  const own = view.frame.file.path === o.frame.file.path;
  const proj = projectRows(view.wcs, o.ra, o.dec, own ? o.xs : null, own ? o.ys : null);
  if (!proj) {
    view.viewer.setSourceMarkers(null);
    view.sourceFrom = null;
    return false;
  }
  view.viewer.setSourceMarkers(proj.pts, proj.rows);
  view.sourceFrom = { frame: o.frame, tableHdu: o.hdu };
  return true;
}

function clearOverlay(): void {
  overlay = null;
  for (const v of allViews()) {
    v.viewer?.setSourceMarkers(null);
    v.sourceFrom = null;
  }
  for (const p of panes) p.table?.clearHighlight();
}

function toggleOverlay(): void {
  const t = focusTable();
  if (!t) return;
  if (overlay && overlay.frame === t.frame && overlay.hdu === t.hdu) {
    clearOverlay();
    say("sources removed from the images");
    renderInspector();
    syncMenu();
  } else {
    void startOverlay(t.frame, t.hdu);
  }
}

/** A source marker was clicked: find its row in every pane showing that
 *  table, opening one beside the image if none does. Focus stays put. */
async function locateSourceRow(view: ImageView, row: number): Promise<void> {
  const origin = view.sourceFrom;
  if (!origin) return;
  let shown = panes.filter((p) => p.frame === origin.frame && p.hdu === origin.tableHdu && p.part === "data");
  if (shown.length === 0) {
    const back = focus;
    show(origin.frame, origin.tableHdu, "data", "new");
    if (back) setFocus(back);
    shown = panes.filter((p) => p.frame === origin.frame && p.hdu === origin.tableHdu && p.part === "data");
  }
  for (const p of shown) {
    await p.tableReady;
    await p.table?.revealRow(row);
  }
}

// ---- find by coordinate (tables) -----------------------------------------------

let findShape: "circle" | "box" = "circle";

/** Find catalog rows near the Go to coordinate. "filter" keeps the rows in
 *  the region, nearest first; "nearest" reveals the closest row. Either way
 *  the coordinate is marked on the visible images. */
async function probeCoordinate(mode: "nearest" | "filter"): Promise<void> {
  const t = focusTable();
  const query = ui.goto.value.trim();
  if (!t?.pane.table) return;
  if (!query) {
    ui.goto.classList.add("goto-error");
    say("Type a coordinate in Go to first, e.g. 00:14:21.0 -30:23:48");
    ui.goto.focus();
    return;
  }
  const radius = Number(ui.findRadius.value);
  if (!Number.isFinite(radius) || radius <= 0) {
    say("the find radius must be a positive number of arcsec", true);
    return;
  }
  try {
    const { ra, dec } = await parseCoord(query);
    const columns = await columnsOf(t.frame.file.path, t.hdu);
    const { raCol, decCol } = positionColumns(columns, t.key);
    if (raCol === null || decCol === null) {
      say("no RA/Dec columns found (pick them in Positions)");
      return;
    }
    markSky(ra, dec);
    if (mode === "filter") {
      const what = findShape === "box" ? `in a ±${radius}″ box around` : `within ${radius}″ of`;
      const n = await t.pane.table.setCone({ raCol, decCol, ra, dec, radiusArcsec: radius, shape: findShape, label: `${what} ${query}` });
      ui.goto.classList.toggle("goto-error", n === 0);
      say(`${n.toLocaleString()} row${n === 1 ? "" : "s"} ${what} ${query}, nearest first`);
      syncFindPanel();
      return;
    }
    const [ras, decs] = await tableColumnsF64(t.frame.file.path, t.hdu, [raCol, decCol]);
    // One probe is a linear scan of chord distances: even 1M rows is ms.
    const d2r = Math.PI / 180;
    const qx = Math.cos(dec * d2r) * Math.cos(ra * d2r);
    const qy = Math.cos(dec * d2r) * Math.sin(ra * d2r);
    const qz = Math.sin(dec * d2r);
    const chord = 2 * Math.sin(((radius / 3600) * d2r) / 2);
    let bestRow = -1;
    let bestD2 = Infinity;
    let count = 0;
    for (let i = 0; i < ras.length; i++) {
      const r = ras[i];
      const d = decs[i];
      if (!Number.isFinite(r) || !Number.isFinite(d)) continue;
      const cx = Math.cos(d * d2r) * Math.cos(r * d2r) - qx;
      const cy = Math.cos(d * d2r) * Math.sin(r * d2r) - qy;
      const cz = Math.sin(d * d2r) - qz;
      const d2 = cx * cx + cy * cy + cz * cz;
      if (d2 <= chord * chord) {
        count++;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestRow = i;
        }
      }
    }
    if (bestRow < 0) {
      say(`no rows within ${radius}″ of ${query}`);
      ui.goto.classList.add("goto-error");
      return;
    }
    ui.goto.classList.remove("goto-error");
    const sep = ((2 * Math.asin(Math.min(1, Math.sqrt(bestD2) / 2))) / d2r) * 3600;
    await t.pane.table.revealRow(bestRow, true);
    say(`${count.toLocaleString()} row${count === 1 ? "" : "s"} within ${radius}″; nearest is row ${bestRow} at ${sep.toFixed(3)}″`);
  } catch (err) {
    say(`find failed: ${String(err)}`, true);
    ui.goto.classList.add("goto-error");
  }
}

/** Drop the goto crosshair at a sky position on every visible image. */
function markSky(ra: number, dec: number): void {
  for (const p of visiblePanes()) {
    const v = paneView(p);
    const px = v?.wcs?.worldToPix(ra, dec);
    if (v?.viewer && px) v.viewer.setMarker(px[0], px[1]);
  }
}

/** Go to (bottom dock, Enter): centre the focused image on a coordinate, or
 *  with a table focused, filter it to the region around it. */
function gotoCoordinate(): void {
  const query = ui.goto.value.trim();
  if (!query || !focus) return;
  const kind = paneKind(focus);
  if (kind === "table") {
    void probeCoordinate("filter");
    return;
  }
  const v = focusView();
  if (!v) {
    say("Go to works on an image or a table pane");
    return;
  }
  resolveCoord(v.frame.file.path, v.hdu, query)
    .then((r) => {
      ui.goto.classList.remove("goto-error");
      v.viewer?.centerOn(r.x, r.y);
      v.viewer?.setMarker(r.x, r.y);
    })
    .catch((err: unknown) => {
      ui.goto.classList.add("goto-error");
      say(String(err), true);
    });
}

// ---- export -----------------------------------------------------------------

/** Export options (Export panel), remembered across sessions. */
const exportOpts = {
  get useView(): boolean {
    return localStorage.getItem("voyager.exportUseView") !== "0";
  },
  set useView(v: boolean) {
    localStorage.setItem("voyager.exportUseView", v ? "1" : "0");
  },
  get visibleCols(): boolean {
    return localStorage.getItem("voyager.exportVisibleCols") !== "0";
  },
  set visibleCols(v: boolean) {
    localStorage.setItem("voyager.exportVisibleCols", v ? "1" : "0");
  },
};

/** Save the focused table as FITS or CSV. The Export panel's toggles decide
 *  whether the sort + filters apply and whether only the visible columns, in
 *  on-screen order, are written. FITS copies each field's bytes verbatim. */
async function exportFocusedTable(format: "fits" | "csv"): Promise<void> {
  const t = focusTable();
  if (!t) {
    say("Focus a table pane to export it");
    return;
  }
  const path = t.frame.file.path;
  const name = displayName(path);
  const stem = isDerivedPath(path) ? name : `${name.replace(/\.fits?$/i, "")}_table`;
  const out = format === "fits" ? await pickFitsSavePath(`${stem}.fits`) : await pickCsvSavePath(`${stem}.csv`);
  if (!out) return;
  say("exporting…");
  const useView = exportOpts.useView;
  // Session edits (deleted rows, row order, cleared cells) are always written.
  const cols = tableExportColumns(path, t.hdu, exportOpts.visibleCols);
  try {
    let n: number;
    if (format === "fits") {
      n = await exportTable(path, t.hdu, out, useView, cols);
    } else {
      const all = (await columnsOf(path, t.hdu)).map((c) => c.index);
      n = await exportTableCsv(path, t.hdu, out, cols ?? all, useView);
    }
    say(`exported ${n.toLocaleString()} rows${cols ? ` × ${cols.length} columns` : " (all columns)"} → ${out}`);
  } catch (err) {
    say(`export failed: ${String(err)}`, true);
  }
}

// ---- crossmatch ---------------------------------------------------------------

/** TOPCAT pair-match modes: [value, label, tooltip]. */
const MATCH_MODES = [
  ["best", "best for each A row", "Each A row pairs with its nearest B row; a B row may repeat (TOPCAT best1)"],
  ["symmetric", "best, symmetric", "One-to-one: closest pairs first, each row used at most once (TOPCAT best)"],
  ["best2", "best for each B row", "Each B row pairs with its nearest A row; an A row may repeat (TOPCAT best2)"],
  ["all", "all matches", "Every A–B pair within the radius"],
] as const satisfies ReadonlyArray<readonly [XmatchMode, string, string]>;

/** TOPCAT join types: [value, label]. */
const MATCH_JOINS = [
  ["1and2", "1 and 2 (matched pairs)"],
  ["all1", "all from 1"],
  ["all2", "all from 2"],
  ["1or2", "1 or 2 (everything)"],
  ["1not2", "1 not 2 (unmatched A)"],
  ["2not1", "2 not 1 (unmatched B)"],
] as const satisfies ReadonlyArray<readonly [XmatchJoin, string]>;

/** A select's value narrowed to one of `options`' keys (else `fallback`). */
function pickOption<T extends string>(options: ReadonlyArray<readonly [T, ...string[]]>, value: string, fallback: T): T {
  return options.find((o) => o[0] === value)?.[0] ?? fallback;
}

/** Every table HDU of every open frame (both sides of the Match dialog). */
let matchList: { frame: Frame; hdu: number }[] = [];

function matchSels(side: "a" | "b"): { table: HTMLSelectElement; ra: HTMLSelectElement; dec: HTMLSelectElement } {
  return {
    table: must<HTMLSelectElement>(`match-${side}-select`),
    ra: must<HTMLSelectElement>(`match-${side}-ra`),
    dec: must<HTMLSelectElement>(`match-${side}-dec`),
  };
}

async function openMatchPanel(): Promise<void> {
  tabs.hidePopover();
  matchList = [];
  for (const f of frames) {
    if (f.composite) continue;
    for (const h of f.file.hdus) if (isTableHdu(h)) matchList.push({ frame: f, hdu: h.index });
  }
  if (matchList.length === 0) {
    say("Crossmatch needs an open table: open a catalog FITS file first");
    return;
  }
  const label = (c: { frame: Frame; hdu: number }): string => `${frameName(c.frame)} · ${extLabel(c.frame, c.hdu)}`;
  const ft = focusTable();
  const a = Math.max(0, ft ? matchList.findIndex((c) => c.frame === ft.frame && c.hdu === ft.hdu) : 0);
  const b = matchList.findIndex((c) => c.frame !== matchList[a].frame);
  for (const [side, idx] of [
    ["a", a],
    ["b", b >= 0 ? b : a],
  ] as const) {
    const s = matchSels(side).table;
    s.replaceChildren(
      ...matchList.map((c, i) => {
        const o = el("option", "", label(c));
        o.value = String(i);
        return o;
      }),
    );
    s.value = String(idx);
  }
  must<HTMLElement>("match-status").textContent = "";
  must<HTMLElement>("match-panel").style.display = "";
  try {
    await refreshMatchSide("a");
    await refreshMatchSide("b");
  } catch (err) {
    must<HTMLElement>("match-status").textContent = String(err);
  }
}

/** Fill one side's RA/Dec selects with its table's numeric columns, seeded
 *  from its position pick (sky) or the name guesses. */
async function refreshMatchSide(side: "a" | "b"): Promise<void> {
  const sels = matchSels(side);
  const c = matchList[Number(sels.table.value)];
  if (!c) return;
  const columns = await columnsOf(c.frame.file.path, c.hdu);
  const numeric = columns.filter((col) => (col.kind === "int" || col.kind === "float") && col.sortable);
  for (const s of [sels.ra, sels.dec]) {
    s.replaceChildren(
      ...numeric.map((col) => {
        const o = el("option", "", col.name);
        o.value = String(col.index);
        return o;
      }),
    );
  }
  const { raCol, decCol } = positionColumns(columns, tableKey(c.frame.file.path, c.hdu));
  if (raCol !== null) sels.ra.value = String(raCol);
  if (decCol !== null) sels.dec.value = String(decCol);
}

async function runMatch(): Promise<void> {
  const statusEl = must<HTMLElement>("match-status");
  const A = matchSels("a");
  const B = matchSels("b");
  const a = matchList[Number(A.table.value)];
  const b = matchList[Number(B.table.value)];
  if (!a || !b) return;
  const radius = Number(must<HTMLInputElement>("match-radius").value);
  if (!Number.isFinite(radius) || radius <= 0) {
    statusEl.textContent = "radius must be a positive number of arcsec";
    return;
  }
  if (!A.ra.value || !A.dec.value || !B.ra.value || !B.dec.value) {
    statusEl.textContent = "pick RA and Dec columns for both tables";
    return;
  }
  const join = pickOption(MATCH_JOINS, must<HTMLSelectElement>("match-join").value, "1and2");
  const runBtn = must<HTMLButtonElement>("match-run-btn");
  runBtn.disabled = true;
  statusEl.textContent = "matching…";
  try {
    const sum = await xmatchTables({
      pathA: a.frame.file.path,
      hduA: a.hdu,
      raColA: Number(A.ra.value),
      decColA: Number(A.dec.value),
      pathB: b.frame.file.path,
      hduB: b.hdu,
      raColB: Number(B.ra.value),
      decColB: Number(B.dec.value),
      radiusArcsec: radius,
      mode: pickOption(MATCH_MODES, must<HTMLSelectElement>("match-mode").value, "best"),
      join,
    });
    must<HTMLElement>("match-panel").style.display = "none";
    // A one-sided join has nothing in the other side's columns or Separation:
    // start with them hidden (the table's Columns menu restores them).
    const ncol = sum.columns.length;
    const range = (lo: number, hi: number): number[] => Array.from({ length: hi - lo }, (_, i) => lo + i);
    if (join === "1not2") presetHiddenColumns(sum.path, 0, range(sum.ncolsA, ncol));
    if (join === "2not1") presetHiddenColumns(sum.path, 0, [...range(0, sum.ncolsA), ncol - 1]);
    await openDerivedFrame(sum);
    const skipped = sum.skippedA + sum.skippedB;
    const pct = (n: number, d: number): string => (d > 0 ? ` (${((100 * n) / d).toFixed(1)}%)` : "");
    say(
      `${sum.matched.toLocaleString()} pair${sum.matched === 1 ? "" : "s"}: ` +
        `A ${sum.matchedA.toLocaleString()}/${sum.totalA.toLocaleString()}${pct(sum.matchedA, sum.totalA)}, ` +
        `B ${sum.matchedB.toLocaleString()}/${sum.totalB.toLocaleString()}${pct(sum.matchedB, sum.totalB)} matched` +
        (sum.medianSepArcsec !== null ? `, median sep ${sum.medianSepArcsec.toFixed(3)}″` : "") +
        ` → ${sum.nrows.toLocaleString()} rows` +
        (skipped > 0 ? `; skipped ${skipped} row${skipped === 1 ? "" : "s"} with invalid coordinates` : ""),
    );
  } catch (err) {
    statusEl.textContent = `match failed: ${String(err)}`;
  } finally {
    runBtn.disabled = false;
  }
}

// ---- RGB composites -------------------------------------------------------------

/** Re-derive what a composite draws after a panel change: structural changes
 *  (band set / mode / channels) swap sources; the rest is uniforms only. */
function pushComposite(f: Frame, structural: boolean): void {
  const c = f.composite;
  const v = f.views.get(f.hdu)?.viewer;
  if (!c || !v) return;
  const { sources, display } = compositeDraw(c);
  if (sources.length === 0) return;
  if (structural) v.setCompositeSources(sources);
  v.setCompositeDisplay(display);
  if (structural) {
    tabs.render();
    renderInfo();
  }
}

/** An image frame offered by the RGB dialog. */
interface RgbCandidate {
  frame: Frame;
  hdu: number;
  nx: number;
  ny: number;
  wcs: Wcs | null;
  band: DetectedBand | null;
  label: string;
  /** Why it can't join the reference grid (null = it can). */
  reason: string | null;
}

let rgbCandidates: RgbCandidate[] = [];

/** Open the RGB dialog: the open image frames (header-only band detection,
 *  instant), those on the focused image's grid ticked (≤ MAX_BANDS), the
 *  rest disabled with the reason. */
async function openRgbDialog(): Promise<void> {
  tabs.hidePopover();
  const pool = frames.filter((f) => !f.composite && !f.hiddenBy && !isDerivedPath(f.file.path));
  const cands: RgbCandidate[] = [];
  for (const f of pool) {
    const hdu = defaultImageHdu(f);
    if (hdu === null) continue;
    const info = f.file.hdus[hdu];
    let wcs = f.views.get(hdu)?.wcs ?? null;
    if (!wcs) {
      try {
        const params = await getWcs(f.file.path, hdu);
        wcs = params ? new Wcs(params) : null;
      } catch {
        wcs = null;
      }
    }
    let band: DetectedBand | null = null;
    try {
      band = (await getBandInfo(f.file.path, hdu, false)).band;
    } catch {
      band = null;
    }
    const label = band?.filter ?? displayName(f.file.path).replace(/\.fits?(\.gz)?$/i, "");
    cands.push({ frame: f, hdu, nx: info.shape[0], ny: info.shape[1], wcs, band, label, reason: null });
  }
  if (cands.length < 2) {
    say("An RGB composite needs at least 2 open image frames");
    return;
  }
  // Blue → red, unrecognized filters last (stable for ties).
  cands.sort((a, b) => (a.band?.pivot_um ?? Infinity) - (b.band?.pivot_um ?? Infinity));
  rgbCandidates = cands;
  // Reference grid: start from the focused image, then the finest pixel scale
  // among the frames that can join it.
  const act = focus?.frame ?? null;
  const start = cands.find((c) => c.frame === act || c.frame === act?.hiddenBy) ?? cands[0];
  let ref = start;
  for (const c of cands) {
    if (c !== start && typeof gridMapFor(start, c) === "string") continue;
    const sc = c.wcs?.pixScale();
    const sr = ref.wcs?.pixScale();
    if (sc !== undefined && (sr === undefined || sc < sr * (1 - 1e-6))) ref = c;
  }
  const sel = must<HTMLSelectElement>("rgb-ref-select");
  sel.replaceChildren(
    ...cands.map((c, i) => {
      const o = el("option", "", `${c.label} · ${gridLabel(c)}`);
      o.value = String(i);
      return o;
    }),
  );
  sel.value = String(cands.indexOf(ref));
  const list = must<HTMLElement>("rgb-dialog-list");
  list.replaceChildren();
  cands.forEach((c, i) => {
    const row = el("label", "rgb-cand");
    const cb = el("input");
    cb.type = "checkbox";
    cb.id = `rgb-cand-${i}`;
    cb.addEventListener("change", () => refreshRgbDialog());
    const file = el("span", "rgb-cand-file", displayName(c.frame.file.path));
    file.title = c.frame.file.path;
    const st = el("span", "rgb-cand-ok");
    st.id = `rgb-cand-st-${i}`;
    row.append(cb, el("span", "rgb-cand-label", c.label), file, st);
    list.append(row);
  });
  refreshRgbDialog(true);
  must<HTMLElement>("rgb-dialog").style.display = "";
}

/** "30 mas" (pixel scale), or the size when there's no WCS. */
function gridLabel(c: { nx: number; ny: number; wcs: Wcs | null }): string {
  return c.wcs ? `${Math.round(c.wcs.pixScale() * 3.6e6 * 10) / 10} mas` : `${c.nx}×${c.ny} px, no WCS`;
}

/** Each candidate's status against the chosen reference grid. `initial`
 *  ticks every band that can join (≤ MAX_BANDS); later calls keep ticks. */
function refreshRgbDialog(initial = false): void {
  const ref = rgbCandidates[Number(must<HTMLSelectElement>("rgb-ref-select").value)];
  if (!ref) return;
  let ticked = 0;
  let warped = 0;
  let bad = 0;
  rgbCandidates.forEach((c, i) => {
    const cb = must<HTMLInputElement>(`rgb-cand-${i}`);
    const st = must<HTMLElement>(`rgb-cand-st-${i}`);
    const m = c === ref ? null : gridMapFor(ref, c);
    c.reason = typeof m === "string" ? m : null;
    cb.disabled = c.reason !== null;
    if (c.reason !== null) cb.checked = false;
    else if (initial) cb.checked = ticked < MAX_BANDS;
    if (c === ref) cb.checked = true;
    if (cb.checked) ticked++;
    if (c.reason !== null) bad++;
    const reproj = m !== null && typeof m !== "string" && !m.identity;
    if (reproj && cb.checked) warped++;
    st.className = c.reason ? "rgb-cand-bad" : "rgb-cand-ok";
    st.textContent = c === ref ? `reference · ${gridLabel(c)}` : c.reason ?? (reproj ? `reprojected · ${gridLabel(c)}` : "same grid");
  });
  must<HTMLElement>("rgb-dialog-status").textContent =
    `${rgbCandidates.length - bad} of ${rgbCandidates.length} frames can join ${ref.label}'s grid` +
    (warped > 0 ? ` · ${warped} reprojected (nearest pixel)` : "") +
    (ticked > MAX_BANDS ? ` · at most ${MAX_BANDS} bands` : "");
}

/** Build the composite from the ticked bands (their stats sampled in
 *  parallel, off the main thread) and show it in the focused pane. */
async function createComposite(): Promise<void> {
  const statusEl = must<HTMLElement>("rgb-dialog-status");
  const chosen = rgbCandidates.filter(
    (c, i) => c.reason === null && (document.getElementById(`rgb-cand-${i}`) as HTMLInputElement | null)?.checked,
  );
  const ref = rgbCandidates[Number(must<HTMLSelectElement>("rgb-ref-select").value)];
  if (!ref || !chosen.includes(ref)) {
    statusEl.textContent = "the reference band must be one of the ticked bands";
    return;
  }
  if (chosen.length > MAX_BANDS) {
    statusEl.textContent = `at most ${MAX_BANDS} bands per composite`;
    return;
  }
  const btn = must<HTMLButtonElement>("rgb-create-btn");
  btn.disabled = true;
  statusEl.textContent = "measuring band noise + saturation levels…";
  try {
    const infos = await Promise.all(chosen.map((c) => getBandInfo(c.frame.file.path, c.hdu, true)));
    const bands = chosen.map((c, i) => ({
      frame: c.frame,
      path: c.frame.file.path,
      hdu: c.hdu,
      label: c.label,
      band: infos[i].band,
      stats: infos[i].stats,
      zscale: infos[i].zscale,
      bunit: infos[i].bunit,
      nx: c.nx,
      ny: c.ny,
      wcs: c.wcs,
    }));
    if (bands.every((b) => b.stats === null && b.zscale === null)) {
      statusEl.textContent = "the chosen bands have no usable (finite, non-constant) pixels";
      return;
    }
    const state = initialRgbState(bands, ref.nx, ref.ny, ref.wcs);
    must<HTMLElement>("rgb-dialog").style.display = "none";
    await addFrame(ref.frame.file, "focus", { composite: state, hdu: ref.hdu });
    // The composite stands in for its bands: their panes close (the frames
    // stay open, folded under the composite's tab, and come back from
    // there).
    const comp = frames.find((f) => f.composite === state);
    if (comp) for (const p of panes.filter((x) => x.frame.hiddenBy === comp)) closePane(p);
    const units = distinctUnits(state);
    if (units.length > 1) say(`RGB bands have different units: ${units.join(", ")}`, true);
  } catch (err) {
    statusEl.textContent = `RGB failed: ${String(err)}`;
  } finally {
    btn.disabled = false;
  }
}

// ---- shell: elements and widgets --------------------------------------------

interface Ui {
  tabsTop: HTMLElement;
  tabsLeft: HTMLElement;
  work: HTMLElement;
  panes: HTMLElement;
  empty: HTMLElement;
  dockLeft: HTMLElement;
  dockRight: HTMLElement;
  /** Context line at the top of the right dock: what the inspector inspects. */
  ctx: HTMLElement;
  msg: HTMLElement;
  regionInfo: HTMLElement;
  readout: HTMLElement;
  goto: HTMLInputElement;
  layoutBtns: Map<PaneLayout, HTMLButtonElement>;
  blinkBtn: HTMLButtonElement;
  lockBtn: HTMLButtonElement;
  lockBadge: HTMLElement;
  fitBtn: HTMLButtonElement;
  inspectorBtn: HTMLButtonElement;
  /** Grid layout: the "New pane" slot shown while a tab is dragged over the
   *  panes. */
  ghost: HTMLElement;
  // Display panel
  colormap: HTMLSelectElement;
  colorbar: HTMLCanvasElement;
  stretch: HTMLSelectElement;
  scaleBtns: Map<ScaleMode, HTMLButtonElement>;
  limLo: HTMLInputElement;
  limHi: HTMLInputElement;
  cbLabel: HTMLElement;
  cbReset: HTMLButtonElement;
  histBox: HTMLElement;
  // RGB, Regions, Selected region
  rgbBody: HTMLElement;
  regionBody: HTMLElement;
  regionSaveFrame: HTMLSelectElement;
  propsBox: HTMLElement;
  // Positions, Find, Info
  posKind: HTMLSelectElement;
  posA: HTMLSelectElement;
  posB: HTMLSelectElement;
  overlayBtn: HTMLButtonElement;
  overlayStatus: HTMLElement;
  findRadius: HTMLInputElement;
  findShapeBtns: Map<"circle" | "box", HTMLButtonElement>;
  infoBody: HTMLElement;
}

let ui!: Ui;
let tabs!: FrameTabs<Frame>;
let docks!: Docks<Kind>;
let tools!: RegionTools;
let hist!: HistogramPanel;
let regionProps!: RegionProps;
let prefsPanel!: PreferencesPanel;
/** The native menu bar; null until installed (or if that failed, when the
 *  page handles the ⌘ shortcuts itself). */
let menu: AppMenu | null = null;

function makeSelect(options: readonly (string | readonly [string, string])[], onChange: (value: string) => void, tip = ""): HTMLSelectElement {
  const select = el("select");
  for (const o of options) {
    const [value, label] = typeof o === "string" ? [o, o] : o;
    const opt = el("option", "", label);
    opt.value = value;
    select.append(opt);
  }
  if (tip) select.title = tip;
  select.addEventListener("change", () => onChange(select.value));
  return select;
}

/** A labelled inspector row. */
function drow(label: string, ...kids: HTMLElement[]): HTMLElement {
  const r = el("div", "drow");
  r.append(el("span", "dl", label), ...kids);
  return r;
}

/** Segmented text buttons for a small choice (Scale, export format). */
function segButton(label: string, tip: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", undefined, label);
  b.title = tip;
  b.addEventListener("click", onClick);
  b.addEventListener("mousedown", (e) => e.preventDefault());
  return b;
}

function buildDisplayPanel(): { body: HTMLElement; parts: Pick<Ui, "colormap" | "colorbar" | "stretch" | "scaleBtns" | "limLo" | "limHi" | "cbLabel" | "cbReset" | "histBox"> } {
  const colormap = makeSelect(COLORMAPS.map((c) => c.name), (v) => {
    const fv = focusView();
    fv?.viewer?.setColormap(v);
    drawColorbar(v);
    if (fv) mirrorDisplay(fv, "colorbar");
  });
  colormap.setAttribute("aria-label", "Colormap");
  const colorbar = el("canvas", "colorbar");
  const stretch = makeSelect(STRETCHES, (v) => {
    const fv = focusView();
    fv?.viewer?.setStretch(v as Stretch);
    if (fv) mirrorDisplay(fv, "scale");
  });
  stretch.setAttribute("aria-label", "Stretch");
  const scaleBtns = new Map<ScaleMode, HTMLButtonElement>();
  const scaleSeg = el("div", "seg");
  for (const [mode, tip] of [
    ["zscale", "Limits from the zscale algorithm (as DS9)"],
    ["minmax", "Limits from the data's minimum and maximum"],
  ] as const) {
    const b = segButton(mode, tip, () => {
      const fv = focusView();
      const v = fv?.viewer;
      if (!fv || !v) return;
      void v.applyScaleMode(mode).then(() => {
        syncDisplay();
        // A scale-button press resets every locked view to the mode too.
        mirrorDisplay(fv, "scale", true);
      });
    });
    scaleBtns.set(mode, b);
    scaleSeg.append(b);
  }
  const limitInput = (tip: string): HTMLInputElement => {
    const inp = el("input", "field limit-input");
    inp.inputMode = "decimal";
    inp.title = tip;
    inp.setAttribute("aria-label", tip);
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") inp.blur();
    });
    inp.addEventListener("change", () => {
      const v = focusView()?.viewer;
      if (!v) return;
      const lo = Number(limLo.value);
      const hi = Number(limHi.value);
      if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) v.setLimits(lo, hi);
      else showLimits(...v.getLimits());
    });
    return inp;
  };
  const limLo = limitInput("Lower display limit (black); Enter applies");
  const limHi = limitInput("Upper display limit (white); Enter applies");
  const cbLabel = el("span", "cb-label", "bias 0.50 · contrast 1.00");
  cbLabel.title = "Right-drag on the image: ← bias → / ↑ contrast ↓. Double-right-click resets.";
  const cbReset = iconButton("reset", "Reset bias and contrast", () => focusView()?.viewer?.resetContrastBias(), "sm", 15);
  cbReset.style.visibility = "hidden";
  const histBox = el("div", "disp-hist");
  const cbRow = el("div", "drow");
  cbRow.append(cbLabel, cbReset);
  const body = el("div", "pbd");
  body.append(
    drow("Colormap", colormap),
    colorbar,
    drow("Stretch", stretch),
    drow("Scale", scaleSeg),
    histBox,
    drow("Limits", limLo, el("span", "dim", "–"), limHi),
    cbRow,
  );
  return { body, parts: { colormap, colorbar, stretch, scaleBtns, limLo, limHi, cbLabel, cbReset, histBox } };
}

function buildPositionsPanel(): { body: HTMLElement; parts: Pick<Ui, "posKind" | "posA" | "posB" | "overlayBtn" | "overlayStatus"> } {
  const posKind = makeSelect(
    [
      ["auto", "Auto (by column name)"],
      ["sky", "Sky: RA, Dec"],
      ["pixel", "Pixel: X, Y"],
    ],
    (kind) => {
      const t = focusTable();
      if (t && kind !== "auto") {
        // Seed the columns with the name guess for that kind.
        void columnsOf(t.frame.file.path, t.hdu).then((cols) => {
          const ga = findColIndex(cols, kind === "sky" ? RA_NAMES : X_NAMES);
          const gb = findColIndex(cols, kind === "sky" ? DEC_NAMES : Y_NAMES);
          if (ga !== null) posA.value = String(ga);
          if (gb !== null) posB.value = String(gb);
          applyPosOverride();
        });
      } else {
        applyPosOverride();
      }
    },
    "Where a row's position comes from, for locating rows on images, drawing sources and Find: guessed from column names, or columns you pick",
  );
  const posA = makeSelect([], () => applyPosOverride(), "RA (sky) or X (pixel) column");
  const posB = makeSelect([], () => applyPosOverride(), "Dec (sky) or Y (pixel) column");
  const overlayBtn = iconButton("markers", "Show this table's sources on every image", () => toggleOverlay());
  const overlayStatus = el("span", "dim small");
  const body = el("div", "pbd");
  body.append(
    drow("Source", posKind),
    drow("Columns", posA, posB),
    drow("On images", overlayBtn, overlayStatus),
    el("div", "dim small", "Clicking a row centres every visible image pane on it. With sources shown, clicking a marker (Pan tool) finds its row."),
  );
  return { body, parts: { posKind, posA, posB, overlayBtn, overlayStatus } };
}

function buildFindPanel(): { body: HTMLElement; parts: Pick<Ui, "findRadius" | "findShapeBtns"> } {
  const findRadius = el("input", "field");
  findRadius.value = "5";
  findRadius.inputMode = "decimal";
  findRadius.title = "Search radius in arcsec (for a box: half the side)";
  findRadius.setAttribute("aria-label", "Search radius in arcsec");
  findRadius.addEventListener("keydown", (e) => {
    if (e.key === "Enter") void probeCoordinate("filter");
  });
  const findShapeBtns = new Map<"circle" | "box", HTMLButtonElement>();
  const shapes = el("div", "seg");
  for (const [shape, tip] of [
    ["circle", "Filter to a circle of this radius"],
    ["box", "Filter to a north-up box of this half-width"],
  ] as const) {
    const b = iconButton(shape, tip, () => {
      findShape = shape;
      syncFindPanel();
    }, "sm", 15);
    findShapeBtns.set(shape, b);
    shapes.append(b);
  }
  const actions = el("div", "drow");
  actions.append(
    el("span", "dl"),
    iconButton("filter", "Keep the rows inside the region around the Go to coordinate, nearest first (Enter in Go to does this too)", () => void probeCoordinate("filter")),
    iconButton("target", "Jump to the row nearest the Go to coordinate (no filter)", () => void probeCoordinate("nearest")),
    iconButton("close", "Remove the coordinate filter (back to the previous sort)", () => {
      const t = focusTable();
      if (t?.pane.table) void t.pane.table.setCone(null).then(() => say("coordinate filter removed"));
    }),
  );
  const body = el("div", "pbd");
  body.append(
    drow("Radius", findRadius, el("span", "dim", "″"), shapes),
    actions,
    el("div", "dim small", "Uses the coordinate typed in Go to (bottom dock): sexagesimal or decimal degrees."),
  );
  return { body, parts: { findRadius, findShapeBtns } };
}

function buildExportPanel(): HTMLElement {
  const toggle = (label: string, title: string, get: () => boolean, set: (v: boolean) => void): HTMLElement => {
    const row = el("label", "menu-toggle");
    row.title = title;
    const cb = el("input");
    cb.type = "checkbox";
    cb.checked = get();
    cb.addEventListener("change", () => set(cb.checked));
    row.append(cb, el("span", "", label));
    return row;
  };
  const fmt = el("div", "seg");
  fmt.append(
    segButton("FITS…", "Save as a FITS binary table (values copied exactly)", () => void exportFocusedTable("fits")),
    segButton("CSV…", "Save as comma-separated text (full-precision values)", () => void exportFocusedTable("csv")),
  );
  const body = el("div", "pbd");
  body.append(
    toggle("Apply sort & filters", "On: only the rows passing the filters, in the current order. Off: every row, in file order.", () => exportOpts.useView, (v) => (exportOpts.useView = v)),
    toggle("Visible columns only", "On: the shown columns, in on-screen order. Off: every column, in file order.", () => exportOpts.visibleCols, (v) => (exportOpts.visibleCols = v)),
    drow("Save as", fmt),
  );
  return body;
}

/** The floating Crossmatch dialog (opened from the tab strip or Table menu). */
function buildMatchDialog(): HTMLElement {
  const panel = el("div", "match-panel xm-panel");
  panel.id = "match-panel";
  panel.style.display = "none";
  const title = el("div", "match-title", "Crossmatch");
  title.append(iconButton("close", "Close (Esc)", () => (panel.style.display = "none"), "sm", 14));
  const row = (label: string, ...controls: HTMLElement[]): HTMLElement => {
    const r = el("div", "xm-row");
    const ctl = el("div", "xm-ctl");
    ctl.append(...controls);
    r.append(el("span", "xm-label", label), ctl);
    return r;
  };
  const section = (head: string, ...rows: HTMLElement[]): HTMLElement => {
    const s = el("div", "xm-section");
    s.append(el("div", "xm-head", head), ...rows);
    return s;
  };
  const select = (id: string, cls: string, tip: string): HTMLSelectElement => {
    const s = el("select", cls);
    s.id = id;
    s.title = tip;
    return s;
  };
  const side = (s: "a" | "b", name: string): HTMLElement => {
    const table = select(`match-${s}-select`, "xm-select xm-wide", `Table ${name}`);
    table.addEventListener("change", () => void refreshMatchSide(s));
    return section(
      `Table ${name}`,
      row("Table", table),
      row("RA / Dec", select(`match-${s}-ra`, "xm-select", `Table ${name} RA column (deg)`), select(`match-${s}-dec`, "xm-select", `Table ${name} Dec column (deg)`)),
    );
  };
  const radius = el("input", "xm-input");
  radius.id = "match-radius";
  radius.value = "1";
  radius.title = "Match radius (arcsec)";
  const mode = select("match-mode", "xm-select xm-wide", "Which pairs count as matches (TOPCAT pair-match modes)");
  for (const [v, label, tip] of MATCH_MODES) {
    const o = el("option", "", label);
    o.value = v;
    o.title = tip;
    mode.append(o);
  }
  const join = select("match-join", "xm-select xm-wide", "Which rows the result keeps (TOPCAT join types)");
  for (const [v, label] of MATCH_JOINS) {
    const o = el("option", "", label);
    o.value = v;
    join.append(o);
  }
  const run = el("button", "xm-run", "Run match");
  run.id = "match-run-btn";
  run.addEventListener("click", () => void runMatch());
  const status = el("div", "match-status xm-status");
  status.id = "match-status";
  const foot = el("div", "xm-foot");
  foot.append(status, run);
  panel.append(
    title,
    side("a", "A"),
    side("b", "B"),
    section("Match", row("Radius", radius, el("span", "xm-unit", "arcsec")), row("Pairs", mode), row("Keep", join)),
    foot,
  );
  return panel;
}

/** The floating RGB composite dialog. */
function buildRgbDialog(): HTMLElement {
  const dialog = el("div", "match-panel");
  dialog.id = "rgb-dialog";
  dialog.style.display = "none";
  const title = el("div", "match-title", "RGB composite");
  title.append(iconButton("close", "Close (Esc)", () => (dialog.style.display = "none"), "sm", 14));
  const refRow = el("label", "match-row", "Reference grid ");
  refRow.title = "The pixel grid the composite is drawn on (WCS, regions, readout). Bands on other grids are reprojected onto it.";
  const refSel = el("select");
  refSel.id = "rgb-ref-select";
  refSel.addEventListener("change", () => refreshRgbDialog());
  refRow.append(refSel);
  const list = el("div", "rgb-cand-list");
  list.id = "rgb-dialog-list";
  const btnRow = el("div", "match-row");
  const create = el("button", "", "Create composite");
  create.id = "rgb-create-btn";
  create.addEventListener("click", () => void createComposite());
  btnRow.append(create);
  const status = el("div", "match-status");
  status.id = "rgb-dialog-status";
  dialog.append(title, refRow, list, btnRow, status);
  return dialog;
}

function buildUi(): void {
  const app = must<HTMLElement>("app");
  const tabsTop = el("div", "htabs");
  tabsTop.setAttribute("role", "tablist");
  tabsTop.setAttribute("aria-label", "Frames");
  const tabsLeft = el("aside", "vtabs");
  tabsLeft.setAttribute("aria-label", "Frames");
  const dockLeft = el("aside", "dock dock-left");
  dockLeft.setAttribute("aria-label", "Left panel dock");
  const dockRight = el("aside", "dock dock-right");
  dockRight.setAttribute("aria-label", "Inspector");
  const ctx = el("div", "ctx");
  const panesEl = el("div", "panes");
  panesEl.setAttribute("aria-label", "Panes");
  const empty = el("div", "empty-state");
  empty.append(
    el("div", "empty-brand", "Voyager"),
    el("div", "empty-title", "No file open"),
    el("div", "empty-hint", "File ▸ Open… (⌘O), or double-click a .fits file in Finder"),
  );

  // Bottom dock: arrange panes · compare · go to · messages · readout ·
  // inspector toggle.
  const layoutBtns = new Map<PaneLayout, HTMLButtonElement>();
  const layoutGrp = el("div", "grp");
  for (const [l, ic, tip] of [
    ["single", "single", "Single: one pane at a time; the others stay open (⌘1)"],
    ["side", "cols", "Side by side: the open panes in columns (⌘2)"],
    ["stack", "rows", "Stacked: the open panes in rows (⌘3)"],
    ["grid", "grid", "Grid: the open panes in a grid (⌘4)"],
  ] as const) {
    const b = iconButton(ic, tip, () => setLayout(l));
    layoutBtns.set(l, b);
    layoutGrp.append(b);
  }
  const compareGrp = el("div", "grp");
  const blinkBtn = iconButton("blink", "Blink: cycle through the image panes (B)", () => toggleBlink());
  const lockBtn = iconButton("lockPosition", "", () => cycleLock());
  const lockBadge = el("span", "badge");
  lockBtn.append(lockBadge);
  compareGrp.append(blinkBtn, lockBtn, makeDisplayLock("sm").root);
  const gotoGrp = el("div", "grp");
  const goto = el("input", "field goto");
  goto.type = "text";
  goto.autocomplete = "off";
  goto.spellcheck = false;
  goto.setAttribute("aria-label", "Go to coordinate");
  goto.title = 'A coordinate: "150.116 2.206", "10:00:27.9 +02:12:20", "10h00m28s 2d12m21s". Enter centres the focused image on it, or filters the focused table to rows near it.';
  goto.addEventListener("keydown", (e) => {
    if (e.key === "Enter") gotoCoordinate();
  });
  goto.addEventListener("input", () => goto.classList.remove("goto-error"));
  const fitBtn = iconButton("fit", "Fit the focused image to its pane (⌘0)", () => fitFocused());
  gotoGrp.append(goto, fitBtn);
  const msg = el("span", "dock-msg");
  const regionInfo = el("span", "region-info");
  const readout = el("span", "readout");
  const endGrp = el("div", "grp grp-end");
  const inspectorBtn = iconButton("inspector", "", () => toggleInspector());
  endGrp.append(inspectorBtn);
  const bottom = el("div", "dockb");
  bottom.setAttribute("aria-label", "Bottom dock");
  bottom.append(layoutGrp, compareGrp, gotoGrp, msg, regionInfo, readout, endGrp);
  const ghost = el("div", "pane-ghost");
  ghost.append(icon("plus", 22), el("span", "", "New pane"));

  const stage = el("div", "stage");
  stage.append(panesEl);
  const center = el("div", "center");
  center.append(tabsTop, stage);
  const work = el("div", "work");
  work.classList.toggle("no-inspector", !inspectorOn);
  work.append(tabsLeft, dockLeft, center, dockRight);
  // The bottom dock spans the window, so its right end (the inspector
  // toggle) stays in the corner whether or not the inspector is shown.
  app.replaceChildren(work, bottom);
  document.body.append(buildMatchDialog(), buildRgbDialog());

  const display = buildDisplayPanel();
  const positions = buildPositionsPanel();
  const find = buildFindPanel();
  const rgbBody = el("div", "pbd");
  const propsBox = el("div", "pbd");
  const infoBody = el("div", "pbd");
  const rp = buildRegionPanel(regionHost);
  const regionsBody = el("div", "pbd");
  regionsBody.append(rp.root);

  ui = {
    tabsTop,
    tabsLeft,
    work,
    panes: panesEl,
    empty,
    dockLeft,
    dockRight,
    ctx,
    msg,
    regionInfo,
    readout,
    goto,
    layoutBtns,
    blinkBtn,
    lockBtn,
    lockBadge,
    fitBtn,
    inspectorBtn,
    ghost,
    ...display.parts,
    rgbBody,
    regionBody: rp.body,
    regionSaveFrame: rp.frameSelect,
    propsBox,
    ...positions.parts,
    ...find.parts,
    infoBody,
  };

  tools = new RegionTools({
    load: () => void loadRegionsViaDialog(),
    setTool: (tool, shape) => setTool(tool, shape),
    undo: () => focusView()?.viewer?.undo(),
    redo: () => focusView()?.viewer?.redo(),
    deleteSelected: () => focusView()?.viewer?.deleteSelected(),
  });
  stage.prepend(tools.root);
  hist = new HistogramPanel(ui.histBox, (lo, hi) => focusView()?.viewer?.setLimits(lo, hi), true);
  regionProps = new RegionProps(propsBox, {
    viewer: () => focusView()?.viewer ?? null,
    wcs: () => focusView()?.wcs ?? null,
    layerName: (id) => focusView()?.regionLayers.find((l) => l.id === id)?.name ?? "no layer",
    edited: () => renderRegionLayerList(),
  });
  tabs = new FrameTabs<Frame>(tabsTop, tabsLeft, tabsHost);
  tabs.setOrientation(getPref("frameTabs"));

  const image = (k: Kind): boolean => k === "image" || k === "composite";
  const defs: PanelDef<Kind>[] = [
    { id: "display", title: "Display", body: display.body, applies: (k) => k === "image", actions: makeDisplayLock("xs").root },
    { id: "rgb", title: "RGB composite", body: rgbBody, applies: (k) => k === "composite" },
    { id: "regions", title: "Regions", body: regionsBody, applies: image },
    { id: "selection", title: "Selected region", body: propsBox, applies: image },
    { id: "positions", title: "Positions", body: positions.body, applies: (k) => k === "table" },
    { id: "find", title: "Find by coordinate", body: find.body, applies: (k) => k === "table" },
    { id: "export", title: "Export", body: buildExportPanel(), applies: (k) => k === "table" },
    { id: "info", title: "Info", body: infoBody, applies: () => true },
  ];
  docks = new Docks<Kind>({
    left: dockLeft,
    right: dockRight,
    defs,
    rightHead: ctx,
    emptyHint: (k) => (k === null ? "Nothing open." : "No panels shown for this pane (Window menu lists them)."),
    onChange: () => {
      fillPanels();
      syncMenu();
    },
  });

  document.addEventListener("keydown", onKey);
  onPrefChange((key) => {
    if (key === "tabNames") renderAll();
    if (key !== "frameTabs") return;
    tabs.setOrientation(getPref("frameTabs"));
    syncMenu();
  });
}

// ---- rendering ----------------------------------------------------------------

function renderAll(): void {
  tabs.render();
  renderPanes();
  renderInspector();
  syncTools();
  syncDock();
  syncMenu();
}

function renderPanes(): void {
  const host = ui.panes;
  if (panes.length === 0) {
    if (host.childNodes.length !== 1 || host.firstChild !== ui.empty) host.replaceChildren(ui.empty);
    host.style.gridTemplateColumns = "1fr";
    host.style.gridTemplateRows = "1fr";
    return;
  }
  // Re-parent only when the order changed (moving a table resets its scroll).
  const roots = panes.map((p) => p.root);
  const kids = [...host.children].filter((k) => k !== ui.ghost);
  if (kids.length !== roots.length || kids.some((k, i) => k !== roots[i])) host.replaceChildren(...roots);
  const ghost = ghostOn && layout === "grid";
  if (ghost) host.append(ui.ghost);
  else ui.ghost.remove();
  const single = layout === "single";
  const vis = visiblePanes();
  const n = Math.max(1, vis.length + (ghost ? 1 : 0));
  const cols = layout === "side" ? n : layout === "grid" ? Math.ceil(Math.sqrt(n)) : 1;
  host.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  host.style.gridTemplateRows = `repeat(${Math.ceil(n / cols)}, minmax(0, 1fr))`;
  panes.forEach((p, i) => {
    const on = vis.includes(p);
    // Single stacks every pane in one cell and hides the others with
    // visibility, not display: a WebGL canvas taken out of layout is torn
    // down and flashes white when it comes back (blink, ] / [).
    p.root.style.gridArea = single ? "1 / 1" : "";
    p.root.classList.toggle("pane-off", !on);
    const a = document.activeElement;
    if (!on && a instanceof HTMLElement && p.root.contains(a)) a.blur();
    p.root.classList.toggle("focus", panes.length > 1 && layout !== "single" && p === focus);
    renderPaneBar(p, i);
    if (on) {
      const v = paneView(p);
      if (v) {
        v.lastShown = ++viewClock;
        void ensureViewer(v);
      }
      if (!p.wasVisible) p.table?.refresh();
    }
    p.wasVisible = on;
  });
  enforceViewerBudget();
}

function paneChip(n: number): HTMLElement {
  const c = el("span", "pchip", String(n));
  c.title = `Pane ${n}`;
  return c;
}

function renderPaneBar(p: Pane, i: number): void {
  const multi = panes.length > 1;
  const sig = [i, panes.length, layout === "single", frameName(p.frame), p.hdu, p.part].join("|");
  if (sig === p.barSig) return;
  p.barSig = sig;
  const kids: HTMLElement[] = [];
  if (multi) kids.push(paneChip(i + 1));
  const title = el("span", "ptitle");
  title.append(document.createTextNode(`${frameName(p.frame)} `), el("span", "dim", `· ${partLabel(p.frame, p.hdu, p.part)}`));
  title.title = frameTip(p.frame);
  const ic = el("span", "pane-icon");
  ic.append(icon(kindIcon(p.frame, paneKind(p)), 15));
  kids.push(ic, title, el("span", "sp"));
  if (layout === "single" && multi) {
    panes.forEach((_, j) => {
      const b = el("button", "pnum" + (j === i ? " on" : ""), String(j + 1));
      b.title = `Show pane ${j + 1} (] and [ step through them)`;
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", () => {
        stopBlink(false);
        setFocus(panes[j]);
      });
      kids.push(b);
    });
  }
  if (multi) kids.push(iconButton("close", "Close this pane (the frame stays open)", () => closePane(p), "sm", 14));
  p.bar.replaceChildren(...kids);
}

/** The inspector follows the focused pane. */
function renderInspector(): void {
  const kind = focus ? paneKind(focus) : null;
  ui.ctx.replaceChildren();
  if (focus && kind) {
    const title = el("span", "ptitle");
    title.append(document.createTextNode(`${frameName(focus.frame)} `), el("span", "dim", `· ${partLabel(focus.frame, focus.hdu, focus.part)}`));
    ui.ctx.append(icon(kindIcon(focus.frame, kind), 15), title);
    if (panes.length > 1) ui.ctx.append(paneChip(panes.indexOf(focus) + 1));
  }
  ui.ctx.style.display = focus ? "" : "none";
  docks.render(kind);
  fillPanels();
}

/** Fill the panels on screen with the focused pane's state. */
function fillPanels(): void {
  syncDisplay();
  renderRgb();
  renderRegionLayerList();
  if (docks.isShown("selection")) regionProps.sync();
  if (docks.isShown("positions")) void refreshPositions();
  syncFindPanel();
  renderInfo();
}

function showLimits(lo: number, hi: number): void {
  for (const [inp, v] of [
    [ui.limLo, lo],
    [ui.limHi, hi],
  ] as const) {
    if (document.activeElement !== inp) inp.value = v.toPrecision(6);
  }
}

function showContrastBias(bias: number, contrast: number): void {
  const isDefault = Math.abs(bias - 0.5) < 1e-3 && Math.abs(contrast - 1) < 1e-3;
  ui.cbLabel.textContent = `bias ${bias.toFixed(2)} · contrast ${contrast.toFixed(2)}`;
  ui.cbReset.style.visibility = isDefault ? "hidden" : "";
}

function drawColorbar(name: string): void {
  const c = ui.colorbar;
  const cm = COLORMAPS.find((m) => m.name === name);
  const ctx = c.getContext("2d");
  if (!cm || !ctx) return;
  c.width = 256;
  c.height = 1;
  const img = ctx.createImageData(256, 1);
  for (let i = 0; i < 256; i++) {
    img.data[4 * i] = cm.rgb[3 * i];
    img.data[4 * i + 1] = cm.rgb[3 * i + 1];
    img.data[4 * i + 2] = cm.rgb[3 * i + 2];
    img.data[4 * i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

/** Display panel ← the focused image's viewer. */
function syncDisplay(): void {
  if (!docks.isShown("display")) return;
  const view = focusView();
  const v = view && !view.frame.composite ? view.viewer : null;
  if (!v) return;
  ui.colormap.value = v.getColormap();
  drawColorbar(v.getColormap());
  ui.stretch.value = v.getStretch();
  for (const [mode, b] of ui.scaleBtns) b.classList.toggle("on", v.getScaleMode() === mode);
  const [lo, hi] = v.getLimits();
  showLimits(lo, hi);
  hist.setLimits(lo, hi);
  const cb = v.getContrastBias();
  showContrastBias(cb.bias, cb.contrast);
  ensureHistogram();
}

/** Load histogram counts when the Display panel shows a different image. */
function ensureHistogram(): void {
  const view = focusView();
  if (!docks.isShown("display") || !view || view.frame.composite) return;
  const key = tableKey(view.frame.file.path, view.hdu);
  if (histLoadedFor === key) return;
  histLoadedFor = key;
  void hist.load(view.frame.file.path, view.hdu, view.viewer?.getLimits());
}

function renderRgb(): void {
  const f = focus?.frame;
  const comp = f?.composite;
  if (!f || !comp || !docks.isShown("rgb")) return;
  renderRgbPanel(ui.rgbBody, comp, {
    changed: (structural) => pushComposite(f, structural),
    rerender: () => renderRgb(),
  });
}

/** Positions panel ← the focused table (its columns, pick and overlay). */
async function refreshPositions(): Promise<void> {
  const t = focusTable();
  if (!t) return;
  let columns: TableColumn[];
  try {
    columns = await columnsOf(t.frame.file.path, t.hdu);
  } catch {
    return;
  }
  if (focusTable()?.key !== t.key) return; // focus moved meanwhile
  const opts = (): HTMLOptionElement[] =>
    columns.map((c) => {
      const o = el("option", "", c.name);
      o.value = String(c.index);
      return o;
    });
  ui.posA.replaceChildren(...opts());
  ui.posB.replaceChildren(...opts());
  const o = posOverrides.get(t.key);
  ui.posKind.value = o?.kind ?? "auto";
  const pc = positionColumns(columns, t.key);
  const sky = pc.raCol !== null && pc.decCol !== null;
  const a = sky ? pc.raCol : pc.xCol;
  const b = sky ? pc.decCol : pc.yCol;
  if (a !== null) ui.posA.value = String(a);
  if (b !== null) ui.posB.value = String(b);
  ui.posA.disabled = !o;
  ui.posB.disabled = !o;
  const on = overlay !== null && overlay.frame === t.frame && overlay.hdu === t.hdu;
  ui.overlayBtn.classList.toggle("on", on);
  ui.overlayBtn.title = on ? "Stop showing these sources on the images" : "Show this table's sources on every image";
  ui.overlayBtn.setAttribute("aria-label", ui.overlayBtn.title);
  ui.overlayStatus.textContent = on
    ? `${overlay?.total.toLocaleString()} sources shown`
    : a === null || b === null
      ? "no position columns found"
      : "not shown";
}

/** Positions panel → the focused table's manual position columns. */
function applyPosOverride(): void {
  const t = focusTable();
  if (!t) return;
  const kind = ui.posKind.value;
  if (kind === "auto") {
    posOverrides.delete(t.key);
  } else if (ui.posA.value !== "" && ui.posB.value !== "") {
    const a = Number(ui.posA.value);
    const b = Number(ui.posB.value);
    posOverrides.set(t.key, kind === "sky" ? { kind: "sky", raCol: a, decCol: b } : { kind: "pixel", xCol: a, yCol: b });
  }
  if (overlay && overlay.frame === t.frame && overlay.hdu === t.hdu) void startOverlay(t.frame, t.hdu);
  void refreshPositions();
}

function syncFindPanel(): void {
  for (const [shape, b] of ui.findShapeBtns) b.classList.toggle("on", shape === findShape);
}

/** Info panel: the focused pane's file and extension. */
function renderInfo(): void {
  if (!docks.isShown("info") || !focus) return;
  const f = focus.frame;
  const kv = el("div", "kv");
  const add = (k: string, v: string, cls = ""): void => {
    const val = el("span", cls, v);
    val.title = v;
    kv.append(el("span", "", k), val);
  };
  const c = f.composite;
  if (c) {
    add("Kind", `RGB composite, ${c.mode === "trilogy" ? "trilogy" : "3-color"}`);
    add("Bands", c.bands.map((b) => b.label).join(" + "));
    add("Mixed", `${c.bands.filter((b) => b.include).length} of ${c.bands.length}`);
    add("Grid", `${c.nx} × ${c.ny}${c.wcs ? ` · ${gridLabel(c)}` : ""}`);
  } else if (isDerivedPath(f.file.path)) {
    const h = f.file.hdus[0];
    add("Kind", "crossmatch result");
    add("Rows", (h?.nrows ?? 0).toLocaleString());
    add("Columns", String(h?.ncols ?? 0));
    add("Saved", "no: in memory; export it to keep it");
  } else {
    const h = f.file.hdus[focus.hdu];
    add("File", f.file.path, "wrap");
    add("Size", formatBytes(f.file.size));
    add("HDUs", String(f.file.hdus.length));
    add("Opened", `in ${f.file.open_ms.toFixed(1)} ms`);
    if (h) {
      add("Extension", `${h.index} ${h.name || (h.index === 0 ? "PRIMARY" : "(unnamed)")}`);
      add("Type", kindLabel(h));
      add("Data", hduDetail(h));
    }
  }
  ui.infoBody.replaceChildren(kv);
}

function syncTools(): void {
  const v = focusView()?.viewer ?? null;
  tools.sync({
    tool: regionTool,
    shape: createShape,
    enabled: focusView() !== null,
    canUndo: v?.canUndo() ?? false,
    canRedo: v?.canRedo() ?? false,
    hasSelection: v?.hasSelection() ?? false,
  });
}

function setTool(tool: RegionTool, shape: CreatableShape | null): void {
  regionTool = tool;
  if (shape) createShape = shape;
  const v = focusView()?.viewer;
  v?.setCreateShape(createShape);
  v?.setTool(regionTool);
  syncTools();
  syncMenu();
}

function syncDock(): void {
  for (const [l, b] of ui.layoutBtns) b.classList.toggle("on", l === layout);
  ui.blinkBtn.classList.toggle("on", blinkTimer !== undefined);
  ui.lockBtn.classList.toggle("on", lockMode !== "none");
  ui.lockBadge.textContent = lockMode === "none" ? "" : lockMode === "wcs" ? "sky" : "px";
  const tip = `Lock pan and zoom across image panes: off → sky (WCS, north up) → pixel. Now: ${
    lockMode === "none" ? "off" : lockMode === "wcs" ? "sky" : "pixel"
  }`;
  ui.lockBtn.title = tip;
  ui.lockBtn.setAttribute("aria-label", tip);
  for (const c of displayLockControls) c.sync(displayLocks);
  ui.fitBtn.disabled = focusView() === null;
  ui.inspectorBtn.classList.toggle("on", inspectorOn);
  const itip = `${inspectorOn ? "Hide" : "Show"} the inspector (⌥⌘0)`;
  ui.inspectorBtn.title = itip;
  ui.inspectorBtn.setAttribute("aria-label", itip);
  const table = focus !== null && paneKind(focus) === "table";
  ui.goto.placeholder = table ? "Find rows near  α δ" : "Go to  α δ";
}

function syncMenu(): void {
  const t = focusTable();
  menu?.sync({
    layout,
    tabs: getPref("frameTabs"),
    inspector: inspectorOn,
    lock: lockMode,
    displayLocks,
    tool: regionTool,
    frame: frames.length > 0,
    image: focusView() !== null,
    table: t !== null,
    panes: panes.length,
    overlay: overlay !== null && t !== null && overlay.frame === t.frame && overlay.hdu === t.hdu,
    markers: overlay !== null,
    hiddenPanels: new Set(docks.panels().filter((p) => p.hidden).map((p) => p.id)),
  });
}

function toggleInspector(): void {
  inspectorOn = !inspectorOn;
  localStorage.setItem("voyager.inspector", inspectorOn ? "1" : "0");
  ui.work.classList.toggle("no-inspector", !inspectorOn);
  syncDock();
  syncMenu();
}

// ---- keyboard and menu ----------------------------------------------------------

/** ⌘Z / ⇧⌘Z: a text field's own undo, the focused table's edits, or the
 *  focused image's region edits. */
function undoRedo(redo: boolean): void {
  const a = document.activeElement;
  if ((a instanceof HTMLInputElement && a.type !== "checkbox" && a.type !== "color") || a instanceof HTMLTextAreaElement) {
    document.execCommand(redo ? "redo" : "undo");
    return;
  }
  if (focus && paneKind(focus) === "table") {
    if (!redo) focus.table?.undoEdit();
    return;
  }
  const v = focusView()?.viewer;
  if (redo) v?.redo();
  else v?.undo();
}

const menuHost: AppMenuHost = {
  preferences: () => prefsPanel.open(),
  open: () => void openViaDialog(),
  close: () => closeFocused(),
  closeFrame: () => {
    if (focus) void closeFrame(focus.frame);
  },
  undo: () => undoRedo(false),
  redo: () => undoRedo(true),
  loadRegions: () => void loadRegionsViaDialog(),
  saveLayer: () => saveActiveLayer(),
  exportTable: (format) => void exportFocusedTable(format),
  layout: (l) => setLayout(l),
  showAllFrames: () => showAllFrames(),
  openAllExtensions: () => {
    if (focus) openAll(focus.frame);
  },
  fit: () => fitFocused(),
  tabs: (o) => setChoicePref("frameTabs", o),
  toggleInspector: () => toggleInspector(),
  goto: () => {
    ui.goto.focus();
    ui.goto.select();
  },
  blink: () => toggleBlink(),
  lock: (m) => setLock(m),
  displayLockAll: () => setDisplayLocks(toggledAll(displayLocks)),
  toggleDisplayLock: (part) => toggleDisplayLockPart(part, !displayLocks.has(part)),
  matchDisplay: (parts) => matchDisplay(parts ?? DISPLAY_PARTS),
  cyclePane: (d) => cyclePane(d),
  newRgb: () => void openRgbDialog(),
  tool: (t) => setTool(t, null),
  newLayer: () => newRegionLayer(),
  deleteRegions: () => focusView()?.viewer?.deleteSelected(),
  newXmatch: () => void openMatchPanel(),
  toggleOverlay: () => toggleOverlay(),
  clearMarkers: () => {
    clearOverlay();
    renderInspector();
    syncMenu();
  },
  togglePanel: (id) => docks.setHidden(id, !docks.isHidden(id)),
  resetPanels: () => docks.reset(),
};

/** ⌘ shortcuts the page handles itself only if the native menu couldn't be
 *  installed (otherwise the menu owns them). */
function menuFallback(e: KeyboardEvent): boolean {
  const k = e.key.toLowerCase();
  const map: Record<string, (() => void) | undefined> = {
    o: menuHost.open,
    w: e.shiftKey ? menuHost.closeFrame : menuHost.close,
    ",": menuHost.preferences,
    s: menuHost.saveLayer,
    "0": menuHost.fit,
    "1": () => setLayout("single"),
    "2": () => setLayout("side"),
    "3": () => setLayout("stack"),
    "4": () => setLayout("grid"),
    g: menuHost.goto,
    l: menuHost.loadRegions,
  };
  const fn = map[k];
  if (!fn) return false;
  fn();
  return true;
}

function onKey(e: KeyboardEvent): void {
  const t = document.activeElement;
  // Swatches, checkboxes and radios keep focus after a click but take no
  // text, so app shortcuts still apply.
  const nonText = t instanceof HTMLInputElement && ["color", "checkbox", "radio", "range", "button"].includes(t.type);
  const typing = (t instanceof HTMLInputElement && !nonText) || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement;
  const mod = e.metaKey || e.ctrlKey;
  if (!menu && mod && !e.altKey && menuFallback(e)) {
    e.preventDefault();
    return;
  }
  if (e.key === "Escape") {
    tabs.hidePopover();
    for (const id of ["match-panel", "rgb-dialog"]) {
      const d = document.getElementById(id);
      if (d && d.style.display !== "none") {
        d.style.display = "none";
        return;
      }
    }
    if (pinnedView && pinnedView !== focusView()) pinnedView.viewer?.escape();
    focusView()?.viewer?.escape();
    // The table's Esc also works with focus on a panel control.
    focusTable()?.pane.table?.escape();
    return;
  }
  if (typing) return;
  if (mod && !e.altKey && e.key.toLowerCase() === "z") {
    e.preventDefault();
    undoRedo(e.shiftKey);
    return;
  }
  if (mod || e.altKey) return;
  if (e.key === "Delete" || e.key === "Backspace") {
    e.preventDefault();
    focusView()?.viewer?.deleteSelected();
  } else if (e.key === "Enter") {
    focusView()?.viewer?.finishPolygonDraft();
  } else if (e.key === "]") {
    e.preventDefault();
    cyclePane(1);
  } else if (e.key === "[") {
    e.preventDefault();
    cyclePane(-1);
  } else if (e.key === "b") {
    toggleBlink();
  } else if (e.key === "g") {
    setLayout(layout === "grid" ? "single" : "grid");
  }
}

async function init(): Promise<void> {
  buildUi();
  prefsPanel = new PreferencesPanel(document.body);
  try {
    menu = await AppMenu.install(menuHost, docks.panels());
  } catch (err) {
    console.warn("native menu unavailable; the page handles ⌘ shortcuts:", err);
    menu = null;
  }
  renderAll();
  // Live open requests (double-click while running).
  await onOpenRequest((paths) => void openPaths(paths));
  // Files that arrived before the listener (launched by double-click), else
  // whatever the backend already has open (a dev hot reload).
  const pending = await takePendingOpens();
  const paths = pending.length > 0 ? pending : await listOpenFiles();
  await openPaths(paths);
}

window.addEventListener("DOMContentLoaded", () => void init());
