// Typed wrappers around the Tauri IPC surface. Keep all `invoke` calls here
// so the rest of the frontend deals only in typed functions.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { TrilogyStats } from "./render/trilogy";

export type HduKind = "image" | "bin_table" | "ascii_table" | "unknown";

export interface HduInfo {
  index: number;
  kind: HduKind;
  name: string | null;
  bitpix: number;
  shape: number[];
  header_offset: number;
  data_offset: number;
  data_len: number;
  ncards: number;
  nrows: number | null;
  ncols: number | null;
}

export interface FileSummary {
  path: string;
  size: number;
  hdus: HduInfo[];
  open_ms: number;
}

export type CardValue =
  | { type: "Str"; value: string }
  | { type: "Logical"; value: boolean }
  | { type: "Int"; value: number }
  | { type: "Float"; value: number }
  | { type: "Undefined" }
  | { type: "Raw"; value: string };

export interface HeaderCard {
  key: string;
  value: CardValue | null;
  comment: string | null;
  raw: string;
}

export function openFits(path: string): Promise<FileSummary> {
  return invoke<FileSummary>("open_fits", { path });
}

export function getHeader(path: string, hdu: number): Promise<HeaderCard[]> {
  return invoke<HeaderCard[]>("get_header", { path, hdu });
}

export function closeFits(path: string): Promise<void> {
  return invoke<void>("close_fits", { path });
}

/** Tile edge length in level pixels; must match tiles::TILE in Rust. */
export const TILE = 256;

export interface TileData {
  w: number;
  h: number;
  /** w*h f32 pixels, row-major, row 0 = lowest FITS row. */
  data: Float32Array;
}

/**
 * Binary tile fetch. Level L samples every 2^L-th image pixel; tile (0,0)
 * starts at image pixel (0,0). Payload: [u32 w, u32 h] LE + f32 LE pixels.
 */
export async function getTile(
  path: string,
  hdu: number,
  level: number,
  tx: number,
  ty: number,
): Promise<TileData> {
  const buf = await invoke<ArrayBuffer>("get_tile", { path, hdu, level, tx, ty });
  const head = new DataView(buf, 0, 8);
  const w = head.getUint32(0, true);
  const h = head.getUint32(4, true);
  return { w, h, data: new Float32Array(buf, 8, w * h) };
}

export type ScaleMode = "zscale" | "minmax";

export interface ScaleLimits {
  lo: number;
  hi: number;
}

export function getScaleLimits(
  path: string,
  hdu: number,
  mode: ScaleMode,
): Promise<ScaleLimits> {
  return invoke<ScaleLimits>("get_scale_limits", { path, hdu, mode });
}

export interface Readout {
  /** Pixel value; null = NaN/BLANK. */
  value: number | null;
  /** Sky position in degrees when the HDU has a usable WCS. */
  ra: number | null;
  dec: number | null;
  /** Pre-formatted sexagesimal "hh:mm:ss.sss ±dd:mm:ss.ss". */
  sky: string | null;
}

/** Pixel + sky readout at FITS 0-based (x, y). */
export function getReadout(
  path: string,
  hdu: number,
  x: number,
  y: number,
): Promise<Readout> {
  return invoke<Readout>("get_readout", { path, hdu, x, y });
}

export interface GotoResult {
  /** FITS 0-based fractional pixel of the requested sky position. */
  x: number;
  y: number;
  ra: number;
  dec: number;
}

/** Parse a coordinate query and locate it on the image (throws a
 *  user-facing message string on failure). */
export function resolveCoord(
  path: string,
  hdu: number,
  query: string,
): Promise<GotoResult> {
  return invoke<GotoResult>("resolve_coord", { path, hdu, query });
}

/** TAN WCS parameters snapshot (mirrors Rust `wcs::WcsParams`). Consumed by
 *  the frontend `Wcs` class for synchronous pix↔world (WCS-lock, catalog
 *  overlay). null = the HDU has no supported WCS. */
export interface WcsParams {
  crpix: [number, number];
  lon0: number;
  lat0: number;
  cd: [[number, number], [number, number]];
  cd_inv: [[number, number], [number, number]];
  lonpole: number;
  swapped: boolean;
  /** CTYPE had -SIP but the distortion is not applied (RGB won't reproject it). */
  sip_ignored?: boolean;
}

/** Fetch an HDU's WCS parameters, or null when it has no supported TAN WCS. */
export function getWcs(path: string, hdu: number): Promise<WcsParams | null> {
  return invoke<WcsParams | null>("get_wcs", { path, hdu });
}

/** A band's filter identity (fitsgl-style detection; header, else filename). */
export interface DetectedBand {
  filter: string;
  instrument: string;
  telescope: string;
  pivot_um: number;
  is_broadband: boolean;
}

