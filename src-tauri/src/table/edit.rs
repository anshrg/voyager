//! Session edits on a table (spreadsheet-style, issue #2 round 3): deleted
//! rows, a custom row order (rows dragged into place), cleared cells, and
//! generated index columns. Pure logic (no Tauri types).
//!
//! The source file is never modified: edits are an overlay that every read
//! goes through — views (`order`), cells (`Edited`), and export
//! (`write::export_rows`). Memory is a bitset per touched column plus at
//! most one u64 per row for a custom order, so clearing or deleting a whole
//! million-row column costs ~128 KB, not a copy of the data.

use super::{Cell, ColKind, Column, Elem, Layout, RowSource};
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
                // Never consulted — `Edited::cell` answers these directly.
                layout: Layout::Binary { offset: 0, elem: Elem::I64, repeat: 1, scale: 1.0, zero: 0.0, tnull: None },
            });
        }
        out
    }

    /// Blank this edit set's cleared cells in a native-order column.
    pub fn patch(&self, col: usize, cells: &mut [Cell]) {
        if let Some(b) = self.cleared.get(&col) {
            for (r, c) in cells.iter_mut().enumerate() {
                if b.get(r as u64) {
                    *c = Cell::Null;
                }
            }
        }
    }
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
