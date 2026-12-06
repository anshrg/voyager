//! Session edits on a table (spreadsheet-style, issue #2 round 3): deleted
//! rows, a custom row order (rows dragged into place), cleared cells, typed
//! or pasted cell values, and generated index columns. Pure logic (no Tauri
//! types).
//!
//! The source file is never modified: edits are an overlay that every read
//! goes through — views (`order`), cells (`Edited`), and export
//! (`write::export_rows`). Memory is a bitset per touched column plus at
//! most one u64 per row for a custom order, so clearing or deleting a whole
//! million-row column costs ~128 KB, not a copy of the data.

use super::write::encode_field;
use super::{read_binary, Cell, ColKind, Column, Elem, Layout, RowSource};
use std::collections::BTreeMap;

/// A fixed-size bitset over row indices.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Bits {
    words: Vec<u64>,
}

impl Bits {
    pub fn new(n: u64) -> Bits {
        Bits { words: vec![0; n.div_ceil(64) as usize] }
    }

    pub fn get(&self, i: u64) -> bool {
        self.words
            .get((i / 64) as usize)
            .is_some_and(|w| w & (1 << (i % 64)) != 0)
    }

    pub fn set(&mut self, i: u64) {
        if let Some(w) = self.words.get_mut((i / 64) as usize) {
            *w |= 1 << (i % 64);
        }
    }

    pub fn unset(&mut self, i: u64) {
        if let Some(w) = self.words.get_mut((i / 64) as usize) {
            *w &= !(1 << (i % 64));
        }
    }

    pub fn count(&self) -> u64 {
        self.words.iter().map(|w| w.count_ones() as u64).sum()
    }
}

/// All session edits of one table. Cheap to clone relative to the data
/// (undo keeps snapshots).
#[derive(Debug, Clone, Default)]
pub struct EditState {
    /// Rows removed from every view and export.
    pub deleted: Option<Bits>,
    /// A custom order over **all** native rows (deleted ones included, so
    /// undoing a delete puts the row back where it was). `None` = file order.
    pub base: Option<Vec<u64>>,
    /// Cleared (now undefined) cells, per column index.
    pub cleared: BTreeMap<usize, Bits>,
    /// Typed-in or pasted values, per column → native row. Never `Null`
    /// (a blank entry is a clear), and already canonical for the column
    /// (see `canonical_cell`), so what's shown is exactly what's exported.
    pub values: BTreeMap<usize, BTreeMap<u64, Cell>>,
    /// Names of generated index columns, appended after the source columns
    /// (column index = n_source + k). Each holds the native row index.
    pub index_cols: Vec<String>,
}

impl EditState {
    pub fn is_deleted(&self, r: u64) -> bool {
        self.deleted.as_ref().is_some_and(|d| d.get(r))
    }

    pub fn deleted_count(&self) -> u64 {
        self.deleted.as_ref().map_or(0, Bits::count)
    }

    pub fn has_clears(&self, col: usize) -> bool {
        self.cleared.contains_key(&col)
    }

    pub fn is_cleared(&self, col: usize, r: u64) -> bool {
        self.cleared.get(&col).is_some_and(|b| b.get(r))
    }

    /// A typed/pasted value for this cell, if any.
    pub fn value(&self, col: usize, r: u64) -> Option<&Cell> {
        self.values.get(&col)?.get(&r)
    }

    /// Does column `col` carry any cell edits (clears or values)?
    pub fn touched(&self, col: usize) -> bool {
        self.cleared.contains_key(&col) || self.values.contains_key(&col)
    }

    /// Is the row order user-defined (rows were dragged)? Then a coordinate
    /// filter keeps it instead of ordering nearest first.
    pub fn manual_order(&self) -> bool {
        self.base.is_some()
    }

    /// The rows every view starts from, in order: the custom order (or file
    /// order) minus deleted rows. `None` when that's just `0..nrows`.
    pub fn order(&self, nrows: u64) -> Option<Vec<u64>> {
        if self.base.is_none() && self.deleted.is_none() {
            return None;
        }
        let keep = |r: &u64| !self.is_deleted(*r);
        Some(match &self.base {
            Some(b) => b.iter().copied().filter(keep).collect(),
            None => (0..nrows).filter(keep).collect(),
        })
    }