export interface BandInfo {
  /** Trilogy stats (null for an empty/constant band, or when not requested). */
  stats: TrilogyStats | null;
  /** zscale limits over the same sample (simple-RGB defaults). */
  zscale: [number, number] | null;
  band: DetectedBand | null;
  bunit: string | null;
}

/** Band identity + (optionally) trilogy stats for RGB compositing. With
 *  stats, ~1M native pixels are grid-sampled (sparse rows, never the full
 *  array); without, it reads headers only. */
export function getBandInfo(path: string, hdu: number, withStats: boolean): Promise<BandInfo> {
  return invoke<BandInfo>("get_band_info", { path, hdu, withStats });
}

export interface Histogram {
  /** Binned range: the requested view, or the data range. */
  lo: number;
  hi: number;
  counts: number[];
  /** Finite min..max of the sample. */
  data_lo: number;
  data_hi: number;
}

/** Pixel-distribution histogram over the scale-limit spatial sample, binned
 *  over `range` (a zoomed view) or the sample's full min..max. */
export function getHistogram(
  path: string,
  hdu: number,
  bins: number,
  range: [number, number] | null = null,
): Promise<Histogram> {
  return invoke<Histogram>("get_histogram", { path, hdu, bins, range });
}

/** A region resolved to image-pixel space by the backend (FITS 0-based
 *  pixel-center coordinates; angles in degrees CCW from +x; ellipse
 *  rx/ry are semi-axes, box w/h full side lengths). */
export type PixelRegion = {
  include: boolean;
  color: string | null;
  width: number | null;
  dash: boolean;
  text: string | null;
  /** Point marker style ("circle", "cross", "x", …). */
  point: string | null;
  /** Frontend-only: the region layer (loaded file / untitled) this region
   *  belongs to. Never produced by the backend; stripped before saving. */
  layer?: number;
} & (
  | { shape: "circle"; x: number; y: number; r: number }
  | { shape: "annulus"; x: number; y: number; rin: number; rout: number }
  | { shape: "ellipse"; x: number; y: number; rx: number; ry: number; angle: number }
  | { shape: "box"; x: number; y: number; w: number; h: number; angle: number }
  | { shape: "polygon"; xs: number[]; ys: number[] }
  | { shape: "point"; x: number; y: number }
);

export interface RegionLoadResult {
  regions: PixelRegion[];
  warnings: string[];
}

/** Parse a DS9 .reg file and resolve it against one HDU's pixel grid. */
export function loadRegionFile(
  path: string,
  hdu: number,
  regionPath: string,
): Promise<RegionLoadResult> {
  return invoke<RegionLoadResult>("load_region_file", { path, hdu, regionPath });
}

export interface RegionSaveResult {
  count: number;
  warnings: string[];
}

/** Serialize the viewer's current (possibly edited) pixel regions to a .reg
 *  file. `frame` is "image" (pixels, exact) or "sky" (icrs; needs the HDU's
 *  WCS). Returns a count + warnings for shapes that couldn't be written. */
export function savePixelRegions(
  path: string,
  hdu: number,
  regions: PixelRegion[],
  frame: string,
  outPath: string,
): Promise<RegionSaveResult> {
  return invoke<RegionSaveResult>("save_pixel_regions", { path, hdu, regions, frame, outPath });
}

export interface RegionTransferResult {
  regions: PixelRegion[];
  warnings: string[];
  /** true = matched on the sky via both WCSs; false = copied in pixels. */
  sky: boolean;
}

/** Map one image's pixel regions onto another image's grid (layer "Copy
 *  to…"): via the sky when both HDUs have a WCS, else pixel-for-pixel. */
export function transferRegions(
  srcPath: string,
  srcHdu: number,
  dstPath: string,
  dstHdu: number,
  regions: PixelRegion[],
): Promise<RegionTransferResult> {
  return invoke<RegionTransferResult>("transfer_regions", { srcPath, srcHdu, dstPath, dstHdu, regions });
}

export async function pickRegionSavePath(defaultPath?: string): Promise<string | null> {
  const selected = await saveDialog({
    defaultPath,
    filters: [{ name: "DS9 regions", extensions: ["reg"] }],
  });
  return typeof selected === "string" ? selected : null;
}

/** Pick one or more .reg files (each becomes a region layer). */
export async function pickRegionFiles(): Promise<string[]> {
  const selected = await openDialog({
    multiple: true,
    directory: false,
    filters: [
      { name: "DS9 regions", extensions: ["reg"] },
      { name: "All files", extensions: ["*"] },
    ],
  });
  if (selected === null) return [];
  return Array.isArray(selected) ? selected : [selected];
}

