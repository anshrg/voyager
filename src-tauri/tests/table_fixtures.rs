//! Ground-truth tests for the table reader against astropy-generated
//! fixtures (scripts/gen_fixtures.py writes the `table_checks` block of
//! expected.json). Covers BINTABLE and ASCII TABLE column metadata, cell
//! values, sort order, and filter counts. Regenerate fixtures with:
//!   scripts/venv/bin/python scripts/gen_fixtures.py

use voyager_lib::fits::FitsFile;
use voyager_lib::table::{
    build_view_from, cone_distances, Cell, ConeShape, ConeSpec, FilterSpec, RowSource, SortSpec, Table,
};
use serde_json::Value as Json;
use std::path::PathBuf;

fn load() -> (FitsFile, Json) {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("fixtures");
    let expected: Json = serde_json::from_str(
        &std::fs::read_to_string(dir.join("expected.json"))
            .expect("expected.json missing — run scripts/gen_fixtures.py"),
    )
    .unwrap();
    let file = FitsFile::open(&dir.join("sample.fits")).expect("open sample.fits");
    (file, expected)
}

/// Compare a Cell against expected JSON (number tolerant, string/int exact).
fn cell_matches(cell: &Cell, exp: &Json) -> bool {
    match (cell, exp) {
        (Cell::Null, Json::Null) => true,
        (Cell::Int(v), _) if exp.is_i64() => *v == exp.as_i64().unwrap(),
        (Cell::Int(v), _) if exp.is_f64() => (*v as f64 - exp.as_f64().unwrap()).abs() < 1e-9,
        (Cell::Float(v), _) if exp.is_number() => (v - exp.as_f64().unwrap()).abs() < 1e-4,
        (Cell::Str(s), Json::String(e)) => s == e,
        (Cell::Bool(b), Json::Bool(e)) => b == e,
        _ => false,
    }
}