    /// Delete native `rows` (out-of-range indices are ignored). Returns how
    /// many rows were newly deleted.
    pub fn delete_rows(&mut self, nrows: u64, rows: &[u64]) -> u64 {
        let before = self.deleted_count();
        let d = self.deleted.get_or_insert_with(|| Bits::new(nrows));
        for &r in rows.iter().filter(|&&r| r < nrows) {
            d.set(r);
        }
        self.deleted_count() - before
    }

    /// Clear every (row, col) cell in `rows` × `cols`.
    pub fn clear_cells(&mut self, nrows: u64, rows: &[u64], cols: &[usize]) {
        for &c in cols {
            let b = self.cleared.entry(c).or_insert_with(|| Bits::new(nrows));
            for &r in rows.iter().filter(|&&r| r < nrows) {
                b.set(r);
            }
            if let Some(v) = self.values.get_mut(&c) {
                for r in rows {
                    v.remove(r);
                }
                if v.is_empty() {
                    self.values.remove(&c);
                }
            }
        }
    }

    /// Set cells to values (`(native row, column, value)`; out-of-range rows
    /// are ignored). `Null` clears the cell. Values must already be
    /// canonical for their column (`canonical_cell`).
    pub fn set_cells(&mut self, nrows: u64, cells: Vec<(u64, usize, Cell)>) {
        for (r, c, v) in cells {
            if r >= nrows {
                continue;
            }
            if v == Cell::Null {
                self.clear_cells(nrows, &[r], &[c]);
                continue;
            }
            if let Some(b) = self.cleared.get_mut(&c) {
                b.unset(r);
                if b.count() == 0 {
                    self.cleared.remove(&c);
                }
            }
            self.values.entry(c).or_default().insert(r, v);
        }
    }

    /// Move `moved` (native rows, in the order they're shown) so they sit
    /// just before view position `to` of `view` (the rows as currently
    /// shown, after sort/filter; `to == view.len()` = after the last one).
    ///
    /// The shown order is first baked into the custom order — rows shown
    /// keep their displayed order in the slots they occupy, hidden
    /// (filtered-out/deleted) rows stay put — so dragging in a sorted view
    /// does what it looks like (the sort becomes the row order, as in a
    /// spreadsheet).
    pub fn move_rows(&mut self, nrows: u64, view: &[u64], moved: &[u64], to: usize) {
        let mut base: Vec<u64> = self.base.take().unwrap_or_else(|| (0..nrows).collect());
        let mut shown = Bits::new(nrows);
        for &r in view {
            shown.set(r);
        }
        let mut it = view.iter();
        for slot in base.iter_mut() {
            if shown.get(*slot) {
                if let Some(&r) = it.next() {
                    *slot = r;
                }
            }
        }
        let mut is_moved = Bits::new(nrows);
        for &r in moved {
            is_moved.set(r);
        }
        let mut rest: Vec<u64> = base.into_iter().filter(|&r| !is_moved.get(r)).collect();
        // Insert before the first unmoved shown row at/after the drop point,
        // else just after the last unmoved shown row before it.
        let before = view.get(to..).and_then(|v| v.iter().find(|&&r| !is_moved.get(r)));
        let at = match before {
            Some(t) => rest.iter().position(|r| r == t).unwrap_or(rest.len()),
            None => view[..to.min(view.len())]
                .iter()
                .rev()
                .find(|&&r| !is_moved.get(r))
                .and_then(|l| rest.iter().position(|r| r == l))
                .map_or(rest.len(), |p| p + 1),
        };
        rest.splice(at..at, moved.iter().copied().filter(|&r| r < nrows));
        self.base = Some(rest);
    }

    /// Append a generated index column, named `INDEX` (or `INDEX_2`, … if
    /// taken). Returns its name.
    pub fn add_index_column(&mut self, source: &[Column]) -> String {
        let taken = |n: &str| {
            source.iter().any(|c| c.name.eq_ignore_ascii_case(n))
                || self.index_cols.iter().any(|c| c.eq_ignore_ascii_case(n))
        };
        let mut name = "INDEX".to_string();
        let mut k = 2;
        while taken(&name) {
            name = format!("INDEX_{k}");
            k += 1;
        }
        self.index_cols.push(name.clone());
        name
    }

    /// Source columns followed by the generated index columns.
    pub fn columns(&self, source: &[Column]) -> Vec<Column> {
        let mut out = source.to_vec();
        for name in &self.index_cols {
            out.push(Column {
                index: out.len(),
                name: name.clone(),
                unit: None,
                tform: "K".to_string(),
                kind: ColKind::Int,
                repeat: 1,
                sortable: true,
                editable: false,
                // Never consulted — `Edited::cell` answers these directly.
                layout: Layout::Binary { offset: 0, elem: Elem::I64, repeat: 1, scale: 1.0, zero: 0.0, tnull: None },
            });
        }
        out
    }

