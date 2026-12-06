pub mod fits;
pub mod regions;
pub mod rgb;
pub mod table;
pub mod tiles;
pub mod wcs;
pub mod xmatch;

use fits::FitsFile;
use serde::Serialize;
use table::RowSource;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{Emitter, Manager, State};

/// Open files stay in state so their mmaps remain valid across commands.
/// Arc lets tile extraction run outside the map lock (parallel requests).
#[derive(Default)]
struct AppState {
    files: Mutex<HashMap<String, Arc<FitsFile>>>,
    /// Paths received (via file association or argv) before the frontend
    /// was ready to handle them.
    pending_opens: Mutex<Vec<String>>,
    /// Last-built table sort/filter view (see `table_view`/`table_rows`).
    table_view: Mutex<Option<TableView>>,
    /// Materialized-column LRU (see `table::cache`): extracting a column is
    /// a full-file scan on row-major FITS, so it must happen once per column,
    /// not on every sort/filter change. Arc so `table_view`'s blocking task
    /// can use it without borrowing app state.
    col_cache: Arc<Mutex<table::cache::ColCache>>,
    /// Derived (crossmatch) tables, keyed by their synthetic
    /// `voyager-derived://N` path. Parents are pinned by Arc so a derived
    /// table keeps working even if its source file is closed.
    derived: Mutex<HashMap<String, Arc<DerivedDef>>>,
    derived_seq: std::sync::atomic::AtomicU64,
    /// Session edits per table (`path#hdu`): deleted rows, custom row
    /// order, cleared cells, index columns — plus undo snapshots.
    edits: Mutex<HashMap<String, TableEdits>>,
}

/// One table's current edits and the states to return to on undo.
#[derive(Default)]
struct TableEdits {
    cur: Arc<table::edit::EditState>,
    undo: Vec<Arc<table::edit::EditState>>,
}

/// Undo depth per table (snapshots; a custom row order is 8 B/row).
const MAX_UNDO: usize = 100;

fn edit_key(path: &str, hdu: usize) -> String {
    // Derived tables ignore the HDU index; normalise so edits always match.
    if path.starts_with(DERIVED_SCHEME) {
        format!("{path}#0")
    } else {
        format!("{path}#{hdu}")
    }
}

/// The current edits of a table (empty if never edited).
fn edits_for(state: &State<'_, AppState>, path: &str, hdu: usize) -> Arc<table::edit::EditState> {
    state
        .edits
        .lock()
        .unwrap()
        .get(&edit_key(path, hdu))
        .map(|e| e.cur.clone())
        .unwrap_or_default()
}

/// A crossmatch result: the two parent tables plus the join row list —
/// ~24 bytes per matched row, never the data (cells are answered through the
/// parents' mmaps by `table::join::Joined`).
struct DerivedDef {
    name: String,
    left: (Arc<FitsFile>, usize),
    right: (Arc<FitsFile>, usize),
    rows: Vec<table::join::JoinRow>,
}

const DERIVED_SCHEME: &str = "voyager-derived://";

/// Address a table by (path, hdu): a real FITS HDU, or a derived table by
/// its synthetic path (hdu ignored). Send-able into blocking tasks.
enum TableHandle {
    Fits(Arc<FitsFile>, usize),
    Derived(Arc<DerivedDef>),
}

impl TableHandle {
    fn open(&self) -> Result<OpenTable<'_>, String> {
        match self {
            TableHandle::Fits(file, hdu) => Ok(OpenTable::Fits(table::Table::open(file, *hdu)?)),
            TableHandle::Derived(d) => {
                let left = table::Table::open(&d.left.0, d.left.1)?;
                let right = table::Table::open(&d.right.0, d.right.1)?;
                Ok(OpenTable::Joined(table::join::Joined::new(left, right, &d.rows)))
            }
        }
    }
}

