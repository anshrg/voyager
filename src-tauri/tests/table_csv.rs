//! CSV export (issue #2): export a sorted/filtered view of the astropy
//! fixture catalog with a reordered column subset, parse it back, and check
//! (a) the header follows the requested column order, (b) rows follow the
//! view, and (c) every value equals the source cell — floats bit-exactly,
//! since the writer emits shortest round-trip text. The astropy-expected
//! spot cells are checked too, so the text matches ground truth, not just
//! our reader. (astropy `ascii.read` of the output is verified out-of-band.)

use serde_json::Value as Json;
use std::path::PathBuf;
use voyager_lib::fits::FitsFile;
use voyager_lib::table::{csv::export_csv, Cell, FilterSpec, RowSource, SortSpec, Table};

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("fixtures")
}

fn out_path(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join("voyager-table-csv-tests");
    std::fs::create_dir_all(&dir).unwrap();
    dir.join(name)
}

/// The fixture catalog has no quoted fields, so a plain split suffices.
fn read_csv(path: &PathBuf) -> (Vec<String>, Vec<Vec<String>>) {
    let text = std::fs::read_to_string(path).unwrap();
    let mut lines = text.lines();
    let header = lines.next().unwrap().split(',').map(str::to_string).collect();
    let rows = lines.map(|l| l.split(',').map(str::to_string).collect()).collect();
    (header, rows)
}

/// Parse a float field the way a reader would for that column's type: f32
/// columns are written as shortest-f32 text, so they round-trip as f32.
fn parse_float(field: &str, single: bool) -> Option<f64> {
    if single {
        field.parse::<f32>().ok().map(f64::from)
    } else {
        field.parse::<f64>().ok()
    }
}

fn field_matches(field: &str, cell: &Cell, single: bool) -> bool {
    match cell {
        Cell::Null => field.is_empty(),
        Cell::Int(v) => field.parse::<i64>().ok() == Some(*v),
        Cell::Float(v) => parse_float(field, single) == Some(*v),
        Cell::Str(s) => field == s,
        Cell::Bool(b) => field == if *b { "True" } else { "False" },
    }
}

#[test]
fn csv_export_follows_view_and_column_order() {
    let file = FitsFile::open(&fixtures().join("sample.fits")).unwrap();
    let t = Table::open(&file, 2).unwrap();
    let view = t
        .build_view(
            Some(SortSpec { col: 3, desc: true }),
            &[FilterSpec { col: 1, query: ">150.1".to_string() }],
        )
        .unwrap();
    // NAME, FLUX, ID — a reordered subset (RA/DEC hidden).
    let cols = [4usize, 3, 0];
    let path = out_path("view.csv");
    let n = export_csv(&t, &cols, Some(&view), &path).unwrap();
    assert_eq!(n as usize, view.len());

    let (header, rows) = read_csv(&path);
    assert_eq!(header, ["NAME", "FLUX", "ID"]);
    assert_eq!(rows.len(), view.len());
    for (i, row) in rows.iter().enumerate() {
        assert_eq!(row.len(), cols.len());
        for (field, &c) in row.iter().zip(&cols) {
            let cell = t.cell(c, view[i]);
            assert!(field_matches(field, &cell, t.columns[c].single_precision()), "row {i} col {c}: {field:?} vs {cell:?}");
        }
    }
}

#[test]
fn csv_export_matches_astropy_cells() {
    let file = FitsFile::open(&fixtures().join("sample.fits")).unwrap();
    let t = Table::open(&file, 2).unwrap();
    let expected: Json =
        serde_json::from_str(&std::fs::read_to_string(fixtures().join("expected.json")).unwrap()).unwrap();
    let chk = &expected["table_checks"][0];
    assert_eq!(chk["hdu"], 2);

    let cols: Vec<usize> = (0..t.columns.len()).collect();
    let path = out_path("all.csv");
    assert_eq!(export_csv(&t, &cols, None, &path).unwrap(), t.nrows);
    let (_, rows) = read_csv(&path);
    for cc in chk["cells"].as_array().unwrap() {
        let row = cc["row"].as_u64().unwrap() as usize;
        let col = cc["col"].as_u64().unwrap() as usize;
        let field = &rows[row][col];
        let ok = match &cc["value"] {
            Json::String(s) => field == s,
            Json::Null => field.is_empty(),
            v if v.is_i64() => field.parse::<i64>().ok() == v.as_i64(),
            v => {
                let got = parse_float(field, t.columns[col].single_precision()).unwrap();
                (got - v.as_f64().unwrap()).abs() < 1e-12
            }
        };
        assert!(ok, "cell ({row},{col}) = {field:?}, astropy {}", cc["value"]);
    }
}

#[test]
fn csv_export_rejects_bad_columns() {
    let file = FitsFile::open(&fixtures().join("sample.fits")).unwrap();
    let t = Table::open(&file, 2).unwrap();
    let path = out_path("bad.csv");
    assert!(export_csv(&t, &[], None, &path).is_err());
    assert!(export_csv(&t, &[99], None, &path).is_err());
}