    /// Apply this edit set's cleared cells and values to a native-order
    /// column.
    pub fn patch(&self, col: usize, cells: &mut [Cell]) {
        if let Some(b) = self.cleared.get(&col) {
            for (r, c) in cells.iter_mut().enumerate() {
                if b.get(r as u64) {
                    *c = Cell::Null;
                }
            }
        }
        if let Some(vals) = self.values.get(&col) {
            for (&r, v) in vals {
                if let Some(c) = cells.get_mut(r as usize) {
                    *c = v.clone();
                }
            }
        }
    }
}

/// Parse typed/pasted text as a value for column `c`: blank → `Null`;
/// numbers for numeric columns (integers stay exact); T/F/true/false/1/0
/// for logicals; text as-is (trimmed) for strings. Then made canonical.
pub fn parse_cell(c: &Column, text: &str) -> Result<Cell, String> {
    let t = text.trim();
    if t.is_empty() {
        return Ok(Cell::Null);
    }
    let name = &c.name;
    let number = |t: &str| -> Result<Cell, String> {
        if let Ok(i) = t.parse::<i64>() {
            return Ok(Cell::Int(i));
        }
        match t.replace(['D', 'd'], "E").parse::<f64>() {
            Ok(f) if f.is_nan() => Ok(Cell::Null),
            Ok(f) => Ok(Cell::Float(f)),
            Err(_) => Err(format!("{name}: {t:?} isn't a number")),
        }
    };
    let v = match c.kind {
        ColKind::Int | ColKind::Float => number(t)?,
        ColKind::Logical => match t.to_ascii_lowercase().as_str() {
            "t" | "true" | "1" | "y" | "yes" => Cell::Bool(true),
            "f" | "false" | "0" | "n" | "no" => Cell::Bool(false),
            _ => return Err(format!("{name}: {t:?} isn't T or F")),
        },
        ColKind::Str => Cell::Str(t.to_string()),
        ColKind::Other => return Err(format!("{name} holds vectors/binary data; it can't be edited")),
    };
    canonical_cell(c, v)
}

/// The value as the column actually stores it: encoded into the column's
/// FITS field and read back (so a float32 column holds the float32 value,
/// scaled integers round to their step, out-of-range values are refused).
/// ASCII-table columns keep the parsed value (they can't be exported yet).
pub fn canonical_cell(c: &Column, v: Cell) -> Result<Cell, String> {
    if v == Cell::Null {
        return Ok(v);
    }
    let Layout::Binary { elem, repeat, scale, zero, tnull, .. } = &c.layout else {
        return Ok(v);
    };
    let bytes = encode_field(c, &v)?;
    Ok(read_binary(&bytes, 0, *elem, *repeat, *scale, *zero, *tnull))
}

/// A table seen through its edits: generated index columns appended and
/// cleared cells read as `Null`. Row membership/order is the view's job
/// (`EditState::order`); `cell` still answers deleted rows.
pub struct Edited<'a, T: RowSource + ?Sized> {
    inner: &'a T,
    edits: &'a EditState,
    columns: Vec<Column>,
    n_src: usize,
}

impl<'a, T: RowSource + ?Sized> Edited<'a, T> {
    pub fn new(inner: &'a T, edits: &'a EditState) -> Edited<'a, T> {
        let columns = edits.columns(inner.columns());
        Edited { inner, edits, columns, n_src: inner.columns().len() }
    }

    fn virtual_column(&self, nrows: u64) -> Vec<Cell> {
        (0..nrows).map(|r| Cell::Int(r as i64)).collect()
    }
}