export async function pickRegionFile(): Promise<string | null> {
  const selected = await openDialog({
    multiple: false,
    directory: false,
    filters: [
      { name: "DS9 regions", extensions: ["reg"] },
      { name: "All files", extensions: ["*"] },
    ],
  });
  return typeof selected === "string" ? selected : null;
}

// ---- tables (M4) ----------------------------------------------------------

export type ColKind = "logical" | "int" | "float" | "str" | "other";

export interface TableColumn {
  index: number;
  name: string;
  unit: string | null;
  tform: string;
  kind: ColKind;
  /** Element count (string length for text columns). */
  repeat: number;
  /** Scalar numeric/logical/string columns can drive a sort. */
  sortable: boolean;
  /** Cells can be typed into / pasted over (not vectors or INDEX columns). */
  editable: boolean;
}

/** One cell: a bare number/string/bool, or null for blank/NaN. */
export type TableCell = number | string | boolean | null;

export interface TablePage {
  rows: TableCell[][];
  /** Native (file) row index of each returned row. */
  index: number[];
}

export interface TableSort {
  col: number;
  desc: boolean;
}

export interface TableFilter {
  col: number;
  query: string;
}

/** Sky-region filter: rows whose (raCol, decCol) fall inside a circle of
 *  radius `radiusArcsec` (or a box of half-width `radiusArcsec`, north up)
 *  around (ra, dec). With no column sort, rows come out nearest first. */
export interface TableCone {
  raCol: number;
  decCol: number;
  ra: number;
  dec: number;
  radiusArcsec: number;
  shape: "circle" | "box";
}

export function tableColumns(path: string, hdu: number): Promise<TableColumn[]> {
  return invoke<TableColumn[]>("table_columns", { path, hdu });
}

/** Build the sort/filter view; returns the resulting row count. Must be
 *  called before tableRows whenever the sort/filters (or HDU) change.
 *  Per-column filters are ANDed; an empty list means unfiltered. */
export async function tableView(
  path: string,
  hdu: number,
  sort: TableSort | null,
  filters: TableFilter[],
  cone: TableCone | null = null,
): Promise<number> {
  const r = await invoke<{ nrows: number }>("table_view", { path, hdu, sort, filters, cone });
  return r.nrows;
}

/** A window of rows [start, start+count) in the current view order. */
export function tableRows(
  path: string,
  hdu: number,
  start: number,
  count: number,
): Promise<TablePage> {
  return invoke<TablePage>("table_rows", { path, hdu, start, count });
}

/** The current sort/filter view's position for a native row, or null if that
 *  row isn't present in the view (e.g. filtered out). Lets the image→row
 *  reverse link scroll to the right row without resetting sort/filter. */
export async function tableViewPos(
  path: string,
  hdu: number,
  nativeRow: number,
): Promise<number | null> {
  const r = await invoke<{ pos: number | null }>("table_view_pos", {
    path,
    hdu,
    nativeRow,
  });
  return r.pos;
}

/** View positions as inclusive [lo, hi] ranges. */
export type ViewRanges = Array<[number, number]>;

/** A session edit (the file on disk is never modified). Positions refer to
 *  the view `tableView` last built for this table. */
export type TableEditOp =
  | { kind: "deleteRows"; ranges: ViewRanges }
  | { kind: "clearCells"; ranges: ViewRanges; cols: number[] }
  | { kind: "moveRows"; ranges: ViewRanges; to: number }
  /** values[i][j] → view row `row + i`, column `cols[j]` ("" clears). */
  | { kind: "setCells"; row: number; cols: number[]; values: string[][] }
  | { kind: "addIndexColumn" };

export interface TableEditResult {
  count: number;
  columnsChanged: boolean;
  name: string | null;
  /** setCells: pasted rows past the end of the view (not applied). */
  dropped: number;
}

/** Apply a session edit; the cached view is invalidated (rebuild it). */
export function tableEdit(path: string, hdu: number, op: TableEditOp): Promise<TableEditResult> {
  return invoke<TableEditResult>("table_edit", { path, hdu, op });
}

/** The system clipboard as text (read natively — no WebKit paste prompt). */
export function clipboardText(): Promise<string> {
  return invoke<string>("clipboard_text");
}

/** Undo the table's last session edit. */
export function tableUndo(path: string, hdu: number): Promise<{ undone: boolean; columnsChanged: boolean }> {
  return invoke<{ undone: boolean; columnsChanged: boolean }>("table_undo", { path, hdu });
}

/** Whole numeric columns as f64 arrays (native row order; NaN for blank /
 *  non-numeric). Used to bulk-project catalog RA/Dec onto an image frame. */