#[test]
fn table_columns_cells_sort_filter_match_astropy() {
    let (file, expected) = load();
    let checks = expected["table_checks"].as_array().unwrap();
    assert!(!checks.is_empty(), "no table_checks in fixture");

    for chk in checks {
        let hdu = chk["hdu"].as_u64().unwrap() as usize;
        let table = Table::open(&file, hdu).expect("open table HDU");

        assert_eq!(table.nrows, chk["nrows"].as_u64().unwrap(), "hdu {hdu} nrows");

        // Column metadata.
        let cols = chk["columns"].as_array().unwrap();
        assert_eq!(table.columns.len(), cols.len(), "hdu {hdu} column count");
        for (c, exp) in table.columns.iter().zip(cols) {
            assert_eq!(c.name, exp["name"].as_str().unwrap(), "hdu {hdu} col name");
            let kind = format!("{:?}", c.kind).to_lowercase();
            assert_eq!(kind, exp["kind"].as_str().unwrap(), "hdu {hdu} col {} kind", c.name);
            assert_eq!(
                c.repeat as u64,
                exp["repeat"].as_u64().unwrap(),
                "hdu {hdu} col {} repeat",
                c.name
            );
            assert_eq!(c.sortable, exp["sortable"].as_bool().unwrap(), "hdu {hdu} col {} sortable", c.name);
            assert_eq!(c.unit.as_deref(), exp["unit"].as_str(), "hdu {hdu} col {} unit", c.name);
        }

        // Cell spot-checks.
        for cc in chk["cells"].as_array().unwrap() {
            let row = cc["row"].as_u64().unwrap();
            let col = cc["col"].as_u64().unwrap() as usize;
            let cell = table.cell(col, row);
            assert!(
                cell_matches(&cell, &cc["value"]),
                "hdu {hdu} cell ({row},{col}) = {cell:?}, expected {}",
                cc["value"]
            );
        }

        // Ascending sort: the first N rows of the view must match argsort.
        let sort = &chk["sort"];
        let spec = SortSpec {
            col: sort["col"].as_u64().unwrap() as usize,
            desc: sort["desc"].as_bool().unwrap(),
        };
        let view = table.build_view(Some(spec), &[]).expect("sort produces a view");
        let top: Vec<u64> = sort["top"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).collect();
        assert_eq!(&view[..top.len()], &top[..], "hdu {hdu} sort order (first {})", top.len());

        // Filters: resulting row count matches the reference.
        for f in chk["filters"].as_array().unwrap() {
            let spec = FilterSpec {
                col: f["col"].as_u64().unwrap() as usize,
                query: f["query"].as_str().unwrap().to_string(),
            };
            let view = table.build_view(None, &[spec]).expect("filter produces a view");
            assert_eq!(
                view.len() as u64,
                f["count"].as_u64().unwrap(),
                "hdu {hdu} filter {:?} count",
                f["query"]
            );
        }

        // Coordinate filter: membership and nearest-first order vs astropy.
        for cone in chk.get("cones").and_then(|c| c.as_array()).into_iter().flatten() {
            let spec = ConeSpec {
                ra_deg: cone["ra"].as_f64().unwrap(),
                dec_deg: cone["dec"].as_f64().unwrap(),
                radius_deg: cone["radius_arcsec"].as_f64().unwrap() / 3600.0,
                shape: if cone["shape"] == "box" { ConeShape::Box } else { ConeShape::Circle },
            };
            let (ra, dec) = (table.extract_column(1), table.extract_column(2));
            let dist = cone_distances(&spec, &ra, &dec);
            let view = build_view_from(None, &[], &table.columns, None, &[], Some(&dist), table.nrows)
                .expect("cone view");
            let rows: Vec<u64> =
                cone["rows"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).collect();
            assert!(!rows.is_empty(), "cone check is vacuous");
            assert_eq!(view, rows, "hdu {hdu} cone {} {}", cone["shape"], cone["radius_arcsec"]);
            for (r, want) in rows.iter().zip(cone["sep_deg"].as_array().unwrap()) {
                let got = dist[*r as usize];
                assert!((got - want.as_f64().unwrap()).abs() < 1e-6 / 3600.0, "sep row {r}");
            }
        }

        // Per-column filters are ANDed, then sorted: the full row order must
        // match numpy's mask + argsort.
        if let Some(comb) = chk.get("combined") {
            let filters: Vec<FilterSpec> = comb["filters"]
                .as_array()
                .unwrap()
                .iter()
                .map(|f| FilterSpec {
                    col: f["col"].as_u64().unwrap() as usize,
                    query: f["query"].as_str().unwrap().to_string(),
                })
                .collect();
            let spec = SortSpec {
                col: comb["sort"]["col"].as_u64().unwrap() as usize,
                desc: comb["sort"]["desc"].as_bool().unwrap(),
            };
            let view = table.build_view(Some(spec), &filters).expect("combined view");
            let rows: Vec<u64> =
                comb["rows"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).collect();
            assert!(rows.len() > 10, "combined check should keep a meaningful subset");
            assert_eq!(view, rows, "hdu {hdu} combined filters + sort");
        }
    }
}

/// The streaming multi-column extractor (`Table::extract_columns`, the cold
/// sort/crossmatch fast path) must be cell-for-cell identical to the
/// bounds-checked per-cell mmap path on every fixture table.
#[test]
fn streamed_extraction_matches_per_cell_path() {
    let (file, expected) = load();
    for chk in expected["table_checks"].as_array().unwrap() {
        let hdu = chk["hdu"].as_u64().unwrap() as usize;
        let table = Table::open(&file, hdu).expect("open table HDU");
        let cols: Vec<usize> = (0..table.columns.len()).collect();
        let streamed = table.extract_columns(&cols);
        assert_eq!(streamed.len(), cols.len());
        for (c, col_cells) in streamed.iter().enumerate() {
            assert_eq!(col_cells.len() as u64, table.nrows, "hdu {hdu} col {c} len");
            for (r, got) in col_cells.iter().enumerate() {
                assert_eq!(*got, table.cell(c, r as u64), "hdu {hdu} col {c} row {r}");
            }
        }
    }
}