impl<T: RowSource + ?Sized> RowSource for Edited<'_, T> {
    fn columns(&self) -> &[Column] {
        &self.columns
    }

    fn nrows(&self) -> u64 {
        self.inner.nrows()
    }

    fn cell(&self, col: usize, row: u64) -> Cell {
        if col >= self.columns.len() || row >= self.inner.nrows() {
            return Cell::Null;
        }
        if col >= self.n_src {
            return Cell::Int(row as i64);
        }
        if let Some(v) = self.edits.value(col, row) {
            return v.clone();
        }
        if self.edits.is_cleared(col, row) {
            return Cell::Null;
        }
        self.inner.cell(col, row)
    }

    // Forward to the source's one-pass extraction (see `RowSource`), then
    // overlay the edits.
    fn extract_columns(&self, cols: &[usize]) -> Vec<Vec<Cell>> {
        let src: Vec<usize> = cols.iter().copied().filter(|&c| c < self.n_src).collect();
        let mut got = self.inner.extract_columns(&src).into_iter();
        cols.iter()
            .map(|&c| {
                if c < self.n_src {
                    let mut cells = got.next().unwrap_or_default();
                    self.edits.patch(c, &mut cells);
                    cells
                } else if c < self.columns.len() {
                    self.virtual_column(self.inner.nrows())
                } else {
                    vec![Cell::Null; self.inner.nrows() as usize]
                }
            })
            .collect()
    }

    fn extract_column(&self, col: usize) -> Vec<Cell> {
        self.extract_columns(&[col]).pop().unwrap()
    }

    fn column_f64(&self, col: usize) -> Vec<f64> {
        self.columns_f64(&[col]).pop().unwrap()
    }

    fn columns_f64(&self, cols: &[usize]) -> Vec<Vec<f64>> {
        self.extract_columns(cols)
            .into_iter()
            .map(|cells| cells.iter().map(Cell::as_f64).collect())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bits_set_get_count() {
        let mut b = Bits::new(130);
        for i in [0, 63, 64, 129] {
            b.set(i);
        }
        b.set(500); // out of range: ignored
        assert!(b.get(0) && b.get(63) && b.get(64) && b.get(129));
        assert!(!b.get(1) && !b.get(128) && !b.get(500));
        assert_eq!(b.count(), 4);
    }

    #[test]
    fn order_skips_deleted_and_follows_custom_order() {
        let mut e = EditState::default();
        assert_eq!(e.order(5), None);
        e.delete_rows(5, &[1, 3]);
        assert_eq!(e.order(5).unwrap(), [0, 2, 4]);
        e.base = Some(vec![4, 3, 2, 1, 0]);
        assert_eq!(e.order(5).unwrap(), [4, 2, 0]);
    }

    #[test]
    fn move_rows_in_file_order() {
        let mut e = EditState::default();
        let view: Vec<u64> = (0..6).collect();
        // Drag rows 4,5 to before position 1.
        e.move_rows(6, &view, &[4, 5], 1);
        assert_eq!(e.base.as_deref().unwrap(), [0, 4, 5, 1, 2, 3]);
        // Drag row 0 to the end.
        let view = e.order(6).unwrap();
        e.move_rows(6, &view, &[0], view.len());
        assert_eq!(e.base.as_deref().unwrap(), [4, 5, 1, 2, 3, 0]);
    }

    #[test]
    fn move_rows_bakes_a_sorted_view() {
        let mut e = EditState::default();
        // Shown sorted descending; move row 0 (shown last) to the top.
        let view = [3, 2, 1, 0];
        e.move_rows(4, &view, &[0], 0);
        assert_eq!(e.base.as_deref().unwrap(), [0, 3, 2, 1]);
    }

    #[test]
    fn move_rows_in_a_filtered_view_leaves_hidden_rows_in_place() {
        let mut e = EditState::default();
        // 0..6 with only the odd rows shown; move 5 before 1.
        let view = [1, 3, 5];
        e.move_rows(6, &view, &[5], 0);
        assert_eq!(e.base.as_deref().unwrap(), [0, 5, 1, 2, 3, 4]);
        assert_eq!(e.order(6).unwrap(), [0, 5, 1, 2, 3, 4]);
    }

    #[test]
    fn move_rows_onto_itself_is_a_no_op() {
        let mut e = EditState::default();
        let view: Vec<u64> = (0..4).collect();
        e.move_rows(4, &view, &[1, 2], 2); // drop inside the moved block
        assert_eq!(e.base.as_deref().unwrap(), [0, 1, 2, 3]);
        e.move_rows(4, &view, &[1, 2], 3);
        assert_eq!(e.base.as_deref().unwrap(), [0, 1, 2, 3]);
    }

    fn col(kind: ColKind, tform: &str, elem: Elem, repeat: usize, scale: f64, zero: f64, tnull: Option<i64>) -> Column {
        Column {
            index: 0,
            name: "C".to_string(),
            unit: None,
            tform: tform.to_string(),
            kind,
            repeat,
            sortable: true,
            editable: true,
            layout: Layout::Binary { offset: 0, elem, repeat, scale, zero, tnull },
        }
    }

    #[test]
    fn parse_cell_is_typed_and_canonical() {
        let j = col(ColKind::Int, "J", Elem::I32, 1, 1.0, 0.0, Some(-1));
        assert_eq!(parse_cell(&j, " 42 ").unwrap(), Cell::Int(42));
        assert_eq!(parse_cell(&j, "42.0").unwrap(), Cell::Int(42));
        assert_eq!(parse_cell(&j, "").unwrap(), Cell::Null);
        assert!(parse_cell(&j, "4.5").is_err(), "not an integer");
        assert!(parse_cell(&j, "abc").is_err());
        assert!(parse_cell(&j, "3000000000").is_err(), "out of range for J");
        assert!(parse_cell(&j, "-1").is_err(), "the TNULL value");
        let b = col(ColKind::Int, "B", Elem::U8, 1, 1.0, 0.0, None);
        assert!(parse_cell(&b, "256").is_err() && parse_cell(&b, "-1").is_err());
        // Unsigned 16-bit convention (TZERO 32768).
        let u = col(ColKind::Int, "I", Elem::I16, 1, 1.0, 32768.0, None);
        assert_eq!(parse_cell(&u, "65535").unwrap(), Cell::Int(65535));
        assert!(parse_cell(&u, "-1").is_err());
        let e = col(ColKind::Float, "E", Elem::F32, 1, 1.0, 0.0, None);
        assert_eq!(parse_cell(&e, "0.1").unwrap(), Cell::Float(0.1f32 as f64), "stored as float32");
        assert_eq!(parse_cell(&e, "1D3").unwrap(), Cell::Float(1000.0));
        assert_eq!(parse_cell(&e, "nan").unwrap(), Cell::Null);
        let d = col(ColKind::Float, "D", Elem::F64, 1, 1.0, 0.0, None);
        assert_eq!(parse_cell(&d, "7").unwrap(), Cell::Float(7.0));
        let l = col(ColKind::Logical, "L", Elem::Logical, 1, 1.0, 0.0, None);
        assert_eq!(parse_cell(&l, "true").unwrap(), Cell::Bool(true));
        assert_eq!(parse_cell(&l, "F").unwrap(), Cell::Bool(false));
        assert!(parse_cell(&l, "maybe").is_err());
        let a = col(ColKind::Str, "8A", Elem::Char, 8, 1.0, 0.0, None);
        assert_eq!(parse_cell(&a, "NGC 1275").unwrap(), Cell::Str("NGC 1275".into()));
        assert!(parse_cell(&a, "much too long").is_err());
        let v = col(ColKind::Other, "3E", Elem::F32, 3, 1.0, 0.0, None);
        assert!(parse_cell(&v, "1").is_err());
    }

    #[test]
    fn set_and_clear_cells_replace_each_other() {
        let mut e = EditState::default();
        e.clear_cells(10, &[1, 2], &[0]);
        e.set_cells(10, vec![(1, 0, Cell::Int(5)), (20, 0, Cell::Int(1))]);
        assert_eq!(e.value(0, 1), Some(&Cell::Int(5)));
        assert!(!e.is_cleared(0, 1) && e.is_cleared(0, 2));
        e.clear_cells(10, &[1], &[0]);
        assert_eq!(e.value(0, 1), None);
        assert!(e.is_cleared(0, 1));
        e.set_cells(10, vec![(3, 1, Cell::Str("x".into())), (3, 1, Cell::Null)]);
        assert_eq!(e.value(1, 3), None);
        assert!(e.is_cleared(1, 3) && e.touched(1));
        let mut cells = vec![Cell::Int(0); 4];
        e.set_cells(10, vec![(0, 0, Cell::Int(9))]);
        e.patch(0, &mut cells);
        assert_eq!(cells, [Cell::Int(9), Cell::Null, Cell::Null, Cell::Int(0)]);
    }

    #[test]
    fn index_column_names_avoid_collisions() {
        let mut e = EditState::default();
        let src: Vec<Column> = Vec::new();
        assert_eq!(e.add_index_column(&src), "INDEX");
        assert_eq!(e.add_index_column(&src), "INDEX_2");
        let cols = e.columns(&src);
        assert_eq!(cols.len(), 2);
        assert_eq!(cols[1].index, 1);
    }
}
