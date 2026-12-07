// Catalog positions (M5 linking): which columns of a table hold a source's
// position — RA/Dec in degrees, or X/Y pixels — by column-name heuristics or
// a manual pick, and projecting rows onto an image. Pure; no DOM, no state.

import type { TableCell, TableColumn } from "./api";
import type { Wcs } from "./render/wcs";

export const RA_NAMES = new Set([
  "ra", "raj2000", "ra_icrs", "alpha", "alpha_j2000", "alphawin_j2000",
  "cen_ra", "sky_centroid_ra", "right_ascension", "ra_deg",
]);
export const DEC_NAMES = new Set([
  "dec", "dej2000", "dec_icrs", "delta", "delta_j2000", "deltawin_j2000",
  "cen_dec", "sky_centroid_dec", "declination", "dec_deg",
]);
export const X_NAMES = new Set(["x", "xcentroid", "x_image", "xwin_image", "xcen", "x_pix", "xpix"]);
export const Y_NAMES = new Set(["y", "ycentroid", "y_image", "ywin_image", "ycen", "y_pix", "ypix"]);

/** Manual position-column choice: RA/Dec (sky) or X/Y (pixel) column
 *  indices, set in the Positions panel. */
export type PosOverride =
  | { kind: "sky"; raCol: number; decCol: number }
  | { kind: "pixel"; xCol: number; yCol: number };

export type RowPosition = { kind: "sky"; ra: number; dec: number } | { kind: "pixel"; x: number; y: number };

/** Heuristic name key: lowercased, with a crossmatch `_1`/`_2` suffix
 *  stripped so joined tables (RA_1, DEC_2, …) still auto-detect. */
export function heurName(name: string): string {
  const n = name.toLowerCase();
  return n.endsWith("_1") || n.endsWith("_2") ? n.slice(0, -2) : n;
}

/** Index of the first column whose (lowercased, `_1`/`_2`-stripped) name is
 *  in `names`, or null. */
export function findColIndex(columns: TableColumn[], names: Set<string>): number | null {
  const c = columns.find((col) => names.has(heurName(col.name)));
  return c ? c.index : null;
}

/** First column (by index) whose name is in `names` and whose cell value is
 *  a finite number: that value, or null. */
function findNumericCol(cells: TableCell[], columns: TableColumn[], names: Set<string>): number | null {
  for (const c of columns) {
    if (!names.has(heurName(c.name))) continue;
    const v = cells[c.index];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

/** Read a row's position from manually-picked columns (no name matching). */
function overridePosition(cells: TableCell[], override: PosOverride): RowPosition | null {
  const [a, b] = override.kind === "sky" ? [override.raCol, override.decCol] : [override.xCol, override.yCol];
  const va = cells[a];
  const vb = cells[b];
  if (typeof va !== "number" || typeof vb !== "number" || !Number.isFinite(va) || !Number.isFinite(vb)) {
    return null;
  }
  return override.kind === "sky" ? { kind: "sky", ra: va, dec: vb } : { kind: "pixel", x: va, y: vb };
}

/** Detect a row's position: a manual column override if set, else RA/Dec
 *  (degrees) preferred, else X/Y pixels, by name heuristic. */
export function rowPosition(cells: TableCell[], columns: TableColumn[], override: PosOverride | null): RowPosition | null {
  if (override) return overridePosition(cells, override);
  const ra = findNumericCol(cells, columns, RA_NAMES);
  const dec = findNumericCol(cells, columns, DEC_NAMES);
  if (ra !== null && dec !== null) return { kind: "sky", ra, dec };
  const x = findNumericCol(cells, columns, X_NAMES);
  const y = findNumericCol(cells, columns, Y_NAMES);
  if (x !== null && y !== null) return { kind: "pixel", x, y };
  return null;
}

/** Project catalog rows onto one image: through its WCS (RA/Dec) or, when no
 *  sky mapping is available, its X/Y pixel columns (FITS 1-based). Returns
 *  flat [x0,y0,x1,y1,…] pairs + a parallel native-row-index array (for the
 *  marker→row link), or null if nothing landed. */
export function projectRows(
  wcs: Wcs | null,
  ra: number[] | null,
  dec: number[] | null,
  xs: number[] | null,
  ys: number[] | null,
): { pts: Float64Array; rows: Int32Array } | null {
  const sky = wcs !== null && ra !== null && dec !== null ? { wcs, ra, dec } : null;
  const pix = !sky && xs !== null && ys !== null ? { xs, ys } : null;
  const n = sky ? sky.ra.length : pix ? pix.xs.length : 0;
  if (n === 0) return null;
  const pts = new Float64Array(n * 2);
  const rows = new Int32Array(n);
  let k = 0;
  for (let i = 0; i < n; i++) {
    let px: number;
    let py: number;
    if (sky) {
      if (!Number.isFinite(sky.ra[i]) || !Number.isFinite(sky.dec[i])) continue;
      const p = sky.wcs.worldToPix(sky.ra[i], sky.dec[i]);
      if (!p) continue;
      px = p[0];
      py = p[1];
    } else if (pix) {
      if (!Number.isFinite(pix.xs[i]) || !Number.isFinite(pix.ys[i])) continue;
      px = pix.xs[i] - 1; // FITS 1-based → 0-based
      py = pix.ys[i] - 1;
    } else {
      continue;
    }
    pts[k * 2] = px;
    pts[k * 2 + 1] = py;
    rows[k] = i;
    k++;
  }
  if (k === 0) return null;
  return { pts: pts.subarray(0, k * 2), rows: rows.subarray(0, k) };
}
