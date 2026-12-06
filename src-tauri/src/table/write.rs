//! FITS BINTABLE writer: export a table view (or, later, a derived/joined
//! table) as a standalone FITS file. Pure logic (no Tauri types).
//!
//! Design: rows are streamed as **raw row bytes** — for a view over an
//! existing BINTABLE that's a bit-exact copy of the selected rows (same
//! TFORMs, same TSCAL/TZERO semantics), and a future derived table's row is
//! just `A-row bytes ++ B-row bytes ++ f64 separation`. Nothing is decoded
//! and re-encoded, so export can't drift from what the viewer shows.
//!
//! v1 scope: BINTABLE sources only (ASCII tables error cleanly — BACKLOG);
//! TTYPE/TFORM/TUNIT/TSCAL/TZERO/TNULL cards are carried over (TDISP isn't
//! parsed yet). Undefined values — session edits that cleared a cell, or a
//! join's unmatched side — are written as NaN / blank / logical 0, and for
//! integers as `TNULLn` (a type-minimum sentinel is declared when the
//! source column had none).

use super::edit::EditState;
use super::{bin_field_bytes, Cell, Column, Elem, Layout, RowSource, Table};
use std::io::Write;
use std::path::Path;

const BLOCK: usize = 2880;
const CARD: usize = 80;

/// Column cards for one output column.
#[derive(Debug, Clone)]
pub struct OutColumn {
    pub name: String,
    pub tform: String,
    pub unit: Option<String>,
    pub tscal: Option<f64>,
    pub tzero: Option<f64>,
    /// `TNULLn` (integer columns): the raw value meaning "undefined".
    pub tnull: Option<i64>,
}

impl OutColumn {
    /// Carry over a source column's cards. `scale`/`zero`/`tnull` live in
    /// the layout; only non-default values become cards.
    pub fn from_column(c: &Column) -> OutColumn {
        let (scale, zero, tnull) = match &c.layout {
            Layout::Binary { scale, zero, tnull, .. } => (*scale, *zero, *tnull),
            Layout::Ascii { scale, zero, .. } => (*scale, *zero, None),
        };
        OutColumn {
            name: c.name.clone(),
            tform: c.tform.clone(),
            unit: c.unit.clone(),
            tscal: (scale != 1.0).then_some(scale),
            tzero: (zero != 0.0).then_some(zero),
            tnull,
        }
    }

    /// A plain 64-bit integer column (generated index columns).
    pub fn int64(name: &str) -> OutColumn {
        OutColumn { name: name.to_string(), tform: "K".to_string(), unit: None, tscal: None, tzero: None, tnull: None }
    }
}

