//! CSV export of a table view (issue #2). Pure logic (no Tauri types).
//!
//! Unlike the FITS writer (raw row-byte copy), CSV is a decoded text
//! rendering, so it can carry any column subset in any order — the frontend
//! passes the visible columns in their on-screen order. Works for any
//! `RowSource`, including derived crossmatch tables.
//!
//! Format (RFC 4180, readable by astropy `ascii.csv`, TOPCAT, pandas):
//! - header row of column names; nulls/NaN are empty fields;
//! - floats use Rust's shortest round-trip form (f32 columns as f32), so
//!   values re-read bit-exactly; integers verbatim; logicals `True`/`False`;
//! - a field is quoted only when it contains `,` `"` CR or LF (vector
//!   columns' `[a, b]` text therefore gets quoted).

use super::{Cell, RowSource};
use std::io::Write;
use std::path::Path;

/// One cell as a CSV field (unquoted; see `push_field`).
pub fn format_cell(cell: &Cell, single_precision: bool) -> String {
    match cell {
        Cell::Null => String::new(),
        Cell::Bool(b) => (if *b { "True" } else { "False" }).to_string(),
        Cell::Int(v) => v.to_string(),
        Cell::Float(v) if v.is_nan() => String::new(),
        Cell::Float(v) if single_precision => format!("{:?}", *v as f32),
        Cell::Float(v) => format!("{v:?}"),
        Cell::Str(s) => s.clone(),
    }
}

fn push_field(line: &mut String, field: &str) {
    if field.contains([',', '"', '\n', '\r']) {
        line.push('"');
        line.push_str(&field.replace('"', "\"\""));
        line.push('"');
    } else {
        line.push_str(field);
    }
}

/// Write `cols` (in the given order) of `table`'s rows — mapped through
/// `view` when present, native order otherwise — as CSV to `out_path`.
/// Returns the number of data rows written.
pub fn export_csv<T: RowSource + ?Sized>(
    table: &T,
    cols: &[usize],
    view: Option<&[u64]>,
    out_path: &Path,
) -> Result<u64, String> {
    let columns = table.columns();
    if cols.is_empty() {
        return Err("no columns to export".to_string());
    }
    if let Some(&bad) = cols.iter().find(|&&c| c >= columns.len()) {
        return Err(format!("column {bad} out of range"));
    }
    let single: Vec<bool> = cols.iter().map(|&c| columns[c].single_precision()).collect();

    let file = std::fs::File::create(out_path)
        .map_err(|e| format!("create {}: {e}", out_path.display()))?;
    let mut out = std::io::BufWriter::with_capacity(1 << 20, file);
    let werr = |e: std::io::Error| format!("write failed: {e}");

    let mut line = String::new();
    for (i, &c) in cols.iter().enumerate() {
        if i > 0 {
            line.push(',');
        }
        push_field(&mut line, &columns[c].name);
    }
    line.push('\n');
    out.write_all(line.as_bytes()).map_err(werr)?;

    let nrows = view.map(|v| v.len() as u64).unwrap_or_else(|| table.nrows());
    for i in 0..nrows {
        let row = view.map(|v| v[i as usize]).unwrap_or(i);
        line.clear();
        for (j, &c) in cols.iter().enumerate() {
            if j > 0 {
                line.push(',');
            }
            push_field(&mut line, &format_cell(&table.cell(c, row), single[j]));
        }
        line.push('\n');
        out.write_all(line.as_bytes()).map_err(werr)?;
    }
    out.flush().map_err(werr)?;
    Ok(nrows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fields_quote_only_when_needed() {
        let mut s = String::new();
        push_field(&mut s, "plain");
        s.push(',');
        push_field(&mut s, "[1, 2]");
        s.push(',');
        push_field(&mut s, "say \"hi\"");
        assert_eq!(s, "plain,\"[1, 2]\",\"say \"\"hi\"\"\"");
    }

    #[test]
    fn floats_round_trip_and_nulls_are_empty() {
        assert_eq!(format_cell(&Cell::Float(0.1), false), "0.1");
        assert_eq!(format_cell(&Cell::Float(0.3f32 as f64), true), "0.3");
        assert_eq!(format_cell(&Cell::Float(1e-12), false).parse::<f64>().unwrap(), 1e-12);
        assert_eq!(format_cell(&Cell::Float(f64::NAN), false), "");
        assert_eq!(format_cell(&Cell::Null, false), "");
        assert_eq!(format_cell(&Cell::Bool(true), false), "True");
        assert_eq!(format_cell(&Cell::Int(-7), false), "-7");
    }
}
