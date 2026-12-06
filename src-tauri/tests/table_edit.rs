//! Session edits (deleted rows, custom row order, cleared cells, generated
//! index columns): views, FITS export and CSV export must all see the
//! table exactly as edited. FITS output is re-read with our reader (TNULL
//! for integer nulls); astropy readability is checked out-of-band (see
//! docs/STATE.md).

use std::path::PathBuf;
use voyager_lib::fits::FitsFile;
use voyager_lib::table::edit::{parse_cell, Edited, EditState};
use voyager_lib::table::write::export_rows;
use voyager_lib::table::{build_view_over, Cell, RowSource, SortSpec, Table};

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("fixtures")
}

fn out_path(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join("voyager-table-edit-tests");
    std::fs::create_dir_all(&dir).unwrap();
    dir.join(name)
}

/// Catalog HDU 2: ID (J), RA (D), DEC (D), FLUX (E), NAME (16A), 123 rows.
fn edited_state(t: &Table) -> EditState {
    let n = t.nrows;
    let mut e = EditState::default();
    e.delete_rows(n, &[1, 2, 50]);
    // Clear ID (int), FLUX (float32) and NAME (string) on a few rows.
    e.clear_cells(n, &[0, 3, 7], &[0, 3, 4]);
    // Typed values (int, float32, float64, string), one replacing a clear.
    let typed = [(5u64, 0usize, "777"), (6, 3, "0.1"), (8, 1, "12.5"), (9, 4, "edited"), (3, 0, "-5")];
    let cells = typed.iter().map(|&(r, c, s)| (r, c, parse_cell(&t.columns[c], s).unwrap())).collect();
    e.set_cells(n, cells);
    // Move rows 10..12 to the top of the (file-order) view.
    let view = e.order(n).unwrap();
    e.move_rows(n, &view, &[10, 11, 12], 0);
    e.add_index_column(&t.columns);
    e
}

#[test]
fn edited_view_reads_and_orders() {
    let file = FitsFile::open(&fixtures().join("sample.fits")).unwrap();
    let t = Table::open(&file, 2).unwrap();
    let e = edited_state(&t);
    let order = e.order(t.nrows).unwrap();
    assert_eq!(order.len() as u64, t.nrows - 3);
    assert_eq!(&order[..5], &[10, 11, 12, 0, 3]);
    assert!(!order.contains(&1) && !order.contains(&50));

    let ed = Edited::new(&t, &e);
    assert_eq!(ed.columns().len(), t.columns.len() + 1);
    assert_eq!(ed.columns().last().unwrap().name, "INDEX");
    assert_eq!(ed.cell(0, 0), Cell::Null, "cleared int");
    assert_eq!(ed.cell(3, 7), Cell::Null, "cleared float");
    assert_eq!(ed.cell(4, 0), Cell::Null, "cleared string");
    assert_eq!(ed.cell(1, 3), t.cell(1, 3), "untouched column");
    assert_eq!(ed.cell(5, 42), Cell::Int(42), "index column = native row");
    assert_eq!(ed.cell(0, 5), Cell::Int(777), "typed int");
    assert_eq!(ed.cell(3, 6), Cell::Float(0.1f32 as f64), "typed float32 (canonical)");
    assert_eq!(ed.cell(4, 9), Cell::Str("edited".into()), "typed string");
    assert_eq!(ed.cell(0, 3), Cell::Int(-5), "typed over a cleared cell");
    // The streamed extraction applies the same overlay.
    let cols = ed.extract_columns(&[0, 5]);
    for r in 0..t.nrows {
        assert_eq!(cols[0][r as usize], ed.cell(0, r));
        assert_eq!(cols[1][r as usize], Cell::Int(r as i64));
    }

    // A sort over the edited base keeps base order for ties, skips deleted
    // rows, and a cone keeps the custom order (no nearest-first).
    let flux = ed.extract_column(3);
    let v = build_view_over(
        Some(SortSpec { col: 3, desc: false }),
        &[],
        ed.columns(),
        Some(&flux),
        &[],
        None,
        t.nrows,
        Some(&order),
        true,
    )
    .unwrap();
    assert_eq!(v.len(), order.len());
    assert_eq!(*v.last().unwrap(), 7, "cleared FLUX (null) sorts last");
    let dist: Vec<f64> = (0..t.nrows).map(|r| if r % 2 == 0 { (200 - r) as f64 } else { f64::NAN }).collect();
    let v = build_view_over(None, &[], ed.columns(), None, &[], Some(&dist), t.nrows, Some(&order), true).unwrap();
    let want: Vec<u64> = order.iter().copied().filter(|r| r % 2 == 0).collect();
    assert_eq!(v, want, "custom order survives a cone filter");
}

#[test]
fn edited_fits_export_round_trips() {
    let file = FitsFile::open(&fixtures().join("sample.fits")).unwrap();
    let t = Table::open(&file, 2).unwrap();
    let e = edited_state(&t);
    let order = e.order(t.nrows).unwrap();
    let ed = Edited::new(&t, &e);

    // All columns (index last), then a subset with the index column first.
    for (name, select) in [("edited_all.fits", None), ("edited_subset.fits", Some(vec![5usize, 4, 0, 3]))] {
        let path = out_path(name);
        let n = export_rows(&t, Some(&order), select.as_deref(), Some(&e), Some("EDITED"), &path).unwrap();
        assert_eq!(n as usize, order.len());
        let out_file = FitsFile::open(&path).unwrap();
        let out = Table::open(&out_file, 1).unwrap();
        let cols: Vec<usize> = select.clone().unwrap_or_else(|| (0..ed.columns().len()).collect());
        assert_eq!(out.columns.len(), cols.len());
        for (k, &c) in cols.iter().enumerate() {
            assert_eq!(out.columns[k].name, ed.columns()[c].name, "{name} col {k}");
        }
        for (k, &src) in order.iter().enumerate() {
            for (oc, &c) in cols.iter().enumerate() {
                let want = match (ed.cell(c, src), c) {
                    (Cell::Null, 4) => Cell::Str(String::new()), // FITS strings have no null
                    (w, _) => w,
                };
                assert_eq!(out.cell(oc, k as u64), want, "{name} out-row {k} (src {src}) col {c}");
            }
        }
    }
}

#[test]
fn edited_csv_export() {
    let file = FitsFile::open(&fixtures().join("sample.fits")).unwrap();
    let t = Table::open(&file, 2).unwrap();
    let e = edited_state(&t);
    let order = e.order(t.nrows).unwrap();
    let ed = Edited::new(&t, &e);
    let path = out_path("edited.csv");
    voyager_lib::table::csv::export_csv(&ed, &[5, 0, 4], Some(&order), &path).unwrap();
    let text = std::fs::read_to_string(&path).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines[0], "INDEX,ID,NAME");
    assert_eq!(lines.len(), order.len() + 1);
    // Row 0 (4th shown) had ID and NAME cleared → empty fields.
    assert_eq!(lines[4], "0,,");
    assert!(lines[1].starts_with("10,"), "{}", lines[1]);
}