/// Write a complete FITS file (empty primary + one BINTABLE extension) to
/// `out`. `rows` must yield exactly `nrows` rows of exactly `row_width`
/// bytes each (checked). Returns the number of rows written.
pub fn write_bintable(
    out: &mut dyn Write,
    extname: Option<&str>,
    cols: &[OutColumn],
    row_width: usize,
    nrows: u64,
    rows: &mut dyn Iterator<Item = Result<Vec<u8>, String>>,
) -> Result<u64, String> {
    let io = |e: std::io::Error| format!("write failed: {e}");

    // ---- empty primary HDU --------------------------------------------------
    let mut h = HeaderBuf::new();
    h.logical("SIMPLE", true, "conforms to FITS standard");
    h.int("BITPIX", 8, "");
    h.int("NAXIS", 0, "");
    h.logical("EXTEND", true, "");
    out.write_all(&h.finish()).map_err(io)?;

    // ---- bintable header ----------------------------------------------------
    let mut h = HeaderBuf::new();
    h.string("XTENSION", "BINTABLE", "binary table extension");
    h.int("BITPIX", 8, "");
    h.int("NAXIS", 2, "");
    h.int("NAXIS1", row_width as i64, "bytes per row");
    h.int("NAXIS2", nrows as i64, "number of rows");
    h.int("PCOUNT", 0, "");
    h.int("GCOUNT", 1, "");
    h.int("TFIELDS", cols.len() as i64, "");
    if let Some(name) = extname {
        h.string("EXTNAME", name, "");
    }
    for (i, c) in cols.iter().enumerate() {
        let j = i + 1;
        h.string(&format!("TTYPE{j}"), &c.name, "");
        h.string(&format!("TFORM{j}"), &c.tform, "");
        if let Some(u) = &c.unit {
            h.string(&format!("TUNIT{j}"), u, "");
        }
        if let Some(s) = c.tscal {
            h.float(&format!("TSCAL{j}"), s, "");
        }
        if let Some(z) = c.tzero {
            h.float(&format!("TZERO{j}"), z, "");
        }
        if let Some(n) = c.tnull {
            h.int(&format!("TNULL{j}"), n, "");
        }
    }
    out.write_all(&h.finish()).map_err(io)?;

    // ---- row data + zero padding to a block boundary ------------------------
    let mut written = 0u64;
    for row in rows {
        let row = row?;
        if row.len() != row_width {
            return Err(format!(
                "row {written}: {} bytes, expected {row_width}",
                row.len()
            ));
        }
        out.write_all(&row).map_err(io)?;
        written += 1;
    }
    if written != nrows {
        return Err(format!("wrote {written} rows, header promised {nrows}"));
    }
    let data_len = (nrows as usize).saturating_mul(row_width);
    let pad = (BLOCK - data_len % BLOCK) % BLOCK;
    out.write_all(&vec![0u8; pad]).map_err(io)?;
    Ok(written)
}

/// A column's byte span `(offset, width)` within a BINTABLE row.
pub(crate) fn field_span(c: &Column) -> Option<(usize, usize)> {
    match &c.layout {
        Layout::Binary { offset, elem, repeat, .. } => {
            Some((*offset, bin_field_bytes(&c.tform, *elem, *repeat)))
        }
        Layout::Ascii { .. } => None,
    }
}

/// Validate a requested column subset against `ncols`.
pub(crate) fn check_cols(cols: &[usize], ncols: usize) -> Result<(), String> {
    if cols.is_empty() {
        return Err("no columns to export".to_string());
    }
    match cols.iter().find(|&&c| c >= ncols) {
        Some(c) => Err(format!("column {c} out of range")),
        None => Ok(()),
    }
}

/// How to write an undefined value into a field: the bytes to fill it with,
/// and — for integer columns that had no `TNULL` — the sentinel that must
/// be declared as `TNULLn` once a null is actually written.
#[derive(Debug, Clone)]
pub struct NullFill {
    pub bytes: Vec<u8>,
    pub new_tnull: Option<i64>,
}

/// The null encoding for a BINTABLE column: NaN floats, blank strings,
/// logical 0 ("undefined"), and integers set to the column's `TNULL` (or a
/// type-minimum sentinel declared as a new `TNULL`). Bit/complex/var-length
/// fields are zeroed.
pub fn null_fill(c: &Column) -> NullFill {
    let Layout::Binary { elem, repeat, tnull, .. } = &c.layout else {
        return NullFill { bytes: Vec::new(), new_tnull: None };
    };
    let width = bin_field_bytes(&c.tform, *elem, *repeat);
    let mut new_tnull = None;
    let mut sentinel = |default: i64| -> i64 {
        match tnull {
            Some(t) => *t,
            None => {
                new_tnull = Some(default);
                default
            }
        }
    };
    let one: Vec<u8> = match elem {
        Elem::Char => vec![b' '],
        Elem::Logical => vec![0],
        Elem::F32 => f32::NAN.to_be_bytes().to_vec(),
        Elem::F64 => f64::NAN.to_be_bytes().to_vec(),
        Elem::U8 => vec![sentinel(255) as u8],
        Elem::I16 => (sentinel(i16::MIN as i64) as i16).to_be_bytes().to_vec(),
        Elem::I32 => (sentinel(i32::MIN as i64) as i32).to_be_bytes().to_vec(),
        Elem::I64 => sentinel(i64::MIN).to_be_bytes().to_vec(),
        Elem::Opaque(_) => vec![0],
    };
    let mut bytes = Vec::with_capacity(width);
    while bytes.len() < width {
        bytes.extend_from_slice(&one);
    }
    bytes.truncate(width);
    NullFill { bytes, new_tnull }
}