export function tableColumnsF64(
  path: string,
  hdu: number,
  cols: number[],
): Promise<number[][]> {
  return invoke<number[][]>("table_columns_f64", { path, hdu, cols });
}

// ---- crossmatch (M5+) ------------------------------------------------------

/** Result of `xmatchTables`: the derived table's synthetic path (usable with
 *  every table API), its display name, and match statistics. */
export interface XmatchSummary {
  path: string;
  name: string;
  /** Result row count (depends on the join type). */
  nrows: number;
  /** Matched pairs, and the distinct A / B rows taking part in them. */
  matched: number;
  matchedA: number;
  matchedB: number;
  totalA: number;
  totalB: number;
  skippedA: number;
  skippedB: number;
  medianSepArcsec: number | null;
  /** Columns are A's (`ncolsA`), then B's, then Separation. */
  ncolsA: number;
  columns: TableColumn[];
}

/** TOPCAT pair-match modes: best for each A row, best for each B row,
 *  best one-to-one (symmetric), or every pair within the radius. */
export type XmatchMode = "best" | "best2" | "symmetric" | "all";
/** TOPCAT join types: 1 and 2, all from 1, all from 2, 1 or 2, 1 not 2,
 *  2 not 1. */
export type XmatchJoin = "1and2" | "all1" | "all2" | "1or2" | "1not2" | "2not1";

/** Crossmatch two open catalogs by sky position within `radiusArcsec`
 *  (TOPCAT pair match: `mode` picks the pairs, `join` which rows to keep;
 *  an unmatched side's cells are null). The result is a derived in-memory
 *  table served by all the table_* commands under the returned path. */
export function xmatchTables(args: {
  pathA: string;
  hduA: number;
  raColA: number;
  decColA: number;
  pathB: string;
  hduB: number;
  raColB: number;
  decColB: number;
  radiusArcsec: number;
  mode: XmatchMode;
  join: XmatchJoin;
}): Promise<XmatchSummary> {
  return invoke<XmatchSummary>("xmatch_tables", { ...args });
}

/** Export a table — real or derived, through the current sort/filter view
 *  when `useView` — as a standalone FITS BINTABLE: `cols` (indices, in that
 *  order) or every column when null. Returns rows written. */
export function exportTable(
  path: string,
  hdu: number,
  outPath: string,
  useView: boolean,
  cols: number[] | null = null,
): Promise<number> {
  return invoke<number>("export_table", { path, hdu, outPath, useView, cols });
}

/** Export a table as CSV: only `cols` (column indices, in that order),
 *  through the current sort/filter view when `useView`. Returns rows written. */
export function exportTableCsv(
  path: string,
  hdu: number,
  outPath: string,
  cols: number[],
  useView: boolean,
): Promise<number> {
  return invoke<number>("export_table_csv", { path, hdu, outPath, cols, useView });
}

/** Parse a coordinate string (sexagesimal or decimal degrees) into RA/Dec,
 *  with no WCS involved — for the table probe box on image-less catalogs. */
export function parseCoord(query: string): Promise<{ ra: number; dec: number }> {
  return invoke<{ ra: number; dec: number }>("parse_coord", { query });
}

export async function pickCsvSavePath(defaultPath?: string): Promise<string | null> {
  const selected = await saveDialog({
    defaultPath,
    filters: [{ name: "CSV", extensions: ["csv"] }],
  });
  return typeof selected === "string" ? selected : null;
}

export async function pickFitsSavePath(defaultPath?: string): Promise<string | null> {
  const selected = await saveDialog({
    defaultPath,
    filters: [{ name: "FITS", extensions: ["fits"] }],
  });
  return typeof selected === "string" ? selected : null;
}

export function takePendingOpens(): Promise<string[]> {
  return invoke<string[]>("take_pending_opens");
}

export function listOpenFiles(): Promise<string[]> {
  return invoke<string[]>("list_open_files");
}

/** Voyager → Preferences… (⌘,) in the native app menu. */
export function onOpenPreferences(handler: () => void): Promise<UnlistenFn> {
  return listen<null>("voyager://open-preferences", () => handler());
}

export function onOpenRequest(handler: (path: string) => void): Promise<UnlistenFn> {
  return listen<string>("voyager://open-request", (e) => handler(e.payload));
}

/** Pick one or more FITS files (⌘/⇧-click in the dialog for several). */
export async function pickFitsFiles(): Promise<string[]> {
  const selected = await openDialog({
    multiple: true,
    directory: false,
    filters: [
      { name: "FITS", extensions: ["fits", "fit", "fts", "fits.gz", "fits.fz"] },
      { name: "All files", extensions: ["*"] },
    ],
  });
  if (selected === null) return [];
  return Array.isArray(selected) ? selected : [selected];
}