/// A live table view borrowing from its handle; commands use it uniformly
/// through the `RowSource` trait.
enum OpenTable<'h> {
    Fits(table::Table<'h>),
    Joined(table::join::Joined<'h, 'h, 'h>),
}

impl<'h> RowSource for OpenTable<'h> {
    fn columns(&self) -> &[table::Column] {
        match self {
            OpenTable::Fits(t) => t.columns(),
            OpenTable::Joined(j) => j.columns(),
        }
    }

    fn nrows(&self) -> u64 {
        match self {
            OpenTable::Fits(t) => RowSource::nrows(t),
            OpenTable::Joined(j) => RowSource::nrows(j),
        }
    }

    fn cell(&self, col: usize, row: u64) -> table::Cell {
        match self {
            OpenTable::Fits(t) => RowSource::cell(t, col, row),
            OpenTable::Joined(j) => RowSource::cell(j, col, row),
        }
    }

    // The extraction methods MUST be forwarded, not left to trait defaults:
    // the defaults loop `cell()` per row, which silently bypasses `Table`'s
    // streaming scan and demand-faults the whole file through the mmap — the
    // cold-sort/crossmatch "hang" on multi-GB catalogs.
    fn extract_column(&self, col: usize) -> Vec<table::Cell> {
        match self {
            OpenTable::Fits(t) => RowSource::extract_column(t, col),
            OpenTable::Joined(j) => RowSource::extract_column(j, col),
        }
    }

    fn extract_columns(&self, cols: &[usize]) -> Vec<Vec<table::Cell>> {
        match self {
            OpenTable::Fits(t) => RowSource::extract_columns(t, cols),
            OpenTable::Joined(j) => RowSource::extract_columns(j, cols),
        }
    }

    fn column_f64(&self, col: usize) -> Vec<f64> {
        match self {
            OpenTable::Fits(t) => RowSource::column_f64(t, col),
            OpenTable::Joined(j) => RowSource::column_f64(j, col),
        }
    }

    fn columns_f64(&self, cols: &[usize]) -> Vec<Vec<f64>> {
        match self {
            OpenTable::Fits(t) => RowSource::columns_f64(t, cols),
            OpenTable::Joined(j) => RowSource::columns_f64(j, cols),
        }
    }
}

fn resolve_table(
    state: &State<'_, AppState>,
    path: &str,
    hdu: usize,
) -> Result<TableHandle, String> {
    if path.starts_with(DERIVED_SCHEME) {
        let d = state
            .derived
            .lock()
            .unwrap()
            .get(path)
            .cloned()
            .ok_or("derived table not open")?;
        Ok(TableHandle::Derived(d))
    } else {
        Ok(TableHandle::Fits(lookup(state, path)?, hdu))
    }
}

/// A cached table row-order permutation, keyed by the file+HDU it belongs to.
/// `order` is `None` for the identity view (unsorted, unfiltered).
struct TableView {
    path: String,
    hdu: usize,
    order: Option<Vec<u64>>,
}

#[derive(Serialize)]
struct FileSummary {
    path: String,
    size: u64,
    hdus: Vec<fits::HduInfo>,
    /// Time spent in FitsFile::open, milliseconds.
    open_ms: f64,
}

#[tauri::command]
fn open_fits(path: String, state: State<'_, AppState>) -> Result<FileSummary, String> {
    let t0 = Instant::now();
    let file = FitsFile::open(std::path::Path::new(&path)).map_err(|e| e.to_string())?;
    let open_ms = t0.elapsed().as_secs_f64() * 1e3;
    eprintln!(
        "[voyager] open_fits {} — {} HDUs in {:.1} ms",
        path,
        file.hdus.len(),
        open_ms
    );
    let summary = FileSummary {
        path: path.clone(),
        size: file.size,
        hdus: file.hdus.clone(),
        open_ms,
    };
    state.files.lock().unwrap().insert(path, Arc::new(file));
    Ok(summary)
}

fn lookup(state: &State<'_, AppState>, path: &str) -> Result<Arc<FitsFile>, String> {
    state
        .files
        .lock()
        .unwrap()
        .get(path)
        .cloned()
        .ok_or_else(|| "file not open".to_string())
}

/// Binary tile fetch: [u32 w, u32 h] little-endian, then w*h f32 LE pixels
/// (row-major, row 0 = lowest FITS row). Async so extraction (which may
/// fault mmap pages in from disk) runs off the main thread.
#[tauri::command]
async fn get_tile(
    path: String,
    hdu: usize,
    level: u32,
    tx: u32,
    ty: u32,
    state: State<'_, AppState>,
) -> Result<tauri::ipc::Response, String> {
    let file = lookup(&state, &path)?;
    let t0 = Instant::now();
    let tile = tauri::async_runtime::spawn_blocking(move || {
        tiles::extract_tile(&file, hdu, level, tx, ty)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    eprintln!(
        "[voyager] tile L{level} ({tx},{ty}) {}x{} in {:.1} ms",
        tile.w,
        tile.h,
        t0.elapsed().as_secs_f64() * 1e3
    );

    let mut buf = Vec::with_capacity(8 + tile.data.len() * 4);
    buf.extend_from_slice(&tile.w.to_le_bytes());
    buf.extend_from_slice(&tile.h.to_le_bytes());
    for v in &tile.data {
        buf.extend_from_slice(&v.to_le_bytes());
    }
    Ok(tauri::ipc::Response::new(buf))
}

#[derive(Serialize)]
struct ScaleLimits {
    lo: f64,
    hi: f64,
}

/// Display scale limits. `mode` is "zscale" or "minmax"; large images are
/// sampled (see tiles::gather_values) so this stays fast on multi-GB files.
#[tauri::command]
async fn get_scale_limits(
    path: String,
    hdu: usize,
    mode: String,
    state: State<'_, AppState>,
) -> Result<ScaleLimits, String> {
    let file = lookup(&state, &path)?;
    let t0 = Instant::now();
    let mode_label = mode.clone();
    let limits = tauri::async_runtime::spawn_blocking(move || -> Result<(f64, f64), String> {
        // ~200k samples: two orders more than zscale's nsamples=1000 keeps
        // limits stable, while touching few enough pages that a cold 5 GiB
        // mosaic stays well inside the 1 s first-render budget.
        let values =
            tiles::gather_values(&file, hdu, 200_000).map_err(|e| e.to_string())?;
        let result = match mode.as_str() {
            "zscale" => tiles::zscale::zscale(&values, &tiles::zscale::ZScaleParams::default()),
            "minmax" => tiles::zscale::minmax(&values),
            other => return Err(format!("unknown scale mode: {other}")),
        };
        result.ok_or_else(|| "image has no finite pixels".to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    eprintln!(
        "[voyager] scale_limits {mode_label} = ({:.6}, {:.6}) in {:.1} ms",
        limits.0,
        limits.1,
        t0.elapsed().as_secs_f64() * 1e3
    );
    Ok(ScaleLimits {
        lo: limits.0,
        hi: limits.1,
    })
}

#[derive(Serialize)]
struct Readout {
    /// Pixel value; None = NaN/BLANK (JSON has no NaN).
    value: Option<f64>,
    /// Sky position in degrees, when the HDU has a usable WCS.
    ra: Option<f64>,
    dec: Option<f64>,
    /// Pre-formatted sexagesimal "hh:mm:ss.sss ±dd:mm:ss.ss".
    sky: Option<String>,
}

/// Pixel readout at FITS 0-based (x, y), with sky coordinates when the HDU
/// carries a supported WCS (integer pixel coordinate = pixel center).
#[tauri::command]
fn get_readout(
    path: String,
    hdu: usize,
    x: u64,
    y: u64,
    state: State<'_, AppState>,
) -> Result<Readout, String> {
    let file = lookup(&state, &path)?;
    let v = tiles::pixel_at(&file, hdu, x, y).map_err(|e| e.to_string())?;
    let info = file.hdu(hdu).map_err(|e| e.to_string())?;
    let sky = wcs::Wcs::from_header(&info.header).map(|w| w.pix_to_world(x as f64, y as f64));
    Ok(Readout {
        value: if v.is_nan() { None } else { Some(v) },
        ra: sky.map(|(ra, _)| ra),
        dec: sky.map(|(_, dec)| dec),
        sky: sky.map(|(ra, dec)| {
            format!("{} {}", wcs::coords::fmt_ra_hms(ra), wcs::coords::fmt_dec_dms(dec))
        }),
    })
}

#[derive(Serialize)]
struct GotoResult {
    /// FITS 0-based fractional pixel of the requested sky position.
    x: f64,
    y: f64,
    ra: f64,
    dec: f64,
}

/// Parse a coordinate query ("150.116 2.206", "10:00:27.9 +02:12:20", …)
/// and locate it on the image. Errors are user-facing messages.
#[tauri::command]
fn resolve_coord(
    path: String,
    hdu: usize,
    query: String,
    state: State<'_, AppState>,
) -> Result<GotoResult, String> {
    let file = lookup(&state, &path)?;
    let info = file.hdu(hdu).map_err(|e| e.to_string())?;
    let (ra, dec) = wcs::coords::parse_coord(&query)?;
    let w = wcs::Wcs::from_header(&info.header)
        .ok_or_else(|| "this HDU has no supported WCS (TAN)".to_string())?;
    let (x, y) = w
        .world_to_pix(ra, dec)
        .ok_or_else(|| "coordinate is on the far side of the sky".to_string())?;
    Ok(GotoResult { x, y, ra, dec })
}

#[derive(Serialize)]
struct ParsedCoord {
    ra: f64,
    dec: f64,
}

/// Parse a coordinate string (sexagesimal or decimal degrees) without
/// touching any WCS — the table probe box works on catalogs that have no
/// image, where `resolve_coord`'s pixel mapping is impossible.
#[tauri::command]
fn parse_coord(query: String) -> Result<ParsedCoord, String> {
    let (ra, dec) = wcs::coords::parse_coord(&query)?;
    Ok(ParsedCoord { ra, dec })
}

/// The HDU's TAN WCS parameters for the frontend to run pix↔world locally
/// (multi-frame WCS-lock, catalog overlay projection). None = no supported
/// WCS on this HDU (the frontend then falls back to pixel-space behavior).
#[tauri::command]
fn get_wcs(
    path: String,
    hdu: usize,
    state: State<'_, AppState>,
) -> Result<Option<wcs::WcsParams>, String> {
    let file = lookup(&state, &path)?;
    let info = file.hdu(hdu).map_err(|e| e.to_string())?;
    Ok(wcs::Wcs::from_header(&info.header).map(|w| w.params()))
}

#[derive(Serialize)]
struct Histogram {
    /// Binned range (the requested view, or the data range).
    lo: f64,
    hi: f64,
    counts: Vec<u32>,
    /// Finite min..max of the sample (the "full" view).
    data_lo: f64,
    data_hi: f64,
}

/// Pixel-distribution histogram over the same spatial sample used for scale
/// limits. Bins span `range` (a zoomed histogram view) when given, else the
/// sample's finite min..max.
#[tauri::command]
async fn get_histogram(
    path: String,
    hdu: usize,
    bins: usize,
    range: Option<(f64, f64)>,
    state: State<'_, AppState>,
) -> Result<Histogram, String> {
    let file = lookup(&state, &path)?;
    let t0 = Instant::now();
    let hist = tauri::async_runtime::spawn_blocking(move || -> Result<Histogram, String> {
        let values = tiles::gather_values(&file, hdu, 200_000).map_err(|e| e.to_string())?;
        let (data_lo, data_hi) =
            tiles::zscale::minmax(&values).ok_or_else(|| "image has no finite pixels".to_string())?;
        let (lo, hi) = match range {
            Some((a, b)) if a.is_finite() && b.is_finite() && b > a => (a, b),
            _ => (data_lo, data_hi),
        };
        let counts = tiles::histogram(&values, bins, lo, hi);
        Ok(Histogram { lo, hi, counts, data_lo, data_hi })
    })
    .await
    .map_err(|e| e.to_string())??;
    eprintln!(
        "[voyager] histogram {bins} bins in {:.1} ms",
        t0.elapsed().as_secs_f64() * 1e3
    );
    Ok(hist)
}

/// Everything an RGB composite needs to know about one band, computed once
/// when the composite is built (frontend caches it per path#hdu).
#[derive(Serialize)]
struct BandInfo {
    /// Trilogy stats (median / MAD sigma / bright-tail percentiles); None for
    /// an empty or constant band.
    stats: Option<rgb::TrilogyStats>,
    /// zscale limits over the same sample (simple-RGB default limits).
    zscale: Option<(f64, f64)>,
    /// Filter identity + pivot wavelength (header, else filename), for
    /// blue→red default weights. None = unrecognized.
    band: Option<rgb::DetectedBand>,
    /// BUNIT (extension, else primary), to warn when bands' units differ.
    bunit: Option<String>,
}

/// Per-band stats + identity for RGB compositing. Trilogy needs native-
/// resolution samples (block-sampled levels would bias the noise), so this
/// grid-samples ~1M native pixels: sparse rows only, never the full array.
#[tauri::command]
async fn get_band_info(
    path: String,
    hdu: usize,
    with_stats: bool,
    state: State<'_, AppState>,
) -> Result<BandInfo, String> {
    let file = lookup(&state, &path)?;
    let t0 = Instant::now();
    let info = tauri::async_runtime::spawn_blocking(move || -> Result<BandInfo, String> {
        // Header-only (instant) unless stats are asked for: the RGB dialog
        // labels bands by filter before the user commits to sampling them.
        let (stats, zscale) = if with_stats {
            let values =
                tiles::gather_values(&file, hdu, 1_000_000).map_err(|e| e.to_string())?;
            (
                rgb::trilogy_stats(&values),
                tiles::zscale::zscale(&values, &tiles::zscale::ZScaleParams::default()),
            )
        } else {
            (None, None)
        };
        let ext = &file.hdu(hdu).map_err(|e| e.to_string())?.header;
        let prim = &file.hdu(0).map_err(|e| e.to_string())?.header;
        let headers = [ext, prim];
        let name = std::path::Path::new(&path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let band = rgb::detect_band(&headers).or_else(|| rgb::detect_band_from_filename(&name));
        let bunit = headers
            .iter()
            .find_map(|h| h.get_str("BUNIT"))
            .map(|s| s.trim().to_string());
        Ok(BandInfo { stats, zscale, band, bunit })
    })
    .await
    .map_err(|e| e.to_string())??;
    eprintln!(
        "[voyager] band_info #{hdu} in {:.1} ms",
        t0.elapsed().as_secs_f64() * 1e3
    );
    Ok(info)
}

#[derive(Serialize)]
struct RegionLoadResult {
    regions: Vec<regions::PixelRegion>,
    warnings: Vec<String>,
}

/// Parse a DS9 .reg file and resolve it to pixel space for one HDU (sky
/// regions go through the HDU's WCS). Unsupported content comes back as
/// warnings, not errors — partial loads are normal for DS9 files.
#[tauri::command]
fn load_region_file(
    path: String,
    hdu: usize,
    region_path: String,
    state: State<'_, AppState>,
) -> Result<RegionLoadResult, String> {
    let file = lookup(&state, &path)?;
    let info = file.hdu(hdu).map_err(|e| e.to_string())?;
    let wcs = wcs::Wcs::from_header(&info.header);
    let text = std::fs::read_to_string(&region_path)
        .map_err(|e| format!("cannot read {region_path}: {e}"))?;
    let parsed = regions::parse::parse(&text);
    let mut warnings = parsed.warnings;
    let mut out = Vec::new();
    for (i, region) in parsed.regions.iter().enumerate() {
        match region.to_pixel(wcs.as_ref()) {
            Ok(pix) => out.push(pix),
            Err(e) => warnings.push(format!("region {}: {e}", i + 1)),
        }
    }
    eprintln!(
        "[voyager] regions {} — {} loaded, {} warnings",
        region_path,
        out.len(),
        warnings.len()
    );
    Ok(RegionLoadResult { regions: out, warnings })
}

#[derive(Serialize)]
struct RegionSaveResult {
    count: usize,
    warnings: Vec<String>,
}

/// Serialize the viewer's current (edited/created) pixel regions to a .reg
/// file in the chosen frame. Unlike `save_region_file` this does not re-parse
/// the source file — it writes the in-memory regions, so edits are preserved.
/// Sky frame needs the HDU's WCS; per-region failures come back as warnings.
#[tauri::command]
fn save_pixel_regions(
    path: String,
    hdu: usize,
    regions: Vec<regions::PixelRegion>,
    frame: String,
    out_path: String,
    state: State<'_, AppState>,
) -> Result<RegionSaveResult, String> {
    let file = lookup(&state, &path)?;
    let info = file.hdu(hdu).map_err(|e| e.to_string())?;
    let wcs = wcs::Wcs::from_header(&info.header);
    let (text, warnings) =
        regions::write::write_pixel_regions(&regions, &frame, wcs.as_ref())?;
    std::fs::write(&out_path, text).map_err(|e| format!("cannot write {out_path}: {e}"))?;
    let count = regions.len() - warnings.len();
    eprintln!(
        "[voyager] regions saved (edited) → {} ({} in {} frame, {} warnings)",
        out_path,
        count,
        frame,
        warnings.len()
    );
    Ok(RegionSaveResult { count, warnings })
}

#[derive(Serialize)]
struct RegionTransferResult {
    regions: Vec<regions::PixelRegion>,
    warnings: Vec<String>,
    /// true = matched on the sky via both WCSs; false = pixel copy.
    sky: bool,
}

/// Map one image's pixel regions onto another image's pixel grid (layer
/// "Copy to…"): through the sky when both HDUs have a WCS, else as-is.
#[tauri::command]
fn transfer_regions(
    src_path: String,
    src_hdu: usize,
    dst_path: String,
    dst_hdu: usize,
    regions: Vec<regions::PixelRegion>,
    state: State<'_, AppState>,
) -> Result<RegionTransferResult, String> {
    let src = lookup(&state, &src_path)?;
    let dst = lookup(&state, &dst_path)?;
    let sw = wcs::Wcs::from_header(&src.hdu(src_hdu).map_err(|e| e.to_string())?.header);
    let dw = wcs::Wcs::from_header(&dst.hdu(dst_hdu).map_err(|e| e.to_string())?.header);
    let (regions, warnings, sky) = regions::transfer(&regions, sw.as_ref(), dw.as_ref());
    Ok(RegionTransferResult { regions, warnings, sky })
}

/// Column metadata for a table HDU (names, units, kinds, sortability).
/// Serves derived (crossmatch) tables too, like every table command.
#[tauri::command]
fn table_columns(
    path: String,
    hdu: usize,
    state: State<'_, AppState>,
) -> Result<Vec<table::Column>, String> {
    let handle = resolve_table(&state, &path, hdu)?;
    let t = handle.open()?;
    Ok(edits_for(&state, &path, hdu).columns(t.columns()))
}

#[derive(serde::Deserialize)]
struct SortReq {
    col: usize,
    desc: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConeReq {
    ra_col: usize,
    dec_col: usize,
    ra: f64,
    dec: f64,
    radius_arcsec: f64,
    /// "circle" or "box".
    shape: String,
}

#[derive(serde::Deserialize)]
struct FilterReq {
    col: usize,
    query: String,
}

#[derive(Serialize)]
struct ViewResult {
    /// Number of rows in the resulting view (post-filter).
    nrows: u64,
}

/// Fetch columns as cached cell arrays, extracting every cache miss in a
/// single sequential scan (see `Table::extract_columns` — never per-cell
/// mmap faulting). Returns the columns in request order; `hits` records
/// "hit"/"miss" per column for the perf log. The cache lock is never held
/// across a scan, so concurrent views on other files aren't blocked.
fn cached_columns<T: RowSource>(
    cache: &Mutex<table::cache::ColCache>,
    t: &T,
    path: &str,
    hdu: usize,
    cols: &[usize],
    hits: &mut Vec<&'static str>,
) -> Vec<Arc<Vec<table::Cell>>> {
    let mut out: Vec<Option<Arc<Vec<table::Cell>>>> = vec![None; cols.len()];
    let mut misses: Vec<usize> = Vec::new();
    {
        let mut c = cache.lock().unwrap();
        for (i, &col) in cols.iter().enumerate() {
            match c.get(&(path.to_string(), hdu, col)) {
                Some(cells) => {
                    out[i] = Some(cells);
                    hits.push("hit");
                }
                None => {
                    misses.push(col);
                    hits.push("miss");
                }
            }
        }
    }
    if !misses.is_empty() {
        let extracted = t.extract_columns(&misses);
        let mut c = cache.lock().unwrap();
        for (col, cells) in misses.iter().zip(extracted) {
            let cells = Arc::new(cells);
            c.insert((path.to_string(), hdu, *col), cells.clone());
            for (i, &want) in cols.iter().enumerate() {
                if want == *col && out[i].is_none() {
                    out[i] = Some(cells.clone());
                }
            }
        }
    }
    out.into_iter().map(Option::unwrap).collect()
}

/// `cached_columns` seen through a table's edits: source columns come from
/// the cache (raw) and get cleared cells blanked; generated index columns
/// are synthesized. Same order/`hits` contract.
#[allow(clippy::too_many_arguments)]
fn edited_columns<T: RowSource>(
    cache: &Mutex<table::cache::ColCache>,
    t: &T,
    edits: &table::edit::EditState,
    path: &str,
    hdu: usize,
    cols: &[usize],
    hits: &mut Vec<&'static str>,
) -> Vec<Arc<Vec<table::Cell>>> {
    let n_src = t.columns().len();
    let src: Vec<usize> = cols.iter().copied().filter(|&c| c < n_src).collect();
    let mut got = cached_columns(cache, t, path, hdu, &src, hits).into_iter();
    cols.iter()
        .map(|&c| {
            if c < n_src {
                let cells = got.next().unwrap();
                if edits.touched(c) {
                    let mut v = (*cells).clone();
                    edits.patch(c, &mut v);
                    Arc::new(v)
                } else {
                    cells
                }
            } else {
                Arc::new((0..t.nrows()).map(|r| table::Cell::Int(r as i64)).collect())
            }
        })
        .collect()
}

/// Build (and cache) a sort/filter view over a table HDU. The row-order
/// permutation is stored in app state; `table_rows` then reads windows of it.
/// Runs off-thread since sorting/filtering a large catalog touches the mmap.
#[tauri::command]
async fn table_view(
    path: String,
    hdu: usize,
    sort: Option<SortReq>,
    filters: Vec<FilterReq>,
    cone: Option<ConeReq>,
    state: State<'_, AppState>,
) -> Result<ViewResult, String> {
    let cone = match cone {
        None => None,
        Some(c) => {
            if !(c.radius_arcsec.is_finite() && c.radius_arcsec > 0.0) {
                return Err("search radius must be a positive number of arcsec".into());
            }
            let shape = match c.shape.as_str() {
                "circle" => table::ConeShape::Circle,
                "box" => table::ConeShape::Box,
                other => return Err(format!("unknown region shape {other:?}")),
            };
            let spec = table::ConeSpec {
                ra_deg: c.ra,
                dec_deg: c.dec,
                radius_deg: c.radius_arcsec / 3600.0,
                shape,
            };
            Some((spec, c.ra_col, c.dec_col))
        }
    };
    let handle = resolve_table(&state, &path, hdu)?;
    let sort = sort.map(|s| table::SortSpec { col: s.col, desc: s.desc });
    // Per-column filters, ANDed; blank queries are no-ops.
    let filters: Vec<table::FilterSpec> = filters
        .into_iter()
        .filter(|f| !f.query.trim().is_empty())
        .map(|f| table::FilterSpec { col: f.col, query: f.query })
        .collect();

    let path2 = path.clone();
    let cache = state.col_cache.clone();
    let edits = edits_for(&state, &path, hdu);
    let t0 = Instant::now();
    let (order, nrows, hits) =
        tauri::async_runtime::spawn_blocking(move || -> Result<(Option<Vec<u64>>, u64, String), String> {
            let t = handle.open()?;
            // Sort/filter keys come from the materialized-column cache; all
            // misses are paid together with one sequential scan of the file
            // (see `cached_columns`).
            let mut hits: Vec<&'static str> = Vec::new();
            let mut want: Vec<usize> = Vec::new();
            let cone_cols = cone.iter().flat_map(|c| [c.1, c.2]);
            for col in sort.iter().map(|s| s.col).chain(filters.iter().map(|f| f.col)).chain(cone_cols) {
                if !want.contains(&col) {
                    want.push(col);
                }
            }
            let got = edited_columns(&cache, &t, &edits, &path, hdu, &want, &mut hits);
            let col_cells =
                |col: usize| got[want.iter().position(|&c| c == col).unwrap()].clone();
            let columns = edits.columns(t.columns());
            let base = edits.order(t.nrows());
            let sort_cells = sort.map(|s| col_cells(s.col));
            let filter_cells: Vec<Arc<Vec<table::Cell>>> =
                filters.iter().map(|f| col_cells(f.col)).collect();
            let filter_refs: Vec<&[table::Cell]> =
                filter_cells.iter().map(|v| v.as_slice()).collect();
            let cone_dist = cone.map(|(spec, ra_col, dec_col)| {
                table::cone_distances(&spec, &col_cells(ra_col), &col_cells(dec_col))
            });
            let order = table::build_view_over(
                sort,
                &filters,
                &columns,
                sort_cells.as_deref().map(|v| v.as_slice()),
                &filter_refs,
                cone_dist.as_deref(),
                t.nrows(),
                base.as_deref(),
                edits.manual_order(),
            );
            let nrows = order.as_ref().map(|v| v.len() as u64).unwrap_or_else(|| t.nrows());
            Ok((order, nrows, hits.join("+")))
        })
        .await
        .map_err(|e| e.to_string())??;
    eprintln!(
        "[voyager] table_view hdu {hdu} → {nrows} rows in {:.1} ms (cols: {})",
        t0.elapsed().as_secs_f64() * 1e3,
        if hits.is_empty() { "none" } else { &hits },
    );

    *state.table_view.lock().unwrap() = Some(TableView { path: path2, hdu, order });
    Ok(ViewResult { nrows })
}

#[derive(Serialize)]
struct TablePage {
    rows: Vec<Vec<table::Cell>>,
    /// Native (file) row index of each returned row.
    index: Vec<u64>,
}

/// A window of table rows (`start`..start+count`) mapped through the cached
/// view. If no matching view is cached, the identity order is used.
#[tauri::command]
fn table_rows(
    path: String,
    hdu: usize,
    start: u64,
    count: u64,
    state: State<'_, AppState>,
) -> Result<TablePage, String> {
    let handle = resolve_table(&state, &path, hdu)?;
    let t = handle.open()?;
    let edits = edits_for(&state, &path, hdu);
    let t = table::edit::Edited::new(&t, &edits);
    let guard = state.table_view.lock().unwrap();
    let view = guard.as_ref().filter(|v| v.path == path && v.hdu == hdu);
    // No view built for this table yet: its edits still decide the rows.
    let fallback = if view.is_none() { edits.order(t.nrows()) } else { None };
    let order = view.and_then(|v| v.order.as_deref()).or(fallback.as_deref());
    let rows = t.page(order, start, count);
    let index: Vec<u64> = (start..start + rows.len() as u64)
        .map(|i| order.map_or(i, |o| o[i as usize]))
        .collect();
    Ok(TablePage { rows, index })
}

#[derive(Serialize)]
struct ViewPos {
    /// The native row's position in the currently cached sort/filter view, or
    /// `None` if it isn't present there (e.g. filtered out).
    pos: Option<u64>,
}

/// Map a native table row index to its position in the currently cached
/// sort/filter view (see `table_view`), without disturbing that view. Lets
/// the image→row reverse link scroll/highlight the right row while keeping
/// the user's current sort/filter, instead of resetting to identity order.
#[tauri::command]
fn table_view_pos(
    path: String,
    hdu: usize,
    native_row: u64,
    state: State<'_, AppState>,
) -> Result<ViewPos, String> {
    let edits = edits_for(&state, &path, hdu);
    let guard = state.table_view.lock().unwrap();
    let view = guard.as_ref().filter(|v| v.path == path && v.hdu == hdu);
    let find = |order: &[u64]| order.iter().position(|&r| r == native_row).map(|p| p as u64);
    let pos = match view.map(|v| &v.order) {
        Some(None) => Some(native_row), // cached identity view
        Some(Some(order)) => find(order),
        // No cached view: the edited row order (if any) decides.
        None => {
            let nrows = resolve_table(&state, &path, hdu)?.open()?.nrows();
            match edits.order(nrows) {
                None => Some(native_row),
                Some(order) => find(&order),
            }
        }
    };
    Ok(ViewPos { pos })
}

/// Read whole numeric columns as f64 arrays (Null/non-numeric → NaN), in
/// native row order. Used by the cross-file catalog overlay to bulk-project a
/// catalog's RA/Dec columns onto an image frame. Off-thread: touches every row.
#[tauri::command]
async fn table_columns_f64(
    path: String,
    hdu: usize,
    cols: Vec<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<Vec<f64>>, String> {
    let handle = resolve_table(&state, &path, hdu)?;
    let edits = edits_for(&state, &path, hdu);
    let t0 = Instant::now();
    let out = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<Vec<f64>>, String> {
        let t = handle.open()?;
        // One sequential scan for all requested columns (see Table::extract_columns).
        let mut out = table::edit::Edited::new(&t, &edits).columns_f64(&cols);
        // Deleted rows are gone: no overlay marker, no probe hit.
        if edits.deleted.is_some() {
            for v in &mut out {
                for (r, x) in v.iter_mut().enumerate() {
                    if edits.is_deleted(r as u64) {
                        *x = f64::NAN;
                    }
                }
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())??;
    eprintln!(
        "[voyager] table_columns_f64 hdu {hdu} × {} cols in {:.1} ms",
        out.len(),
        t0.elapsed().as_secs_f64() * 1e3
    );
    Ok(out)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct XmatchSummary {
    /// Synthetic path addressing the result in every table command.
    path: String,
    name: String,
    /// Rows in the result (depends on the join type).
    nrows: u64,
    /// Matched pairs, and the distinct A / B rows taking part in them.
    matched: u64,
    matched_a: u64,
    matched_b: u64,
    total_a: u64,
    total_b: u64,
    skipped_a: u64,
    skipped_b: u64,
    median_sep_arcsec: Option<f64>,
    /// The result's columns: A's (`ncols_a` of them), then B's, then
    /// Separation.
    ncols_a: usize,
    columns: Vec<table::Column>,
}

/// Crossmatch two open catalogs by sky position (issue #10 mode 1), TOPCAT
/// style. `mode`: `best` (best for each A row), `best2` (best for each B
/// row), `symmetric` (best, one-to-one), `all` (every pair within the
/// radius). `join`: `1and2`, `all1`, `all2`, `1or2`, `1not2`, `2not1` (see
/// `table::join::JoinType`). The result is a derived table addressed by the
/// returned synthetic path; all table commands serve it. Off-thread: reads
/// two whole position columns per side + builds the k-d tree.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn xmatch_tables(
    path_a: String,
    hdu_a: usize,
    ra_col_a: usize,
    dec_col_a: usize,
    path_b: String,
    hdu_b: usize,
    ra_col_b: usize,
    dec_col_b: usize,
    radius_arcsec: f64,
    mode: String,
    join: String,
    state: State<'_, AppState>,
) -> Result<XmatchSummary, String> {
    if path_a.starts_with(DERIVED_SCHEME) || path_b.starts_with(DERIVED_SCHEME) {
        return Err("crossmatching a derived table isn't supported yet — export it first".into());
    }
    if !(radius_arcsec.is_finite() && radius_arcsec > 0.0) {
        return Err("match radius must be a positive number of arcsec".into());
    }
    let join_type = table::join::JoinType::parse(&join).ok_or_else(|| {
        format!("unknown join type {join:?} (use 1and2, all1, all2, 1or2, 1not2 or 2not1)")
    })?;
    let match_mode = match mode.as_str() {
        "best" => xmatch::MatchMode::Best,
        "best2" => xmatch::MatchMode::Best2,
        "symmetric" => xmatch::MatchMode::BestSymmetric,
        "all" => xmatch::MatchMode::All,
        other => return Err(format!("unknown match mode {other:?} (use best, best2, symmetric or all)")),
    };
    let file_a = lookup(&state, &path_a)?;
    let file_b = lookup(&state, &path_b)?;
    // Pin the parents for the DerivedDef (the closure consumes the others).
    let (parent_a, parent_b) = (file_a.clone(), file_b.clone());
    let cache = state.col_cache.clone();
    // Parents' session edits: deleted rows and cleared positions don't match.
    let (edits_a, edits_b) = (edits_for(&state, &path_a, hdu_a), edits_for(&state, &path_b, hdu_b));

    let t0 = Instant::now();
    let (rows, matched, matched_a, matched_b, total_a, total_b, skipped_a, skipped_b, median, col_hits) =
        tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
            let ta = table::Table::open(&file_a, hdu_a)?;
            let tb = table::Table::open(&file_b, hdu_b)?;
            // Positions through the column cache: warm for later sorts and
            // overlays, re-runs with a different radius are instant, and each
            // side's RA+Dec misses share one sequential scan of that file.
            let mut hits: Vec<&'static str> = Vec::new();
            let f64s = |cells: &Arc<Vec<table::Cell>>| -> Vec<f64> {
                cells.iter().map(|c| c.as_f64()).collect()
            };
            let got_a =
                edited_columns(&cache, &ta, &edits_a, &path_a, hdu_a, &[ra_col_a, dec_col_a], &mut hits);
            let got_b =
                edited_columns(&cache, &tb, &edits_b, &path_b, hdu_b, &[ra_col_b, dec_col_b], &mut hits);
            let (mut ra_a, mut dec_a) = (f64s(&got_a[0]), f64s(&got_a[1]));
            let (mut ra_b, mut dec_b) = (f64s(&got_b[0]), f64s(&got_b[1]));
            for (e, ra, dec) in [(&edits_a, &mut ra_a, &mut dec_a), (&edits_b, &mut ra_b, &mut dec_b)] {
                if e.deleted.is_some() {
                    for r in 0..ra.len() {
                        if e.is_deleted(r as u64) {
                            ra[r] = f64::NAN;
                            dec[r] = f64::NAN;
                        }
                    }
                }
            }

            let result = xmatch::crossmatch(
                &ra_a,
                &dec_a,
                &ra_b,
                &dec_b,
                radius_arcsec / 3600.0,
                match_mode,
            );
            let matched = result.pairs.len() as u64;
            let mut seps: Vec<f64> = result.pairs.iter().map(|p| p.sep_deg).collect();
            seps.sort_by(f64::total_cmp);
            let median = (!seps.is_empty()).then(|| seps[seps.len() / 2] * 3600.0);

            let triples: Vec<(u64, u64, f64)> =
                result.pairs.iter().map(|p| (p.a, p.b, p.sep_deg)).collect();
            let mut rows = table::join::build_rows(&triples, ta.nrows, tb.nrows, join_type);
            // Deleted rows never pair (NaN position); drop their unmatched rows too.
            if edits_a.deleted.is_some() || edits_b.deleted.is_some() {
                rows.retain(|r| {
                    !r.a.is_some_and(|a| edits_a.is_deleted(a)) && !r.b.is_some_and(|b| edits_b.is_deleted(b))
                });
            }
            let (del_a, del_b) = (edits_a.deleted_count(), edits_b.deleted_count());
            let distinct = |mut v: Vec<u64>| {
                v.sort_unstable();
                v.dedup();
                v.len() as u64
            };
            let matched_a = distinct(result.pairs.iter().map(|p| p.a).collect());
            let matched_b = distinct(result.pairs.iter().map(|p| p.b).collect());
            Ok((
                rows,
                matched,
                matched_a,
                matched_b,
                ta.nrows - del_a,
                tb.nrows - del_b,
                result.skipped_a as u64 - del_a,
                result.skipped_b as u64 - del_b,
                median,
                hits.join("+"),
            ))
        })
        .await
        .map_err(|e| e.to_string())??;

    let seq = state
        .derived_seq
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        + 1;
    let path = format!("{DERIVED_SCHEME}{seq}");
    let name = format!("XMATCH_{seq}");
    let def = Arc::new(DerivedDef {
        name: name.clone(),
        left: (parent_a, hdu_a),
        right: (parent_b, hdu_b),
        rows,
    });
    let nrows = def.rows.len() as u64;
    let ncols_a = table::Table::open(&def.left.0, def.left.1)?.columns.len();
    let columns = TableHandle::Derived(def.clone()).open()?.columns().to_vec();
    state.derived.lock().unwrap().insert(path.clone(), def);
    eprintln!(
        "[voyager] xmatch {} rows ({} matched of {}) in {:.1} ms → {} (cols: {})",
        nrows,
        matched,
        total_a,
        t0.elapsed().as_secs_f64() * 1e3,
        path,
        col_hits
    );
    Ok(XmatchSummary {
        path,
        name,
        nrows,
        matched,
        matched_a,
        matched_b,
        total_a,
        total_b,
        skipped_a,
        skipped_b,
        median_sep_arcsec: median,
        ncols_a,
        columns,
    })
}

/// The row list an export writes when it differs from the table's edited
/// order: the cached sort/filter view when `use_view` (and one is built for
/// this table). `None` → the caller uses `EditState::order` (every
/// non-deleted row, in the custom/file order).
fn export_rows_for(state: &State<'_, AppState>, path: &str, hdu: usize, use_view: bool) -> Option<Vec<u64>> {
    if !use_view {
        return None;
    }
    let guard = state.table_view.lock().unwrap();
    guard
        .as_ref()
        .filter(|v| v.path == path && v.hdu == hdu)
        .and_then(|v| v.order.clone())
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum EditReq {
    /// Delete the rows at these view positions (inclusive ranges).
    DeleteRows { ranges: Vec<[u64; 2]> },
    /// Clear (make undefined) the cells at these view rows × column indices.
    ClearCells { ranges: Vec<[u64; 2]>, cols: Vec<usize> },
    /// Move the rows at these view positions to just before view position
    /// `to` (`to` = row count → after the last row).
    MoveRows { ranges: Vec<[u64; 2]>, to: u64 },
    /// Type/paste text into a block of cells: `values[i][j]` goes to view
    /// row `row + i`, column `cols[j]`. Blank text clears the cell. Rows
    /// past the end of the view are dropped (and reported).
    SetCells { row: u64, cols: Vec<usize>, values: Vec<Vec<String>> },
    /// Append a generated index column (native row index).
    AddIndexColumn,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EditResult {
    /// Rows or cells affected.
    count: u64,
    /// The column list changed (re-fetch it).
    columns_changed: bool,
    /// Name of an added index column.
    name: Option<String>,
    /// Pasted rows that fell past the end of the view (not applied).
    dropped: u64,
}

/// Apply one session edit to a table (see `table::edit`). Positions are in
/// the current sort/filter view (the one `table_view` last built for this
/// table). The previous state is kept for `table_undo`. Invalidates the
/// cached view: the frontend rebuilds it after every edit.
#[tauri::command]
fn table_edit(path: String, hdu: usize, op: EditReq, state: State<'_, AppState>) -> Result<EditResult, String> {
    let handle = resolve_table(&state, &path, hdu)?;
    let t = handle.open()?;
    let nrows = t.nrows();
    let key = edit_key(&path, hdu);
    let mut all = state.edits.lock().unwrap();
    let entry = all.entry(key).or_default();
    let mut next = (*entry.cur).clone();

    // The rows as currently shown.
    let shown: Vec<u64> = {
        let guard = state.table_view.lock().unwrap();
        match guard.as_ref().filter(|v| v.path == path && v.hdu == hdu) {
            Some(TableView { order: Some(o), .. }) => o.clone(),
            _ => next.order(nrows).unwrap_or_else(|| (0..nrows).collect()),
        }
    };
    let natives = |ranges: &[[u64; 2]]| -> Result<Vec<u64>, String> {
        let mut out = Vec::new();
        for &[lo, hi] in ranges {
            if lo > hi || hi as usize >= shown.len() {
                return Err(format!("rows {lo}..{hi} are outside the view ({} rows)", shown.len()));
            }
            out.extend_from_slice(&shown[lo as usize..=hi as usize]);
        }
        Ok(out)
    };
    let mut result = EditResult { count: 0, columns_changed: false, name: None, dropped: 0 };
    match op {
        EditReq::DeleteRows { ranges } => {
            result.count = next.delete_rows(nrows, &natives(&ranges)?);
        }
        EditReq::ClearCells { ranges, cols } => {
            let n_src = t.columns().len();
            if let Some(c) = cols.iter().find(|&&c| c >= n_src + next.index_cols.len()) {
                return Err(format!("column {c} out of range"));
            }
            // Generated index columns hold row identity: never cleared.
            let cols: Vec<usize> = cols.into_iter().filter(|&c| c < n_src).collect();
            if cols.is_empty() {
                return Err("index columns can't be cleared".to_string());
            }
            let rows = natives(&ranges)?;
            next.clear_cells(nrows, &rows, &cols);
            result.count = rows.len() as u64 * cols.len() as u64;
        }
        EditReq::SetCells { row, cols, values } => {
            let n_src = t.columns().len();
            let n_all = n_src + next.index_cols.len();
            if let Some(c) = cols.iter().find(|&&c| c >= n_all) {
                return Err(format!("column {c} out of range"));
            }
            if cols.iter().all(|&c| c >= n_src) {
                return Err("index columns hold each row's file index; they can't be edited".to_string());
            }
            let columns = t.columns();
            let mut cells = Vec::new();
            for (i, line) in values.iter().enumerate() {
                let Some(&native) = shown.get(row as usize + i) else {
                    result.dropped = (values.len() - i) as u64;
                    break;
                };
                for (j, text) in line.iter().enumerate() {
                    let Some(&c) = cols.get(j) else { break };
                    if c >= n_src {
                        continue; // index columns: skipped
                    }
                    let v = table::edit::parse_cell(&columns[c], text)
                        .map_err(|e| format!("row {}: {e}", row as usize + i))?;
                    cells.push((native, c, v));
                }
            }
            if cells.is_empty() {
                return Err("nothing to paste here".to_string());
            }
            result.count = cells.len() as u64;
            next.set_cells(nrows, cells);
        }
        EditReq::MoveRows { ranges, to } => {
            if to as usize > shown.len() {
                return Err("drop position is outside the view".to_string());
            }
            let moved = natives(&ranges)?;
            next.move_rows(nrows, &shown, &moved, to as usize);
            result.count = moved.len() as u64;
        }
        EditReq::AddIndexColumn => {
            result.name = Some(next.add_index_column(t.columns()));
            result.columns_changed = true;
        }
    }
    let prev = std::mem::replace(&mut entry.cur, Arc::new(next));
    entry.undo.push(prev);
    if entry.undo.len() > MAX_UNDO {
        entry.undo.remove(0);
    }
    drop(all);
    invalidate_view(&state, &path, hdu);
    Ok(result)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UndoResult {
    undone: bool,
    columns_changed: bool,
}

/// Undo the table's last session edit.
#[tauri::command]
fn table_undo(path: String, hdu: usize, state: State<'_, AppState>) -> UndoResult {
    let mut all = state.edits.lock().unwrap();
    let Some(entry) = all.get_mut(&edit_key(&path, hdu)) else {
        return UndoResult { undone: false, columns_changed: false };
    };
    let Some(prev) = entry.undo.pop() else {
        return UndoResult { undone: false, columns_changed: false };
    };
    let columns_changed = prev.index_cols.len() != entry.cur.index_cols.len();
    entry.cur = prev;
    drop(all);
    invalidate_view(&state, &path, hdu);
    UndoResult { undone: true, columns_changed }
}

/// The system clipboard as text, for pasting into a table. Read natively:
/// WebKit's `navigator.clipboard.readText` pops a "Paste" confirmation
/// bubble for content copied from other apps.
#[tauri::command]
async fn clipboard_text() -> Result<String, String> {
    let attempts: &[(&str, &[&str])] = if cfg!(target_os = "macos") {
        &[("pbpaste", &[])]
    } else {
        &[("wl-paste", &["--no-newline"]), ("xclip", &["-selection", "clipboard", "-o"])]
    };
    let mut last = String::from("no clipboard tool");
    for (cmd, args) in attempts {
        // UTF-8 locale: apps launched from Finder have no LANG, and pbpaste
        // then transcodes non-ASCII text to MacRoman.
        match std::process::Command::new(cmd).args(*args).env("LANG", "en_US.UTF-8").output() {
            Ok(out) if out.status.success() => return Ok(String::from_utf8_lossy(&out.stdout).into_owned()),
            Ok(out) => last = format!("{cmd}: {}", String::from_utf8_lossy(&out.stderr).trim()),
            Err(e) => last = format!("{cmd}: {e}"),
        }
    }
    Err(format!("can't read the clipboard ({last})"))
}

/// Forget the cached view of a table whose rows just changed.
fn invalidate_view(state: &State<'_, AppState>, path: &str, hdu: usize) {
    let mut guard = state.table_view.lock().unwrap();
    if guard.as_ref().is_some_and(|v| v.path == path && v.hdu == hdu) {
        *guard = None;
    }
}

/// Export a table — real or derived, mapped through the currently cached
/// sort/filter view when `use_view` — as a standalone FITS BINTABLE. `cols`
/// limits/reorders the columns (`None` = all, in native order).
#[tauri::command]
async fn export_table(
    path: String,
    hdu: usize,
    out_path: String,
    use_view: bool,
    cols: Option<Vec<usize>>,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    let handle = resolve_table(&state, &path, hdu)?;
    let extname = match &handle {
        TableHandle::Derived(d) => Some(d.name.clone()),
        TableHandle::Fits(f, h) => f.hdu(*h).ok().and_then(|i| i.name.clone()),
    };
    let edits = edits_for(&state, &path, hdu);
    let view = export_rows_for(&state, &path, hdu, use_view);

    let t0 = Instant::now();
    let out2 = out_path.clone();
    let written = tauri::async_runtime::spawn_blocking(move || -> Result<u64, String> {
        let out = std::path::Path::new(&out_path);
        let t = handle.open()?;
        let view = view.or_else(|| edits.order(t.nrows()));
        let (rows, cols, ext) = (view.as_deref(), cols.as_deref(), extname.as_deref());
        match t {
            OpenTable::Fits(t) => table::write::export_rows(&t, rows, cols, Some(&edits), ext, out),
            OpenTable::Joined(j) => table::write::export_rows(&j, rows, cols, Some(&edits), ext, out),
        }
    })
    .await
    .map_err(|e| e.to_string())??;
    eprintln!(
        "[voyager] export_table → {} ({} rows in {:.1} ms)",
        out2,
        written,
        t0.elapsed().as_secs_f64() * 1e3
    );
    Ok(written)
}

/// Export a table — real or derived — as CSV: only `cols`, in that order
/// (the frontend's visible columns), mapped through the currently cached
/// sort/filter view when `use_view`.
#[tauri::command]
async fn export_table_csv(
    path: String,
    hdu: usize,
    out_path: String,
    cols: Vec<usize>,
    use_view: bool,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    let handle = resolve_table(&state, &path, hdu)?;
    let edits = edits_for(&state, &path, hdu);
    let view = export_rows_for(&state, &path, hdu, use_view);
    let t0 = Instant::now();
    let out2 = out_path.clone();
    let written = tauri::async_runtime::spawn_blocking(move || -> Result<u64, String> {
        let t = handle.open()?;
        let view = view.or_else(|| edits.order(t.nrows()));
        let t = table::edit::Edited::new(&t, &edits);
        table::csv::export_csv(&t, &cols, view.as_deref(), std::path::Path::new(&out_path))
    })
    .await
    .map_err(|e| e.to_string())??;
    eprintln!(
        "[voyager] export_table_csv → {} ({} rows in {:.1} ms)",
        out2,
        written,
        t0.elapsed().as_secs_f64() * 1e3
    );
    Ok(written)
}

#[derive(Serialize)]
struct HeaderCard {
    key: String,
    value: Option<fits::Value>,
    comment: Option<String>,
    raw: String,
}

#[tauri::command]
fn get_header(path: String, hdu: usize, state: State<'_, AppState>) -> Result<Vec<HeaderCard>, String> {
    if path.starts_with(DERIVED_SCHEME) {
        return derived_header(&state, &path);
    }
    let files = state.files.lock().unwrap();
    let file = files.get(&path).ok_or("file not open")?;
    let info = file.hdu(hdu).map_err(|e| e.to_string())?;
    Ok(info
        .header
        .cards
        .iter()
        .map(|c| HeaderCard {
            key: c.key.clone(),
            value: c.value.clone(),
            comment: c.comment.clone(),
            raw: c.raw.clone(),
        })
        .collect())
}

/// Synthesized header cards for a derived (crossmatch) table — the essential
/// BINTABLE-shaped facts plus provenance, so the header tab shows something
/// truthful rather than erroring.
fn derived_header(state: &State<'_, AppState>, path: &str) -> Result<Vec<HeaderCard>, String> {
    let handle = resolve_table(state, path, 0)?;
    let TableHandle::Derived(def) = &handle else {
        return Err("not a derived table".to_string());
    };
    let t = handle.open()?;
    let mut cards: Vec<HeaderCard> = Vec::new();
    let mut push = |key: &str, value: fits::Value, comment: &str| {
        cards.push(HeaderCard {
            key: key.to_string(),
            value: Some(value),
            comment: (!comment.is_empty()).then(|| comment.to_string()),
            raw: String::new(),
        });
    };
    use fits::Value as V;
    push("XTENSION", V::Str("BINTABLE".into()), "derived (crossmatch) table");
    push("EXTNAME", V::Str(def.name.clone()), "");
    push("NAXIS2", V::Int(t.nrows() as i64), "number of rows");
    push("TFIELDS", V::Int(t.columns().len() as i64), "");
    push(
        "XMATCHA",
        V::Str(format!("{}[{}]", def.left.0.path.display(), def.left.1)),
        "left input table",
    );
    push(
        "XMATCHB",
        V::Str(format!("{}[{}]", def.right.0.path.display(), def.right.1)),
        "right input table",
    );
    for (i, c) in t.columns().iter().enumerate() {
        let j = i + 1;
        push(&format!("TTYPE{j}"), V::Str(c.name.clone()), "");
        push(&format!("TFORM{j}"), V::Str(c.tform.clone()), "");
        if let Some(u) = &c.unit {
            push(&format!("TUNIT{j}"), V::Str(u.clone()), "");
        }
    }
    Ok(cards)
}

#[tauri::command]
fn close_fits(path: String, state: State<'_, AppState>) {
    state.files.lock().unwrap().remove(&path);
    state.derived.lock().unwrap().remove(&path);
    state.col_cache.lock().unwrap().purge_path(&path);
    let prefix = format!("{path}#");
    state.edits.lock().unwrap().retain(|k, _| !k.starts_with(&prefix));
}

/// Frontend calls this once on startup to collect files that arrived via
/// double-click/argv before its event listener existed.
#[tauri::command]
fn take_pending_opens(state: State<'_, AppState>) -> Vec<String> {
    std::mem::take(&mut *state.pending_opens.lock().unwrap())
}

/// Paths currently open in backend state. Lets a reloaded frontend (vite
/// hot-reload in dev, or a future window respawn) recover its session.
#[tauri::command]
fn list_open_files(state: State<'_, AppState>) -> Vec<String> {
    state.files.lock().unwrap().keys().cloned().collect()
}

fn looks_like_fits(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".fits", ".fit", ".fts", ".fits.gz", ".fits.fz"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn dispatch_open(app: &tauri::AppHandle, path: String) {
    // Emit for a live frontend; also queue in case it isn't listening yet.
    // The frontend drains the queue exactly once and dedupes.
    let state = app.state::<AppState>();
    state.pending_opens.lock().unwrap().push(path.clone());
    let _ = app.emit("voyager://open-request", path);
}

const PREFERENCES_MENU_ID: &str = "voyager.preferences";

/// Tauri's default menu (keeps Edit → copy/paste, Window, …) plus
/// "Preferences… ⌘," in the app menu after About, as on any macOS app.
/// The frontend opens the panel on `voyager://open-preferences`.
fn app_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    let menu = Menu::default(app)?;
    let prefs = MenuItem::with_id(app, PREFERENCES_MENU_ID, "Preferences…", true, Some("CmdOrCtrl+,"))?;
    if let Some(first) = menu.items()?.first().and_then(|m| m.as_submenu().cloned()) {
        if cfg!(target_os = "macos") {
            // [About, ─, Services, …] → [About, ─, Preferences…, ─, Services, …]
            first.insert_items(&[&prefs, &PredefinedMenuItem::separator(app)?], 2)?;
        } else {
            first.prepend(&prefs)?;
        }
    }
    Ok(menu)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .menu(app_menu)
        .on_menu_event(|app, event| {
            if event.id() == PREFERENCES_MENU_ID {
                let _ = app.emit("voyager://open-preferences", ());
            }
        })
        .invoke_handler(tauri::generate_handler![
            open_fits,
            get_header,
            get_tile,
            get_scale_limits,
            get_readout,
            resolve_coord,
            get_wcs,
            get_histogram,
            get_band_info,
            load_region_file,
            save_pixel_regions,
            transfer_regions,
            table_columns,
            table_view,
            table_rows,
            table_view_pos,
            table_columns_f64,
            xmatch_tables,
            export_table,
            export_table_csv,
            table_edit,
            table_undo,
            clipboard_text,
            parse_coord,
            close_fits,
            take_pending_opens,
            list_open_files
        ])
        .setup(|app| {
            // Files passed on the command line (dev workflow / Linux later).
            for arg in std::env::args().skip(1) {
                if looks_like_fits(&arg) {
                    let abs = std::fs::canonicalize(&arg)
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or(arg);
                    dispatch_open(app.handle(), abs);
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // macOS delivers double-clicked files as Apple Events, surfaced
            // by Tauri as RunEvent::Opened (both at launch and while running).
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = event {
                for url in urls {
                    if let Ok(path) = url.to_file_path() {
                        dispatch_open(app, path.to_string_lossy().into_owned());
                    }
                }
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        });
}