/// Encode one value into column `c`'s BINTABLE field (the inverse of the
/// reader, TSCAL/TZERO included). Refuses values the field can't hold:
/// wrong type, out of range, non-integral for an integer column, the
/// column's `TNULL` value, over-long or non-ASCII text, vectors.
pub fn encode_field(c: &Column, v: &Cell) -> Result<Vec<u8>, String> {
    let name = &c.name;
    let Layout::Binary { elem, repeat, scale, zero, tnull, .. } = &c.layout else {
        return Err(format!("{name}: ASCII-table columns can't be encoded"));
    };
    let (elem, repeat, scale, zero) = (*elem, *repeat, *scale, *zero);
    if elem == Elem::Char {
        let Cell::Str(s) = v else {
            return Err(format!("{name} takes text"));
        };
        if !s.is_ascii() {
            return Err(format!("{name}: FITS text must be plain ASCII"));
        }
        if s.len() > repeat {
            return Err(format!("{name}: {s:?} is longer than the column's {repeat} characters"));
        }
        let mut b = s.as_bytes().to_vec();
        b.resize(repeat, b' ');
        return Ok(b);
    }
    if repeat != 1 || matches!(elem, Elem::Opaque(_)) {
        return Err(format!("{name} holds vectors/binary data; it can't be edited"));
    }
    if elem == Elem::Logical {
        return match v {
            Cell::Bool(b) => Ok(vec![if *b { b'T' } else { b'F' }]),
            _ => Err(format!("{name} takes T or F")),
        };
    }
    let num = match v {
        Cell::Int(i) => *i as f64,
        Cell::Float(f) => *f,
        _ => return Err(format!("{name} takes numbers")),
    };
    match elem {
        Elem::F32 => {
            let raw = ((num - zero) / scale) as f32;
            if num.is_finite() && !raw.is_finite() {
                return Err(format!("{name}: {num} is out of range for float32"));
            }
            Ok(raw.to_be_bytes().to_vec())
        }
        Elem::F64 => Ok(((num - zero) / scale).to_be_bytes().to_vec()),
        _ => {
            // Integers: exact i128 arithmetic for the plain/unsigned (TZERO)
            // cases, float unscaling otherwise.
            let raw: i128 = match v {
                Cell::Int(i) if scale == 1.0 && zero.fract() == 0.0 => *i as i128 - zero as i128,
                _ => {
                    let r = (num - zero) / scale;
                    if !r.is_finite() || (r - r.round()).abs() > 1e-9 * r.abs().max(1.0) {
                        return Err(format!("{name}: {num} doesn't fit this integer column"));
                    }
                    r.round() as i128
                }
            };
            let (lo, hi): (i128, i128) = match elem {
                Elem::U8 => (0, 255),
                Elem::I16 => (i16::MIN as i128, i16::MAX as i128),
                Elem::I32 => (i32::MIN as i128, i32::MAX as i128),
                _ => (i64::MIN as i128, i64::MAX as i128),
            };
            if raw < lo || raw > hi {
                return Err(format!("{name}: {num} is out of range for this column"));
            }
            if tnull.is_some_and(|t| t as i128 == raw) {
                return Err(format!("{name}: {num} is this column's \"undefined\" marker (TNULL)"));
            }
            Ok(match elem {
                Elem::U8 => vec![raw as u8],
                Elem::I16 => (raw as i16).to_be_bytes().to_vec(),
                Elem::I32 => (raw as i32).to_be_bytes().to_vec(),
                _ => (raw as i64).to_be_bytes().to_vec(),
            })
        }
    }
}

/// One exportable column of a raw-row source.
#[derive(Debug, Clone)]
pub struct RawCol {
    pub out: OutColumn,
    /// Byte span within `RawRows::raw_row`.
    pub span: (usize, usize),
    pub null: NullFill,
}

/// A table whose rows can be emitted as raw BINTABLE bytes: a FITS table
/// (its own rows) or a join (A-row ++ B-row ++ separation). One `RawCol`
/// per `RowSource` column, in column order.
pub trait RawRows: RowSource {
    fn raw_columns(&self) -> Result<Vec<RawCol>, String>;
    /// The full raw row `r` (at least as wide as every span).
    fn raw_row(&self, r: u64) -> Result<Vec<u8>, String>;
    /// Is column `col` of row `r` structurally undefined (a join's unmatched
    /// side)? Such fields are written with the column's null encoding.
    fn side_null(&self, _r: u64, _col: usize) -> bool {
        false
    }
    /// Can `side_null` ever be true for `col`? (Decides `TNULL` cards.)
    fn may_side_null(&self, _col: usize) -> bool {
        false
    }
}

impl RawRows for Table<'_> {
    fn raw_columns(&self) -> Result<Vec<RawCol>, String> {
        self.columns
            .iter()
            .map(|c| match field_span(c) {
                Some(span) => Ok(RawCol { out: OutColumn::from_column(c), span, null: null_fill(c) }),
                None => Err("exporting ASCII tables is not supported yet".to_string()),
            })
            .collect()
    }

    fn raw_row(&self, r: u64) -> Result<Vec<u8>, String> {
        self.row_bytes(r)
            .map(<[u8]>::to_vec)
            .ok_or_else(|| format!("row {r} out of range (file truncated?)"))
    }
}

/// Export `src`'s rows — in `rows` order — as a new FITS file at
/// `out_path`. `select` picks/reorders columns (`None` = all); indices past
/// the source's columns are `edits`' generated index columns. Fields are
/// copied verbatim, except cells edited in `edits` — typed values are
/// encoded, cleared cells (and a join's unmatched side) get the column's
/// null encoding. Returns the rows written.
pub fn export_rows<T: RawRows + ?Sized>(
    src: &T,
    rows: Option<&[u64]>,
    select: Option<&[usize]>,
    edits: Option<&EditState>,
    extname: Option<&str>,
    out_path: &Path,
) -> Result<u64, String> {
    let raw = src.raw_columns()?;
    let n_src = raw.len();
    let n_all = n_src + edits.map_or(0, |e| e.index_cols.len());
    let all: Vec<usize> = (0..n_all).collect();
    let select = select.unwrap_or(&all);
    check_cols(select, n_all)?;

    enum Field<'c> {
        Src { col: usize, rc: &'c RawCol, nullable: bool, vals: Option<&'c std::collections::BTreeMap<u64, Cell>> },
        Index,
    }
    let mut cards = Vec::with_capacity(select.len());
    let mut fields = Vec::with_capacity(select.len());
    let mut width = 0usize;
    for &c in select {
        if c < n_src {
            let rc = &raw[c];
            let cleared = edits.is_some_and(|e| e.has_clears(c));
            let nullable = cleared || src.may_side_null(c);
            let mut out = rc.out.clone();
            if nullable && out.tnull.is_none() {
                out.tnull = rc.null.new_tnull;
            }
            cards.push(out);
            width += rc.span.1;
            let vals = edits.and_then(|e| e.values.get(&c));
            fields.push(Field::Src { col: c, rc, nullable, vals });
        } else {
            let name = &edits.unwrap().index_cols[c - n_src];
            cards.push(OutColumn::int64(name));
            width += 8;
            fields.push(Field::Index);
        }
    }

    let nrows = rows.map_or(src.nrows(), |v| v.len() as u64);
    let row_of = |r: u64| -> Result<Vec<u8>, String> {
        let bytes = src.raw_row(r)?;
        let mut out = Vec::with_capacity(width);
        for f in &fields {
            match f {
                Field::Src { col, rc, nullable, vals } => {
                    if let Some(v) = vals.and_then(|m| m.get(&r)) {
                        out.extend_from_slice(&encode_field(&src.columns()[*col], v)?);
                        continue;
                    }
                    let null = *nullable
                        && (src.side_null(r, *col) || edits.is_some_and(|e| e.is_cleared(*col, r)));
                    if null {
                        out.extend_from_slice(&rc.null.bytes);
                    } else {
                        let (off, w) = rc.span;
                        out.extend_from_slice(
                            bytes
                                .get(off..off + w)
                                .ok_or_else(|| "field past the end of its row".to_string())?,
                        );
                    }
                }
                Field::Index => out.extend_from_slice(&(r as i64).to_be_bytes()),
            }
        }
        Ok(out)
    };
    let mut iter: Box<dyn Iterator<Item = Result<Vec<u8>, String>>> = match rows {
        Some(v) => Box::new(v.iter().map(|&r| row_of(r))),
        None => Box::new((0..src.nrows()).map(&row_of)),
    };

    let file = std::fs::File::create(out_path)
        .map_err(|e| format!("create {}: {e}", out_path.display()))?;
    let mut out = std::io::BufWriter::new(file);
    let written = write_bintable(&mut out, extname, &cards, width, nrows, &mut iter)?;
    out.flush().map_err(|e| format!("write failed: {e}"))?;
    Ok(written)
}

/// Export a table's rows — mapped through `view` (a row-index permutation,
/// `None` = native order) — as a new FITS file at `out_path`, optionally
/// only the `cols` columns in that order. Returns the number of rows
/// written.
pub fn export_view(
    table: &Table,
    view: Option<&[u64]>,
    cols: Option<&[usize]>,
    extname: Option<&str>,
    out_path: &Path,
) -> Result<u64, String> {
    export_rows(table, view, cols, None, extname, out_path)
}

// ---- header card formatting -------------------------------------------------

/// Accumulates 80-byte cards and pads the header to a 2880 block on finish.
struct HeaderBuf {
    bytes: Vec<u8>,
}

impl HeaderBuf {
    fn new() -> HeaderBuf {
        HeaderBuf { bytes: Vec::with_capacity(BLOCK) }
    }

    fn push_card(&mut self, text: &str) {
        let mut card = [b' '; CARD];
        let src = text.as_bytes();
        let n = src.len().min(CARD);
        card[..n].copy_from_slice(&src[..n]);
        self.bytes.extend_from_slice(&card);
    }

    /// `KEYWORD = value / comment` with the value right-justified to col 30
    /// (fixed format).
    fn fixed(&mut self, key: &str, value: &str, comment: &str) {
        let mut s = format!("{key:<8}= {value:>20}");
        if !comment.is_empty() {
            s.push_str(" / ");
            s.push_str(comment);
        }
        self.push_card(&s);
    }

    fn logical(&mut self, key: &str, v: bool, comment: &str) {
        self.fixed(key, if v { "T" } else { "F" }, comment);
    }

    fn int(&mut self, key: &str, v: i64, comment: &str) {
        self.fixed(key, &v.to_string(), comment);
    }

    fn float(&mut self, key: &str, v: f64, comment: &str) {
        // Shortest round-trip repr; FITS wants an uppercase exponent and we
        // keep a decimal point so the value reads as real, not integer.
        let mut s = format!("{v}");
        if !s.contains('.') && !s.contains('e') && !s.contains('E') {
            s.push_str(".0");
        }
        self.fixed(key, &s.to_uppercase(), comment);
    }

    /// String card: opening quote at col 11, content padded to ≥8 chars,
    /// embedded single quotes doubled.
    fn string(&mut self, key: &str, v: &str, comment: &str) {
        let escaped = v.replace('\'', "''");
        // 68 = card minus "KEY     = '" and closing "'".
        let clipped: String = escaped.chars().take(68).collect();
        let mut s = format!("{key:<8}= '{clipped:<8}'");
        if !comment.is_empty() {
            s.push_str(" / ");
            s.push_str(comment);
        }
        self.push_card(&s);
    }

    fn finish(mut self) -> Vec<u8> {
        self.push_card("END");
        let pad = (BLOCK - self.bytes.len() % BLOCK) % BLOCK;
        let len = self.bytes.len() + pad;
        self.bytes.resize(len, b' ');
        self.bytes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_cards_are_80_bytes_and_block_padded() {
        let mut h = HeaderBuf::new();
        h.logical("SIMPLE", true, "c");
        h.int("BITPIX", 8, "");
        h.string("OBJECT", "O'NEILL", "escaped");
        let bytes = h.finish();
        assert_eq!(bytes.len(), BLOCK);
        let card0 = std::str::from_utf8(&bytes[..80]).unwrap();
        assert!(card0.starts_with("SIMPLE  =                    T / c"));
        // Escaped content is 8 bytes, so the closing quote sits at col 20
        // (the fixed-format minimum) with no extra padding needed.
        let card2 = std::str::from_utf8(&bytes[160..240]).unwrap();
        assert!(card2.starts_with("OBJECT  = 'O''NEILL' / escaped"), "{card2:?}");
        let card3 = std::str::from_utf8(&bytes[240..320]).unwrap();
        assert!(card3.starts_with("END"));
    }

    #[test]
    fn float_cards_read_as_reals() {
        let mut h = HeaderBuf::new();
        h.float("TZERO1", 32768.0, "");
        h.float("TSCAL1", 1.5e-7, "");
        let bytes = h.finish();
        let c0 = std::str::from_utf8(&bytes[..80]).unwrap();
        assert!(c0.contains("32768.0"), "{c0:?}");
        // Rust's shortest round-trip repr prints 1.5e-7 without an exponent;
        // either spelling is a valid FITS real, we just require a '.'.
        let c1 = std::str::from_utf8(&bytes[80..160]).unwrap();
        assert!(c1.contains("0.00000015"), "{c1:?}");
    }

    #[test]
    fn from_column_carries_unit_and_scaling_cards() {
        use super::super::ColKind;
        let col = Column {
            index: 0,
            name: "COUNTS".to_string(),
            unit: Some("adu".to_string()),
            tform: "I".to_string(),
            kind: ColKind::Int,
            repeat: 1,
            sortable: true,
            editable: true,
            layout: Layout::Binary {
                offset: 0,
                elem: super::super::Elem::I16,
                repeat: 1,
                scale: 1.0,
                zero: 32768.0, // unsigned-short convention
                tnull: Some(-1),
            },
        };
        let out = OutColumn::from_column(&col);
        assert_eq!(out.name, "COUNTS");
        assert_eq!(out.tform, "I");
        assert_eq!(out.unit.as_deref(), Some("adu"));
        assert_eq!(out.tscal, None, "default scale writes no card");
        assert_eq!(out.tzero, Some(32768.0));
        assert_eq!(out.tnull, Some(-1));
    }

    #[test]
    fn row_width_mismatch_is_an_error() {
        let cols = [OutColumn {
            name: "X".into(),
            tform: "J".into(),
            unit: None,
            tscal: None,
            tzero: None,
            tnull: None,
        }];
        let mut rows = vec![Ok(vec![0u8; 3])].into_iter();
        let mut out = Vec::new();
        let err = write_bintable(&mut out, None, &cols, 4, 1, &mut rows).unwrap_err();
        assert!(err.contains("expected 4"), "{err}");
    }

    #[test]
    fn row_count_mismatch_is_an_error() {
        let cols = [OutColumn {
            name: "X".into(),
            tform: "J".into(),
            unit: None,
            tscal: None,
            tzero: None,
            tnull: None,
        }];
        let mut rows = vec![Ok(vec![0u8; 4])].into_iter();
        let mut out = Vec::new();
        let err = write_bintable(&mut out, None, &cols, 4, 2, &mut rows).unwrap_err();
        assert!(err.contains("promised 2"), "{err}");
    }
}
