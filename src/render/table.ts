// Virtualized table viewer (M4 + issue #2 polish), spreadsheet-style:
// - a row-number gutter on the left: position in the current view, 0-based
//   (a stable per-row ID is a generated INDEX column — right-click a header);
// - header rows: column names (click selects the column, drag reorders, the
//   right edge resizes, the ▲▼ control sorts), units (only when any column has
//   one), and a per-column filter row (ANDed);
// - selection like Sheets: click a cell, shift-click / shift-arrows for a
//   block, click a gutter number for whole rows (shift/⌘ extend/toggle), a
//   header for whole columns, a header-row label for that row (names /
//   units), ⌘A for everything. ⌘C copies; whole rows/columns include the
//   column names, cell blocks don't (⇧⌘C adds them);
// - session edits (never written to the file; Export saves them): ⌫ clears
//   the selected cells, ⌘X cuts, ⌘⌫ / right-click delete rows or columns,
//   dragging selected row numbers moves rows, right-click → index column;
//   ⌘Z undoes. Row edits live in the backend (`table_edit`) so sort, filter
//   and export all see them; column deletion is a layout change here;
// - an optional sky-region filter (coordinate search → Filter): rows inside a
//   circle/box, nearest first until the user picks a column sort.
//
// Only the visible row window is in the DOM — a tall spacer establishes the
// scroll height, rows are absolutely positioned and fetched from the backend
// in chunks (cached, so scrolling back is instant). Sort/filter run in Rust.
// Column layout + sort + filters are remembered per table for the session.

import {
  clipboardText,
  tableColumns,
  tableEdit,
  tableRows,
  tableUndo,
  tableView,
  tableViewPos,
  type TableCell,
  type TableColumn,
  type TableCone,
  type TableEditOp,
  type TableEditResult,
  type TableFilter,
  type TableSort,
} from "../api";

const ROW_H = 22; // px per row; must match .table-row height in CSS
const CHUNK = 200; // rows fetched per backend request
const OVERSCAN = 8; // extra rows rendered above/below the viewport
const MIN_COL_W = 40;
const DRAG_THRESHOLD = 4; // px before a header press becomes a reorder drag
const MAX_COPY_ROWS = 100_000;
const FLASH_MS = 700;
const MAX_UNDO = 100;
const MAX_PASTE_CELLS = 1_000_000;

/** A coordinate filter plus how to describe it in the table bar. */
export interface ConeFilter extends TableCone {
  label: string;
}

/** Per-table layout + query state, kept for the session. */
interface TableState {
  order: number[]; // column indices in display order (hidden ones included)
  hidden: Set<number>;
  widths: number[]; // by column index
  sort: TableSort | null;
  filters: Map<number, string>; // column index → raw query
  cone: ConeFilter | null;
  /** The column sort in effect before a cone filter switched to distance
   *  order — restored by "previous sort", Esc, or removing the filter. */
  sortBeforeCone: TableSort | null;
  /** Deleted columns (gone from the view, the column list and exports). */
  deleted: Set<number>;
  /** Undo stack, newest last: row/cell edits live in the backend (undo =
   *  `tableUndo`), column deletes are restored here. */
  undo: UndoEntry[];
}

type UndoEntry =
  /** A backend edit; `sort` = the sort a row move baked in (restored too). */
  | { kind: "backend"; sort?: { sort: TableSort | null; before: TableSort | null } }
  | { kind: "delcols"; cols: number[] };

/** View positions as inclusive, disjoint, sorted [lo, hi] ranges. */
type Ranges = Array<[number, number]>;

/** What's selected. Column positions are visible *slots* (display order). */
type Sel =
  | { kind: "none" }
  | { kind: "cells"; r0: number; r1: number; c0: number; c1: number }
  | { kind: "rows"; ranges: Ranges }
  | { kind: "cols"; c0: number; c1: number }
  | { kind: "all" }
  | { kind: "hdr"; which: "name" | "unit" };

interface Chunk {
  rows: TableCell[][];
  index: number[];
}

/** Per-table layout (order, widths, hidden, sort, filters…) by `path#hdu`,
 *  shared by every TableView so a table keeps its layout whichever pane
 *  shows it. */
const savedStates = new Map<string, TableState>();
/** Columns to start hidden when a table is first laid out (`presetHidden`). */
const pendingHiddenCols = new Map<string, Set<number>>();

/** Columns an export of `path#hdu` should write, in on-screen order: the
 *  visible ones, or (`visibleOnly` false) every column not deleted, hidden
 *  ones included. Null when the table has no layout yet (= all columns). */
export function tableExportColumns(path: string, hdu: number, visibleOnly: boolean): number[] | null {
  const st = savedStates.get(`${path}#${hdu}`);
  if (!st) return null;
  return st.order.filter((c) => !st.deleted.has(c) && !(visibleOnly && st.hidden.has(c)));
}

/** Start a table (not laid out yet) with some columns hidden — e.g. the
 *  empty side of a one-sided crossmatch join. */
export function presetHiddenColumns(path: string, hdu: number, cols: number[]): void {
  pendingHiddenCols.set(`${path}#${hdu}`, new Set(cols));
}

export class TableView {
  private readonly root: HTMLElement;
  private readonly scroll: HTMLElement;
  private readonly inner: HTMLElement;
  private readonly headerRow: HTMLElement;
  private readonly namesRow: HTMLElement;
  private readonly unitsRow: HTMLElement;
  private readonly filterRow: HTMLElement;
  private readonly dropMark: HTMLElement;
  private readonly body: HTMLElement;
  private readonly sizer: HTMLElement;
  private readonly status: HTMLSpanElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly coneChip: HTMLElement;
  private readonly colsMenu: HTMLElement;
  private readonly ctxMenu: HTMLElement;
  private readonly rowDropMark: HTMLElement;

  private path = "";
  private hdu = 0;
  private columns: TableColumn[] = [];
  private st: TableState = emptyState();
  /** Document/window listeners, removed again by `destroy`. */
  private readonly docListeners: [EventTarget, string, EventListener][] = [];
  private nrows = 0;
  private message = "";
  private gutterW = 40; // row-number gutter width, px

  private sel: Sel = { kind: "none" };
  /** Active cell (keyboard cursor + shift-click anchor), view row + slot. */
  private cur: { row: number; slot: number } | null = null;
  private anchorRow = -1; // gutter shift-click anchor
  private anchorCol = -1; // header shift-click anchor (slot)
  private flashPos = -1;
  private flashUntil = 0;

  private chunks = new Map<number, Chunk>();
  /** An edit's view rebuild is in flight (see `rebuildView`). */
  private holdFetch = false;
  private pending = new Set<number>();
  /** An in-place cell editor (double-click / Enter / F2), while open. */
  private editing: { input: HTMLInputElement; row: number; slot: number; col: number; original: string } | null = null;
  /** Bumped whenever the view changes; stale fetches are discarded. */
  private generation = 0;
  private scrollQueued = false;
  private filterTimer: ReturnType<typeof setTimeout> | undefined;
  /** Row-click callback (M5 linking): reports a row's cells + columns. */
  private readonly onRowActivate:
    | ((cells: TableCell[], columns: TableColumn[]) => void)
    | undefined;

  constructor(
    container: HTMLElement,
    onRowActivate?: (cells: TableCell[], columns: TableColumn[]) => void,
  ) {
    this.onRowActivate = onRowActivate;
    this.root = document.createElement("div");
    this.root.className = "table-view";

    const bar = document.createElement("div");
    bar.className = "table-bar";
    const colsBtn = document.createElement("button");
    colsBtn.textContent = "Columns ▾";
    colsBtn.title = "Show or hide columns (drag a header to reorder, drag its right edge to resize)";
    this.colsMenu = document.createElement("div");
    this.colsMenu.className = "table-cols-menu";
    this.colsMenu.style.display = "none";
    colsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleColumnsMenu();
    });
    this.listen(document, "pointerdown", (e) => {
      if (this.colsMenu.style.display !== "none" && !this.colsMenu.contains(e.target as Node) && e.target !== colsBtn) {
        this.colsMenu.style.display = "none";
      }
    });
    this.clearBtn = document.createElement("button");
    this.clearBtn.textContent = "Clear filters";
    this.clearBtn.style.display = "none";
    this.clearBtn.addEventListener("click", () => this.clearFilters());
    this.coneChip = document.createElement("span");
    this.coneChip.className = "table-chip";
    this.coneChip.style.display = "none";
    this.status = document.createElement("span");
    this.status.className = "table-status";
    this.status.title =
      "Click a cell; shift-click or shift-arrows select a block. Click a row number for whole rows (shift extends, ⌘ toggles), " +
      "a column header for whole columns, the name/unit labels for that header row, ⌘A for everything.\n" +
      "⌘C copies (whole rows/columns include column names; ⇧⌘C adds them to a cell block). Esc clears the selection.\n" +
      "Edits (this session only — Export saves them): ⌫ clears cells, ⌘X cuts, ⌘⌫ deletes rows/columns, " +
      "drag selected row numbers to move rows, right-click for more. ⌘Z undoes.";
    const colsWrap = document.createElement("div");
    colsWrap.className = "table-cols-wrap";
    colsWrap.append(colsBtn, this.colsMenu);
    bar.append(colsWrap, this.clearBtn, this.coneChip, this.status);

    this.scroll = document.createElement("div");
    this.scroll.className = "table-scroll";
    this.scroll.tabIndex = 0;
    this.inner = document.createElement("div");
    this.inner.className = "table-inner";
    this.headerRow = document.createElement("div");
    this.headerRow.className = "table-header";
    this.namesRow = document.createElement("div");
    this.namesRow.className = "table-hrow table-names";
    this.unitsRow = document.createElement("div");
    this.unitsRow.className = "table-hrow table-units";
    this.filterRow = document.createElement("div");
    this.filterRow.className = "table-hrow table-filters";
    this.dropMark = document.createElement("div");
    this.dropMark.className = "table-drop-mark";
    this.dropMark.style.display = "none";
    this.headerRow.append(this.namesRow, this.unitsRow, this.filterRow, this.dropMark);
    // No text selection anywhere in the grid (it hid the drag feedback);
    // inputs still take focus and selection normally.
    this.headerRow.addEventListener("mousedown", (e) => {
      if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
    });
    this.sizer = document.createElement("div");
    this.sizer.className = "table-sizer";
    this.body = document.createElement("div");
    this.body.className = "table-body";
    this.rowDropMark = document.createElement("div");
    this.rowDropMark.className = "table-row-drop-mark";
    this.rowDropMark.style.display = "none";
    this.sizer.append(this.body, this.rowDropMark);
    this.inner.append(this.headerRow, this.sizer);
    this.scroll.append(this.inner);
    this.scroll.addEventListener("scroll", () => this.queueRender());
    this.scroll.addEventListener("keydown", (e) => this.onKey(e));
    this.scroll.addEventListener("contextmenu", (e) => e.preventDefault());

    this.ctxMenu = document.createElement("div");
    this.ctxMenu.className = "menu table-ctx-menu";
    this.ctxMenu.style.display = "none";
    document.body.append(this.ctxMenu);
    this.listen(document, "pointerdown", (e) => {
      if (!this.ctxMenu.contains(e.target as Node)) this.hideContextMenu();
    });
    this.scroll.addEventListener("scroll", () => {
      this.hideContextMenu();
      // The editor floats over its cell; scrolling commits it.
      if (this.editing) void this.finishEdit(true, 0, 0);
    });
    this.listen(window, "blur", () => this.hideContextMenu());

    this.root.append(bar, this.scroll);
    container.append(this.root);
  }

  private listen(target: EventTarget, type: string, fn: (e: Event) => void): void {
    target.addEventListener(type, fn);
    this.docListeners.push([target, type, fn]);
  }

  /** Remove this view (its pane closed or now shows something else). The
   *  table's layout stays remembered for the next view of it. */
  destroy(): void {
    this.generation++;
    if (this.editing) this.editing.input.remove();
    this.editing = null;
    clearTimeout(this.filterTimer);
    for (const [t, type, fn] of this.docListeners) t.removeEventListener(type, fn);
    this.docListeners.length = 0;
    this.ctxMenu.remove();
    this.root.remove();
  }

  /** Undo the last edit (Edit ▸ Undo, when the grid itself isn't focused). */
  undoEdit(): void {
    void this.undo();
  }

  /** Give the grid keyboard focus (so arrows/⌘C act on it). */
  focus(): void {
    this.scroll.focus({ preventScroll: true });
  }

  /** Esc for the table (wired app-wide, so it works with focus on a toolbar
   *  button too): close a menu, else clear the selection, else return to the
   *  sort in effect before a coordinate filter. True if it did something. */
  escape(): boolean {
    if (this.ctxMenu.style.display !== "none") {
      this.hideContextMenu();
      return true;
    }
    if (this.sel.kind !== "none") {
      this.clearSelection();
      return true;
    }
    return this.restoreSortBeforeCone();
  }

  /** Columns an export should write, in on-screen order: the visible ones,
   *  or (`visibleOnly` false) every column not deleted, hidden ones
   *  included. Null when this table has no layout yet (= all columns). */
  exportColumns(path: string, hdu: number, visibleOnly: boolean): number[] | null {
    return tableExportColumns(path, hdu, visibleOnly);
  }

  /** Repaint the visible window — call after the pane becomes visible, since
   *  virtualization needs a real clientHeight to know what to render. */
  refresh(): void {
    if (this.columns.length > 0) this.render();
  }

  /** Start a table (not loaded yet) with some columns hidden — e.g. the
   *  empty side of a one-sided crossmatch join. */
  presetHidden(path: string, hdu: number, cols: number[]): void {
    presetHiddenColumns(path, hdu, cols);
  }

  /** Visible column indices in display order. */
  visibleColumns(): number[] {
    return this.st.order.filter((c) => !this.st.hidden.has(c) && !this.st.deleted.has(c));
  }

  /** The table currently shown (`path`, `hdu`), or null before any load. */
  shown(): { path: string; hdu: number } | null {
    return this.columns.length > 0 ? { path: this.path, hdu: this.hdu } : null;
  }

  /** Apply (or remove, with null) a sky-region filter. A new region orders
   *  rows nearest first; the previous column sort is kept for "previous
   *  sort" / Esc / removing the filter. */
  async setCone(cone: ConeFilter | null): Promise<number> {
    if (cone) {
      if (!this.st.cone) this.st.sortBeforeCone = this.st.sort;
      this.st.sort = null;
      this.st.cone = cone;
    } else if (this.st.cone) {
      this.st.cone = null;
      if (this.st.sort === null) this.st.sort = this.st.sortBeforeCone;
      this.st.sortBeforeCone = null;
    }
    this.buildHeader();
    await this.rebuildView();
    return this.nrows;
  }

  /** Scroll to and select a native table row (image→row reverse link,
   *  coordinate search). Keeps the current sort/filter when the row is in
   *  the view; otherwise clears them so it can show. `flash` pulses the row
   *  so a repeated search still gives feedback. */
  async revealRow(nativeRow: number, flash = false): Promise<void> {
    if (nativeRow < 0 || this.columns.length === 0) return;
    let pos = await tableViewPos(this.path, this.hdu, nativeRow);
    if (pos === null) {
      this.st.sort = null;
      this.st.filters.clear();
      this.st.cone = null;
      this.st.sortBeforeCone = null;
      this.buildHeader();
      await this.rebuildView();
      if (nativeRow >= this.nrows) return;
      pos = nativeRow;
    }
    this.sel = { kind: "rows", ranges: [[pos, pos]] };
    this.anchorRow = pos;
    this.cur = { row: pos, slot: this.cur?.slot ?? 0 };
    if (flash) {
      this.flashPos = pos;
      this.flashUntil = performance.now() + FLASH_MS;
      setTimeout(() => this.render(), FLASH_MS + 20);
    }
    // Center the row in the viewport where possible.
    const target = pos * ROW_H - this.scroll.clientHeight / 2 + ROW_H / 2;
    this.scroll.scrollTop = Math.max(0, target);
    this.afterSelect();
  }

  /** Remove the row selection/highlight. */
  clearHighlight(): void {
    if (this.sel.kind === "none") return;
    this.clearSelection();
  }

  /** Load a table HDU (columns + first window), restoring its saved layout. */
  async load(path: string, hdu: number): Promise<void> {
    this.path = path;
    this.hdu = hdu;
    this.hideContextMenu();
    this.columns = await tableColumns(path, hdu);
    const key = `${path}#${hdu}`;
    let st = savedStates.get(key);
    if (!st || st.widths.length !== this.columns.length) {
      st = emptyState();
      st.order = this.columns.map((c) => c.index);
      st.widths = this.columns.map((c) => columnWidth(c));
      st.hidden = new Set([...(pendingHiddenCols.get(key) ?? [])].filter((c) => c < this.columns.length));
      if (st.hidden.size >= this.columns.length) st.hidden.clear();
      pendingHiddenCols.delete(key);
      savedStates.set(key, st);
    }
    this.st = st;
    this.colsMenu.style.display = "none";
    this.buildHeader();
    await this.rebuildView();
  }

  // ---- view (sort + filters) ------------------------------------------------

  private activeFilters(): TableFilter[] {
    const out: TableFilter[] = [];
    for (const [col, query] of this.st.filters) {
      if (query.trim()) out.push({ col, query: query.trim() });
    }
    return out;
  }

  /** (Re)build the backend view for the current sort/filters, then repaint.
   *  `keepPlace` (after an edit) keeps the scroll position and status
   *  message; otherwise the view starts at the top. */
  private async rebuildView(keepPlace = false): Promise<void> {
    this.generation++;
    const gen = this.generation;
    // After an edit the old rows stay on screen until the new ones are in
    // (no blank-row flash); otherwise start clean.
    if (!keepPlace) this.chunks.clear();
    this.holdFetch = keepPlace;
    this.pending.clear();
    // View order changed → old positions are meaningless.
    this.sel = { kind: "none" };
    this.cur = null;
    if (!keepPlace) this.message = "";
    const filters = this.activeFilters();
    this.clearBtn.style.display = filters.length > 0 ? "" : "none";
    this.updateConeChip();
    let nrows: number;
    try {
      const cone = this.st.cone;
      nrows = await tableView(
        this.path,
        this.hdu,
        this.st.sort,
        filters,
        cone
          ? {
              raCol: cone.raCol,
              decCol: cone.decCol,
              ra: cone.ra,
              dec: cone.dec,
              radiusArcsec: cone.radiusArcsec,
              shape: cone.shape,
            }
          : null,
      );
    } catch (err) {
      this.holdFetch = false;
      this.status.textContent = `table error: ${String(err)}`;
      return;
    }
    if (gen !== this.generation) return;
    if (keepPlace) {
      const fresh = await this.prefetchVisible(nrows);
      if (gen !== this.generation) return;
      this.chunks.clear();
      for (const [ci, chunk] of fresh) this.chunks.set(ci, chunk);
      this.holdFetch = false;
    }
    this.nrows = nrows;
    this.sizeGutter();
    this.sizer.style.height = `${nrows * ROW_H}px`;
    this.updateStatus();
    if (!keepPlace) this.scroll.scrollTop = 0;
    this.render();
  }

  /** The chunks covering the viewport for a view of `nrows` rows, fetched
   *  together (an edit's rebuild swaps them in all at once). */
  private async prefetchVisible(nrows: number): Promise<Map<number, Chunk>> {
    const out = new Map<number, Chunk>();
    if (nrows === 0) return out;
    const [first, last] = this.windowRows(nrows);
    const ids: number[] = [];
    for (let ci = Math.floor(first / CHUNK); ci <= Math.floor(last / CHUNK); ci++) ids.push(ci);
    await Promise.all(
      ids.map(async (ci) => {
        try {
          const page = await tableRows(this.path, this.hdu, ci * CHUNK, CHUNK);
          out.set(ci, { rows: page.rows, index: page.index });
        } catch {
          // Left to the normal on-demand fetch.
        }
      }),
    );
    return out;
  }

  /** First/last view rows to render (viewport plus overscan). */
  private windowRows(nrows: number): [number, number] {
    const top = this.scroll.scrollTop;
    const viewH = this.scroll.clientHeight;
    const first = Math.min(Math.max(0, Math.floor(top / ROW_H) - OVERSCAN), Math.max(0, nrows - 1));
    const last = Math.min(nrows - 1, Math.ceil((top + viewH) / ROW_H) + OVERSCAN);
    return [first, last];
  }

  private updateConeChip(): void {
    const cone = this.st.cone;
    this.coneChip.replaceChildren();
    if (!cone) {
      this.coneChip.style.display = "none";
      return;
    }
    this.coneChip.style.display = "";
    const text = document.createElement("span");
    text.textContent = cone.label + (this.st.sort === null ? " · nearest first" : "");
    this.coneChip.append(text);
    if (this.st.sort === null && this.st.sortBeforeCone) {
      const back = document.createElement("button");
      back.className = "chip-btn";
      back.textContent = "↺ previous sort";
      back.title = "Return to the sort you had before this search (also Esc in the table)";
      back.addEventListener("click", () => this.restoreSortBeforeCone());
      this.coneChip.append(back);
    }
    const x = document.createElement("button");
    x.className = "chip-btn";
    x.textContent = "×";
    x.title = "Remove the coordinate filter";
    x.addEventListener("click", () => void this.setCone(null));
    this.coneChip.append(x);
  }

  private restoreSortBeforeCone(): boolean {
    if (!this.st.cone || this.st.sort !== null || !this.st.sortBeforeCone) return false;
    this.st.sort = this.st.sortBeforeCone;
    this.buildHeader();
    void this.rebuildView();
    return true;
  }

  private updateStatus(): void {
    const parts = [`${this.nrows.toLocaleString()} rows`];
    const nf = this.activeFilters().length + (this.st.cone ? 1 : 0);
    if (nf > 0) parts[0] += ` (${nf} filter${nf === 1 ? "" : "s"})`;
    const nh = this.st.hidden.size;
    if (nh > 0) parts.push(`${nh} column${nh === 1 ? "" : "s"} hidden`);
    const desc = this.selectionSummary();
    if (desc) parts.push(desc);
    if (this.message) parts.push(this.message);
    this.status.textContent = parts.join(" · ");
  }

  private selectionSummary(): string {
    const s = this.sel;
    switch (s.kind) {
      case "cells": {
        const n = (s.r1 - s.r0 + 1) * (s.c1 - s.c0 + 1);
        return n > 1 ? `${(s.r1 - s.r0 + 1).toLocaleString()}×${s.c1 - s.c0 + 1} cells` : "";
      }
      case "rows": {
        const n = countRanges(s.ranges);
        return n > 1 ? `${n.toLocaleString()} rows selected` : "";
      }
      case "cols":
        return `${s.c1 - s.c0 + 1} column${s.c1 > s.c0 ? "s" : ""} selected`;
      case "all":
        return "all selected";
      case "hdr":
        return s.which === "name" ? "column names selected" : "units selected";
      default:
        return "";
    }
  }

  private flash(msg: string): void {
    this.message = msg;
    this.updateStatus();
  }

  private onFilterInput(col: number, value: string): void {
    if (value.trim()) this.st.filters.set(col, value);
    else this.st.filters.delete(col);
    clearTimeout(this.filterTimer);
    this.filterTimer = setTimeout(() => void this.rebuildView(), 250);
  }

  private clearFilters(): void {
    this.st.filters.clear();
    for (const inp of this.filterRow.querySelectorAll("input")) inp.value = "";
    void this.rebuildView();
  }

  // ---- header ---------------------------------------------------------------

  private gutterTotal(): number {
    return this.gutterW;
  }

  /** Fit the gutter to the widest row number and its header labels. */
  private sizeGutter(): void {
    const digits = String(Math.max(0, this.nrows - 1)).length;
    const w = Math.max(this.gutterLabelWidth(), digits * 7.5 + 14);
    if (w !== this.gutterW) {
      this.gutterW = w;
      this.buildHeader();
    }
  }

  private totalWidth(): number {
    return this.gutterTotal() + this.visibleColumns().reduce((a, c) => a + this.st.widths[c], 0);
  }

  private applyWidths(): void {
    const totalW = this.totalWidth();
    // Give the scroll container's direct child a definite width so it reports
    // horizontal overflow (scrollWidth === totalW). Relying on the header/sizer
    // widths + `min-width: max-content` alone left scrollWidth ≈ clientWidth in
    // WKWebView, so the horizontal scrollbar thumb spanned the whole track and
    // the rightmost columns were unreachable.
    this.inner.style.width = `${totalW}px`;
    this.headerRow.style.width = `${totalW}px`;
    this.sizer.style.width = `${totalW}px`;
  }

  /** The two gutter cells for a header row: a label spanning both. */
  private labelW = 0;

  /** Width the header gutter labels ("unit", "filter") need: measured in
   *  the .tg-head font (10px caps, 0.06em tracking) plus its padding. */
  private gutterLabelWidth(): number {
    if (this.labelW > 0) return this.labelW;
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return 52;
    ctx.font = `10px ${getComputedStyle(document.body).fontFamily}`;
    const text = Math.max(...["UNIT", "FILTER"].map((t) => ctx.measureText(t).width + t.length * 0.6));
    this.labelW = Math.ceil(text) + 6 + 8 + 2; // padding-left/right + slack
    return this.labelW;
  }

  private headerGutter(label: string, title: string, onClick: (() => void) | null): HTMLElement {
    const g = document.createElement("div");
    g.className = "tg tg-head";
    g.style.width = `${this.gutterTotal()}px`;
    g.textContent = label;
    g.title = title;
    if (onClick) {
      g.classList.add("clickable");
      g.addEventListener("click", onClick);
    }
    return g;
  }

  private buildHeader(): void {
    this.namesRow.replaceChildren();
    this.unitsRow.replaceChildren();
    this.filterRow.replaceChildren();
    this.applyWidths();
    const vis = this.visibleColumns();
    const hasUnits = vis.some((c) => this.columns[c].unit);
    this.unitsRow.style.display = hasUnits ? "" : "none";

    this.namesRow.append(
      this.headerGutter(
        "#",
        "Row numbers: position in the current view (0-based). For a per-row ID that follows sorting, " +
          "right-click a column header → Insert index column.\nClick to select the column names (⌘C copies them).",
        () => this.selectHeaderRow("name"),
      ),
    );
    this.unitsRow.append(this.headerGutter("unit", "Click to select the units row (⌘C copies it)", () => this.selectHeaderRow("unit")));
    this.filterRow.append(this.headerGutter("filter", "Per-column filters, all applied together", null));

    vis.forEach((ci, slot) => {
      const c = this.columns[ci];
      const w = `${this.st.widths[ci]}px`;
      const numeric = c.kind === "int" || c.kind === "float";

      const cell = document.createElement("div");
      cell.className = "th";
      cell.dataset.slot = String(slot);
      cell.style.width = w;
      if (numeric) cell.classList.add("num");
      const label = document.createElement("span");
      label.className = "th-name";
      label.textContent = c.name;
      cell.append(label);
      if (c.sortable) {
        const sortBtn = document.createElement("span");
        sortBtn.className = "th-sort";
        const s = this.st.sort;
        if (s?.col === ci) {
          sortBtn.classList.add("on");
          sortBtn.textContent = s.desc ? "▼" : "▲";
        } else {
          sortBtn.textContent = "⇅";
        }
        sortBtn.title = "Sort: ascending → descending → off";
        sortBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
        sortBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.cycleSort(ci);
        });
        cell.append(sortBtn);
      }
      cell.title = [c.name, c.unit ? `[${c.unit}]` : "", c.tform].filter(Boolean).join(" ") +
        "\nClick to select the column (shift-click extends); drag to reorder.";
      const grip = document.createElement("div");
      grip.className = "th-resize";
      grip.title = "Drag to resize, double-click to reset";
      cell.append(grip);
      cell.addEventListener("pointerdown", (e) => this.onHeaderPointerDown(e, ci, slot, cell));
      cell.addEventListener("contextmenu", (e) => this.onHeaderContext(e, slot));
      grip.addEventListener("pointerdown", (e) => this.onResizePointerDown(e, ci, cell));
      grip.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        this.setWidth(ci, columnWidth(c));
      });
      this.namesRow.append(cell);

      const ucell = document.createElement("div");
      ucell.className = "tu";
      if (numeric) ucell.classList.add("num");
      ucell.style.width = w;
      ucell.textContent = c.unit ?? "";
      this.unitsRow.append(ucell);

      const fcell = document.createElement("div");
      fcell.className = "tf";
      fcell.style.width = w;
      const inp = document.createElement("input");
      inp.className = "tf-input";
      inp.spellcheck = false;
      inp.value = this.st.filters.get(ci) ?? "";
      inp.placeholder = numeric || c.kind === "logical" ? ">5, 1..10" : "contains";
      inp.title = numeric
        ? `Filter ${c.name}: >x, >=x, <x, <=x, =x, or lo..hi (anything else matches as text)`
        : `Filter ${c.name}: case-insensitive substring`;
      inp.addEventListener("input", () => this.onFilterInput(ci, inp.value));
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && inp.value) {
          e.stopPropagation();
          inp.value = "";
          this.onFilterInput(ci, "");
        }
      });
      fcell.append(inp);
      this.filterRow.append(fcell);
    });
    this.paintHeaderSelection();
    this.updateStatus();
  }

  /** Mark selected columns / header rows in the header. */
  private paintHeaderSelection(): void {
    const s = this.sel;
    const colOn = (slot: number): boolean =>
      s.kind === "all" ||
      ((s.kind === "cols" || s.kind === "cells") && slot >= s.c0 && slot <= s.c1);
    for (const th of this.namesRow.querySelectorAll<HTMLElement>(".th")) {
      const slot = Number(th.dataset.slot);
      th.classList.toggle("colsel", colOn(slot));
      th.classList.toggle("insel", s.kind === "hdr" && s.which === "name");
    }
    for (const tu of this.unitsRow.querySelectorAll<HTMLElement>(".tu")) {
      tu.classList.toggle("insel", s.kind === "hdr" && s.which === "unit");
    }
  }

  /** Press on a header: a click selects the column, a drag reorders. */
  private onHeaderPointerDown(e: PointerEvent, col: number, slot: number, cell: HTMLElement): void {
    if (e.button !== 0) return;
    e.preventDefault();
    this.scroll.focus({ preventScroll: true });
    const startX = e.clientX;
    const shift = e.shiftKey;
    let dragging = false;
    let dropBefore: number | null = null; // display slot to insert before
    cell.setPointerCapture(e.pointerId);
    const vis = this.visibleColumns();

    const move = (ev: PointerEvent): void => {
      if (!dragging && Math.abs(ev.clientX - startX) < DRAG_THRESHOLD) return;
      if (!dragging) {
        dragging = true;
        cell.classList.add("dragging");
        this.root.classList.add("col-dragging");
      }
      // Header-local x of the pointer → nearest column boundary.
      const x = ev.clientX - this.namesRow.getBoundingClientRect().left - this.gutterTotal();
      let acc = 0;
      let s = vis.length;
      for (let i = 0; i < vis.length; i++) {
        const w = this.st.widths[vis[i]];
        if (x < acc + w / 2) {
          s = i;
          break;
        }
        acc += w;
      }
      dropBefore = s;
      const markX = this.gutterTotal() + vis.slice(0, s).reduce((a, c) => a + this.st.widths[c], 0);
      this.dropMark.style.left = `${markX - 1}px`;
      this.dropMark.style.display = "";
    };
    const up = (): void => {
      cell.removeEventListener("pointermove", move);
      cell.removeEventListener("pointerup", up);
      cell.removeEventListener("pointercancel", up);
      cell.classList.remove("dragging");
      this.root.classList.remove("col-dragging");
      this.dropMark.style.display = "none";
      if (!dragging) {
        this.selectColumn(slot, shift);
        return;
      }
      if (dropBefore === null) return;
      // Reorder among visible columns, then map back into the full order
      // (hidden columns keep their relative slots).
      const from = vis.indexOf(col);
      const target = dropBefore > from ? dropBefore - 1 : dropBefore;
      if (target === from) return;
      const newVis = vis.filter((c) => c !== col);
      newVis.splice(target, 0, col);
      let k = 0;
      this.st.order = this.st.order.map((c) => (this.st.hidden.has(c) ? c : newVis[k++]));
      this.sel = { kind: "none" };
      this.cur = null;
      this.buildHeader();
      this.render();
    };
    cell.addEventListener("pointermove", move);
    cell.addEventListener("pointerup", up);
    cell.addEventListener("pointercancel", up);
  }

  private onResizePointerDown(e: PointerEvent, col: number, cell: HTMLElement): void {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const grip = e.currentTarget as HTMLElement;
    grip.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = this.st.widths[col];
    cell.classList.add("resizing");
    this.root.classList.add("col-dragging");
    const move = (ev: PointerEvent): void => {
      this.setWidth(col, Math.max(MIN_COL_W, Math.round(startW + ev.clientX - startX)));
    };
    const up = (): void => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      cell.classList.remove("resizing");
      this.root.classList.remove("col-dragging");
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  }

  private setWidth(col: number, w: number): void {
    this.st.widths[col] = w;
    const slot = this.visibleColumns().indexOf(col);
    // +1: each header row starts with its gutter cell.
    for (const row of [this.namesRow, this.unitsRow, this.filterRow]) {
      const el = row.children[slot + 1] as HTMLElement | undefined;
      if (el) el.style.width = `${w}px`;
    }
    this.applyWidths();
    this.render();
  }

  /** Cycle a column's sort: none → asc → desc → none. */
  private cycleSort(col: number): void {
    const s = this.st.sort;
    if (!s || s.col !== col) this.st.sort = { col, desc: false };
    else if (!s.desc) this.st.sort = { col, desc: true };
    else this.st.sort = null;
    this.buildHeader();
    void this.rebuildView();
  }

  // ---- column show/hide menu ------------------------------------------------

  private toggleColumnsMenu(): void {
    if (this.colsMenu.style.display !== "none") {
      this.colsMenu.style.display = "none";
      return;
    }
    this.colsMenu.replaceChildren();
    const top = document.createElement("div");
    top.className = "tcm-top";
    const search = document.createElement("input");
    search.placeholder = "Find column…";
    search.spellcheck = false;
    const all = document.createElement("button");
    all.textContent = "All";
    all.title = "Show all (matching) columns";
    const none = document.createElement("button");
    none.textContent = "None";
    none.title = "Hide all (matching) columns";
    const reset = document.createElement("button");
    reset.textContent = "Reset";
    reset.title = "Original column order and widths, all shown";
    top.append(search, all, none, reset);
    const list = document.createElement("div");
    list.className = "tcm-list";
    this.colsMenu.append(top, list);

    const matching = (): number[] => {
      const q = search.value.trim().toLowerCase();
      return this.st.order.filter(
        (c) => !this.st.deleted.has(c) && (!q || this.columns[c].name.toLowerCase().includes(q)),
      );
    };
    const fill = (): void => {
      list.replaceChildren();
      for (const ci of matching()) {
        const row = document.createElement("label");
        row.className = "tcm-row";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = !this.st.hidden.has(ci);
        cb.addEventListener("change", () => this.setHidden([ci], !cb.checked));
        const name = document.createElement("span");
        name.textContent = this.columns[ci].name;
        row.append(cb, name);
        list.append(row);
      }
    };
    search.addEventListener("input", fill);
    all.addEventListener("click", () => {
      this.setHidden(matching(), false);
      fill();
    });
    none.addEventListener("click", () => {
      this.setHidden(matching(), true);
      fill();
    });
    reset.addEventListener("click", () => {
      this.st.order = this.columns.map((c) => c.index);
      this.st.widths = this.columns.map((c) => columnWidth(c));
      this.setHidden(this.st.order, false);
      fill();
    });
    fill();
    this.colsMenu.style.display = "";
    search.focus();
  }

  private setHidden(cols: number[], hide: boolean): void {
    let dropped = false;
    for (const c of cols) {
      if (hide) {
        this.st.hidden.add(c);
        // A filter on an invisible column would silently shape the view.
        if (this.st.filters.delete(c)) dropped = true;
      } else {
        this.st.hidden.delete(c);
      }
    }
    // Keep at least one column visible.
    if (this.visibleColumns().length === 0 && cols.length > 0) this.st.hidden.delete(cols[0]);
    this.sel = { kind: "none" }; // slots moved
    this.cur = null;
    this.buildHeader();
    if (dropped) void this.rebuildView();
    else this.render();
  }

  // ---- rows -----------------------------------------------------------------

  private queueRender(): void {
    if (this.scrollQueued) return;
    this.scrollQueued = true;
    requestAnimationFrame(() => {
      this.scrollQueued = false;
      this.render();
    });
  }

  /** Render the visible window from cached chunks, fetching any missing. */
  private render(): void {
    if (this.nrows === 0) {
      this.body.replaceChildren();
      return;
    }
    const [first, last] = this.windowRows(this.nrows);

    // While an edit's rebuild is in flight the cached rows are the old
    // view's: show them, but don't fetch against the half-built view.
    if (!this.holdFetch) {
      for (let ci = Math.floor(first / CHUNK); ci <= Math.floor(last / CHUNK); ci++) {
        if (!this.chunks.has(ci) && !this.pending.has(ci)) void this.fetchChunk(ci);
      }
    }

    const vis = this.visibleColumns();
    const flashing = performance.now() < this.flashUntil;
    const frag = document.createDocumentFragment();
    for (let r = first; r <= last; r++) frag.append(this.rowEl(r, vis, flashing && r === this.flashPos));
    this.body.replaceChildren(frag);
  }

  private async fetchChunk(ci: number): Promise<Chunk | null> {
    this.pending.add(ci);
    const gen = this.generation;
    try {
      const page = await tableRows(this.path, this.hdu, ci * CHUNK, CHUNK);
      if (gen !== this.generation) return null;
      const chunk = { rows: page.rows, index: page.index };
      this.chunks.set(ci, chunk);
      this.queueRender();
      return chunk;
    } catch {
      return null;
    } finally {
      this.pending.delete(ci);
    }
  }

  private rowCells(r: number): TableCell[] | undefined {
    return this.chunks.get(Math.floor(r / CHUNK))?.rows[r % CHUNK];
  }

  /** Is (view row, slot) inside the selection? */
  private cellSelected(r: number, slot: number): boolean {
    const s = this.sel;
    switch (s.kind) {
      case "cells":
        return r >= s.r0 && r <= s.r1 && slot >= s.c0 && slot <= s.c1;
      case "rows":
        return inRanges(s.ranges, r);
      case "cols":
        return slot >= s.c0 && slot <= s.c1;
      case "all":
        return true;
      default:
        return false;
    }
  }

  private rowTouched(r: number): boolean {
    const s = this.sel;
    if (s.kind === "cells") return r >= s.r0 && r <= s.r1;
    if (s.kind === "rows") return inRanges(s.ranges, r);
    return s.kind === "all" || s.kind === "cols";
  }

  private rowEl(r: number, vis: number[], flash: boolean): HTMLElement {
    const row = document.createElement("div");
    row.className = "table-row";
    row.dataset.r = String(r);
    row.style.transform = `translateY(${r * ROW_H}px)`;
    if (r % 2 === 1) row.classList.add("odd");
    if (flash) row.classList.add("flash");
    const wholeRow = (this.sel.kind === "rows" && inRanges(this.sel.ranges, r)) || this.sel.kind === "all";
    if (wholeRow) row.classList.add("selected");
    const cells = this.rowCells(r);

    const g = document.createElement("div");
    g.className = "tg";
    if (this.rowTouched(r)) g.classList.add("gsel");
    if (this.sel.kind === "rows" && inRanges(this.sel.ranges, r)) {
      g.classList.add("gdrag");
      g.title = "Drag to move the selected rows";
    }
    g.style.width = `${this.gutterTotal()}px`;
    g.textContent = String(r);
    g.addEventListener("mousedown", (e) => this.onGutterDown(e, r));
    g.addEventListener("contextmenu", (e) => this.onBodyContext(e, r, null));
    row.append(g);

    vis.forEach((ci, slot) => {
      const c = this.columns[ci];
      const cell = document.createElement("div");
      cell.className = "td";
      cell.style.width = `${this.st.widths[ci]}px`;
      if (c.kind === "int" || c.kind === "float") cell.classList.add("num");
      if (!wholeRow && this.cellSelected(r, slot)) cell.classList.add("insel");
      if (this.cur && this.cur.row === r && this.cur.slot === slot) cell.classList.add("cur");
      if (cells) {
        const v = cells[ci];
        if (v === null) cell.classList.add("null");
        else cell.textContent = formatCell(v);
      } else {
        cell.classList.add("loading");
      }
      cell.addEventListener("mousedown", (e) => this.onCellDown(e, r, slot));
      cell.addEventListener("contextmenu", (e) => this.onBodyContext(e, r, slot));
      row.append(cell);
    });
    return row;
  }

  // ---- selection ------------------------------------------------------------

  /** Repaint after a selection change. Clears the status message unless
   *  `keepMessage` (a selection set right after an edit keeps its report). */
  private afterSelect(keepMessage = false): void {
    if (!keepMessage) this.message = "";
    this.paintHeaderSelection();
    this.updateStatus();
    this.render();
  }

  private clearSelection(): void {
    this.sel = { kind: "none" };
    this.afterSelect();
  }

  private activate(r: number): void {
    const cells = this.rowCells(r);
    if (cells) this.onRowActivate?.(cells, this.columns);
  }

  private onCellDown(e: MouseEvent, r: number, slot: number): void {
    if (e.button !== 0) return;
    e.preventDefault(); // no text selection; keep focus for ⌘C
    // Double-click edits. (Detected from the press's click count: the first
    // press re-renders the rows, so a native dblclick may never fire.)
    if (e.detail === 2 && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      this.startEdit(r, slot);
      return;
    }
    this.scroll.focus({ preventScroll: true });
    if (e.shiftKey && this.cur) {
      this.sel = {
        kind: "cells",
        r0: Math.min(this.cur.row, r),
        r1: Math.max(this.cur.row, r),
        c0: Math.min(this.cur.slot, slot),
        c1: Math.max(this.cur.slot, slot),
      };
      this.afterSelect();
      return;
    }
    this.cur = { row: r, slot };
    this.sel = { kind: "cells", r0: r, r1: r, c0: slot, c1: slot };
    this.afterSelect();
    this.activate(r);
  }

  private onGutterDown(e: MouseEvent, r: number): void {
    if (e.button !== 0) return;
    e.preventDefault();
    this.scroll.focus({ preventScroll: true });
    const ranges = this.sel.kind === "rows" ? this.sel.ranges : [];
    // Press on an already-selected row number: drag the selection to move it.
    if (!e.shiftKey && !e.metaKey && !e.ctrlKey && inRanges(ranges, r)) {
      this.startRowDrag(e, r, ranges);
      return;
    }
    if (e.shiftKey && this.anchorRow >= 0) {
      this.sel = { kind: "rows", ranges: [[Math.min(this.anchorRow, r), Math.max(this.anchorRow, r)]] };
    } else if (e.metaKey || e.ctrlKey) {
      this.sel = { kind: "rows", ranges: toggleRow(ranges, r) };
      this.anchorRow = r;
    } else {
      this.sel = { kind: "rows", ranges: [[r, r]] };
      this.anchorRow = r;
      this.cur = { row: r, slot: this.cur?.slot ?? 0 };
      this.afterSelect();
      this.activate(r);
      return;
    }
    this.afterSelect();
  }

  private selectColumn(slot: number, extend: boolean): void {
    if (extend && this.anchorCol >= 0) {
      this.sel = { kind: "cols", c0: Math.min(this.anchorCol, slot), c1: Math.max(this.anchorCol, slot) };
    } else {
      this.sel = { kind: "cols", c0: slot, c1: slot };
      this.anchorCol = slot;
    }
    this.afterSelect();
  }

  private selectHeaderRow(which: "name" | "unit"): void {
    this.scroll.focus({ preventScroll: true });
    this.sel = { kind: "hdr", which };
    this.afterSelect();
  }

  private scrollRowIntoView(r: number): void {
    const y = r * ROW_H;
    const headerH = this.headerRow.offsetHeight;
    if (y < this.scroll.scrollTop) this.scroll.scrollTop = y;
    else if (y + ROW_H > this.scroll.scrollTop + this.scroll.clientHeight - headerH) {
      this.scroll.scrollTop = y + ROW_H - this.scroll.clientHeight + headerH;
    }
  }

  private onKey(e: KeyboardEvent): void {
    // Typing in a filter box: its keys (⌫, ⌘A, ⌘C…) are the input's own.
    if (e.target instanceof HTMLInputElement) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key;
    // Keys handled here don't also reach the app-wide shortcuts (region
    // delete/undo on the image, Esc there).
    const handled = (): void => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (mod && key.toLowerCase() === "c") {
      handled();
      void this.copySelection(e.shiftKey);
    } else if (mod && key.toLowerCase() === "x") {
      handled();
      void this.cutCells();
    } else if (mod && key.toLowerCase() === "v") {
      handled();
      void this.paste();
    } else if ((key === "Enter" || key === "F2") && !mod && !e.shiftKey && this.cur) {
      handled();
      this.startEdit(this.cur.row, this.cur.slot);
    } else if (mod && key.toLowerCase() === "z") {
      handled();
      if (!e.shiftKey) void this.undo();
    } else if (key === "Delete" || key === "Backspace") {
      handled();
      // ⌘⌫ removes whole rows/columns only when whole rows/columns are
      // selected; on a cell selection it clears, like ⌫.
      const s = this.sel.kind;
      if (mod && s === "cols") this.deleteColumns(this.selColumns());
      else if (mod && (s === "rows" || s === "all")) void this.deleteRows();
      else void this.clearCells();
    } else if (mod && key.toLowerCase() === "a") {
      e.preventDefault();
      if (this.nrows > 0) {
        this.sel = { kind: "all" };
        this.afterSelect();
      }
    } else if (key === "Escape") {
      handled();
      this.escape();
    } else if (key.startsWith("Arrow") && !mod && this.nrows > 0) {
      e.preventDefault();
      const nvis = this.visibleColumns().length;
      const base = this.cur ?? { row: 0, slot: 0 };
      // Shift extends from the active cell to a moving far corner.
      const far =
        e.shiftKey && this.sel.kind === "cells"
          ? {
              row: this.sel.r0 === base.row ? this.sel.r1 : this.sel.r0,
              slot: this.sel.c0 === base.slot ? this.sel.c1 : this.sel.c0,
            }
          : base;
      const dr = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0;
      const dc = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
      const next = {
        row: Math.max(0, Math.min(this.nrows - 1, far.row + dr)),
        slot: Math.max(0, Math.min(nvis - 1, far.slot + dc)),
      };
      if (e.shiftKey) {
        this.cur = base;
        this.sel = {
          kind: "cells",
          r0: Math.min(base.row, next.row),
          r1: Math.max(base.row, next.row),
          c0: Math.min(base.slot, next.slot),
          c1: Math.max(base.slot, next.slot),
        };
      } else {
        this.cur = next;
        this.sel = { kind: "cells", r0: next.row, r1: next.row, c0: next.slot, c1: next.slot };
      }
      this.scrollRowIntoView(next.row);
      this.afterSelect();
      if (!e.shiftKey && dr !== 0) this.activate(next.row);
    }
  }

  // ---- edits (session-only; Export writes them) ----------------------------

  /** The selection as view-row ranges (null when no rows are involved). */
  private selRowRanges(): Ranges | null {
    const s = this.sel;
    switch (s.kind) {
      case "cells":
        return [[s.r0, s.r1]];
      case "rows":
        return s.ranges;
      case "cols":
      case "all":
        return this.nrows > 0 ? [[0, this.nrows - 1]] : null;
      default:
        return null;
    }
  }

  /** The selection's columns (indices, display order). */
  private selColumns(): number[] {
    const s = this.sel;
    const vis = this.visibleColumns();
    if (s.kind === "cells" || s.kind === "cols") return vis.slice(s.c0, s.c1 + 1);
    if (s.kind === "rows" || s.kind === "all") return vis;
    return [];
  }

  /** Send one row/cell edit to the backend, rebuild the view in place, and
   *  record it for ⌘Z. False on failure (reported in the status bar). */
  private async applyEdit(op: TableEditOp, done: (n: number, res: TableEditResult) => string): Promise<boolean> {
    try {
      const res = await tableEdit(this.path, this.hdu, op);
      this.pushUndo({ kind: "backend" });
      if (res.columnsChanged) await this.reloadColumns(null);
      await this.rebuildView(true);
      this.flash(`${done(res.count, res)} · ⌘Z undoes`);
      return true;
    } catch (err) {
      this.flash(`edit failed: ${String(err)}`);
      return false;
    }
  }

  private pushUndo(e: UndoEntry): void {
    this.st.undo.push(e);
    if (this.st.undo.length > MAX_UNDO) this.st.undo.shift();
  }

  /** ⌫ / Clear contents: the selected cells become blank (undefined). */
  private async clearCells(): Promise<void> {
    const ranges = this.selRowRanges();
    const cols = this.selColumns();
    if (!ranges || cols.length === 0) return this.flash("select cells to clear");
    const keep = this.saveSelection();
    if (await this.applyEdit({ kind: "clearCells", ranges, cols }, (n) => `cleared ${n.toLocaleString()} cell${n === 1 ? "" : "s"}`)) {
      this.restoreSelection(keep);
    }
  }

  /** ⌘X: copy, then clear. */
  private async cutCells(): Promise<void> {
    if (await this.copySelection(false)) await this.clearCells();
  }

  /** ⌘V: paste clipboard text (tab-separated rows, e.g. copied here or
   *  from a spreadsheet) with its top-left at the selection. One value
   *  pasted over a block fills it. A leading line of column names (as ⌘C
   *  on rows/columns copies) is skipped. */
  private async paste(): Promise<void> {
    const vis = this.visibleColumns();
    const s = this.sel;
    let r0: number;
    let s0: number;
    let block: { rows: number; slots: number } | null = null;
    switch (s.kind) {
      case "cells":
        [r0, s0] = [s.r0, s.c0];
        block = { rows: s.r1 - s.r0 + 1, slots: s.c1 - s.c0 + 1 };
        break;
      case "rows":
        [r0, s0] = [s.ranges[0][0], 0];
        break;
      case "cols":
        [r0, s0] = [0, s.c0];
        break;
      case "all":
        [r0, s0] = [0, 0];
        break;
      default:
        if (!this.cur) return this.flash("select a cell to paste into");
        [r0, s0] = [this.cur.row, this.cur.slot];
    }
    if (this.nrows === 0) return this.flash("no rows to paste into");
    let text: string;
    try {
      text = await clipboardText();
    } catch (err) {
      return this.flash(`paste failed: ${String(err)}`);
    }
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    if (text === "") return this.flash("the clipboard is empty");
    let grid = lines.map((l) => l.split("\t"));
    const names = new Set(this.columns.map((c) => c.name));
    if (grid.length > 1 && grid[0].every((f) => names.has(f))) grid = grid.slice(1);
    if (grid.length === 1 && grid[0].length === 1 && block && block.rows * block.slots > 1) {
      if (block.rows * block.slots > MAX_PASTE_CELLS) return this.flash("selection too large to fill");
      const v = grid[0][0];
      grid = Array.from({ length: block.rows }, () => Array<string>(block.slots).fill(v));
    }
    const width = Math.max(...grid.map((l) => l.length));
    if (grid.length * width > MAX_PASTE_CELLS) {
      return this.flash(`too much to paste (${(grid.length * width).toLocaleString()} cells)`);
    }
    const cols = vis.slice(s0, s0 + width);
    const values = grid.map((l) => l.slice(0, cols.length));
    const lostCols = width - cols.length;
    const ok = await this.applyEdit({ kind: "setCells", row: r0, cols, values }, (n, res) => {
      const extra: string[] = [];
      if (res.dropped > 0) extra.push(`${res.dropped.toLocaleString()} row${res.dropped === 1 ? "" : "s"} past the end`);
      if (lostCols > 0) extra.push(`${lostCols} column${lostCols === 1 ? "" : "s"} past the edge`);
      return `pasted ${n.toLocaleString()} cell${n === 1 ? "" : "s"}${extra.length ? ` (${extra.join(", ")} left out)` : ""}`;
    });
    if (!ok || this.nrows === 0) return;
    const r1 = Math.min(this.nrows - 1, r0 + values.length - 1);
    const c1 = Math.min(vis.length - 1, s0 + cols.length - 1);
    this.cur = { row: Math.min(r0, this.nrows - 1), slot: s0 };
    this.sel = { kind: "cells", r0: this.cur.row, r1, c0: s0, c1 };
    this.afterSelect(true);
  }

  /** Edit one cell in place (double-click, Enter, F2). `text` pre-fills the
   *  editor (reopening after a rejected value); default is the cell's
   *  full-precision value. Enter commits and moves down, Tab right, Esc
   *  cancels; clicking away commits. */
  private startEdit(r: number, slot: number, text?: string): void {
    if (this.editing) return;
    const vis = this.visibleColumns();
    const ci = vis[slot];
    const col = this.columns[ci];
    if (col === undefined || r < 0 || r >= this.nrows) return;
    if (!col.editable) {
      return this.flash(
        col.kind === "other"
          ? `${col.name} holds vectors/binary data; it can't be edited`
          : `${col.name} holds each row's file index; it can't be edited`,
      );
    }
    const cells = this.rowCells(r);
    if (!cells) return;
    this.scrollRowIntoView(r);
    this.cur = { row: r, slot };
    this.sel = { kind: "cells", r0: r, r1: r, c0: slot, c1: slot };
    this.afterSelect(text !== undefined);
    const rowEl = this.body.querySelector<HTMLElement>(`.table-row[data-r="${r}"]`);
    const cellEl = rowEl?.children[slot + 1] as HTMLElement | undefined;
    if (!cellEl) return;
    // Bring the cell clear of the sticky row-number gutter.
    const sr = this.scroll.getBoundingClientRect();
    const cr0 = cellEl.getBoundingClientRect();
    const left = sr.left + this.gutterTotal();
    if (cr0.left < left) this.scroll.scrollLeft -= left - cr0.left;
    else if (cr0.right > sr.right) this.scroll.scrollLeft += Math.min(cr0.right - sr.right, cr0.left - left);
    const cr = cellEl.getBoundingClientRect();

    const original = copyValue(cells[ci]);
    const input = document.createElement("input");
    input.className = "table-cell-editor";
    if (col.kind === "int" || col.kind === "float") input.classList.add("num");
    input.spellcheck = false;
    input.value = text ?? original;
    input.style.left = `${cr.left}px`;
    input.style.top = `${cr.top}px`;
    input.style.minWidth = `${cr.width}px`;
    input.style.height = `${cr.height}px`;
    input.title = `${col.name}${col.unit ? ` [${col.unit}]` : ""} — Enter saves, Esc cancels; empty = blank`;
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        void this.finishEdit(true, e.shiftKey ? -1 : 1, 0);
      } else if (e.key === "Tab") {
        e.preventDefault();
        void this.finishEdit(true, 0, e.shiftKey ? -1 : 1);
      } else if (e.key === "Escape") {
        e.preventDefault();
        void this.finishEdit(false, 0, 0);
      }
    });
    input.addEventListener("blur", () => void this.finishEdit(true, 0, 0));
    // Grow with the text so long values stay readable.
    const fit = (): void => {
      input.style.width = `${Math.max(cr.width, Math.min(480, input.value.length * 7.5 + 16))}px`;
    };
    input.addEventListener("input", fit);
    fit();
    this.editing = { input, row: r, slot, col: ci, original };
    document.body.append(input);
    input.focus();
    input.select();
  }

  /** Close the cell editor, saving its value if `commit` and changed, then
   *  move the active cell by (dr, dc). A rejected value reopens the editor. */
  private async finishEdit(commit: boolean, dr: number, dc: number): Promise<void> {
    const ed = this.editing;
    if (!ed) return;
    this.editing = null;
    const text = ed.input.value;
    ed.input.remove();
    this.scroll.focus({ preventScroll: true });
    if (commit && text !== ed.original) {
      const name = this.columns[ed.col].name;
      const ok = await this.applyEdit(
        { kind: "setCells", row: ed.row, cols: [ed.col], values: [[text]] },
        () => (text.trim() === "" ? `cleared ${name}` : `set ${name}`),
      );
      if (!ok) {
        this.startEdit(ed.row, ed.slot, text);
        return;
      }
    }
    if (this.nrows === 0) return;
    const nvis = this.visibleColumns().length;
    const next = {
      row: Math.max(0, Math.min(this.nrows - 1, ed.row + dr)),
      slot: Math.max(0, Math.min(nvis - 1, ed.slot + dc)),
    };
    this.cur = next;
    this.sel = { kind: "cells", r0: next.row, r1: next.row, c0: next.slot, c1: next.slot };
    this.scrollRowIntoView(next.row);
    this.afterSelect(true);
  }

  /** Delete the selected rows (a cell block deletes the rows it spans). */
  private async deleteRows(): Promise<void> {
    const ranges = this.selRowRanges();
    if (!ranges) return this.flash("select rows to delete");
    const first = ranges[0][0];
    await this.applyEdit({ kind: "deleteRows", ranges }, (n) => `deleted ${n.toLocaleString()} row${n === 1 ? "" : "s"}`);
    if (this.nrows > 0) {
      const r = Math.min(first, this.nrows - 1);
      this.sel = { kind: "rows", ranges: [[r, r]] };
      this.anchorRow = r;
      this.afterSelect(true);
    }
  }

  /** Delete the selected columns (layout: they leave the view, the column
   *  list and exports; ⌘Z restores them). */
  private deleteColumns(cols: number[]): void {
    const vis = this.visibleColumns();
    if (cols.length === 0) return this.flash("select columns to delete");
    if (cols.length >= vis.length) return this.flash("can't delete every visible column");
    let rebuild = false;
    for (const c of cols) {
      this.st.deleted.add(c);
      if (this.st.filters.delete(c)) rebuild = true;
      if (this.st.sort?.col === c) {
        this.st.sort = null;
        rebuild = true;
      }
    }
    this.pushUndo({ kind: "delcols", cols });
    this.sel = { kind: "none" };
    this.cur = null;
    this.buildHeader();
    if (rebuild) void this.rebuildView(true);
    else this.render();
    const names = cols.map((c) => this.columns[c].name);
    this.flash(`deleted column${cols.length === 1 ? "" : "s"} ${names.slice(0, 3).join(", ")}${names.length > 3 ? "…" : ""} · ⌘Z undoes`);
  }

  /** Append a generated INDEX column (native row index) and show it just
   *  left of display slot `beforeSlot` (or first). */
  private async insertIndexColumn(beforeSlot: number | null): Promise<void> {
    const vis = this.visibleColumns();
    const before = beforeSlot === null ? (vis[0] ?? null) : (vis[beforeSlot] ?? null);
    try {
      const res = await tableEdit(this.path, this.hdu, { kind: "addIndexColumn" });
      this.pushUndo({ kind: "backend" });
      await this.reloadColumns(before);
      await this.rebuildView(true);
      this.flash(`added ${res.name ?? "INDEX"} (each row's index in the file — it follows the row) · ⌘Z undoes`);
    } catch (err) {
      this.flash(`edit failed: ${String(err)}`);
    }
  }

  /** ⌘Z: undo the last edit on this table. */
  private async undo(): Promise<void> {
    const e = this.st.undo.pop();
    if (!e) return this.flash("nothing to undo");
    if (e.kind === "delcols") {
      for (const c of e.cols) this.st.deleted.delete(c);
      this.sel = { kind: "none" };
      this.buildHeader();
      this.render();
      return this.flash(`restored ${e.cols.length} column${e.cols.length === 1 ? "" : "s"}`);
    }
    if (e.sort) {
      this.st.sort = e.sort.sort;
      this.st.sortBeforeCone = e.sort.before;
      this.buildHeader();
    }
    try {
      const res = await tableUndo(this.path, this.hdu);
      if (res.columnsChanged) await this.reloadColumns(null);
      await this.rebuildView(true);
      this.flash(res.undone ? "undone" : "nothing to undo");
    } catch (err) {
      this.flash(`undo failed: ${String(err)}`);
    }
  }

  /** Re-fetch the column list after the backend added/removed generated
   *  columns, and fit the layout to it: new columns go just before column
   *  `before` (or at the end); vanished ones leave every list. */
  private async reloadColumns(before: number | null): Promise<void> {
    this.columns = await tableColumns(this.path, this.hdu);
    const n = this.columns.length;
    const st = this.st;
    st.order = st.order.filter((c) => c < n);
    for (const set of [st.hidden, st.deleted]) for (const c of [...set]) if (c >= n) set.delete(c);
    for (const c of [...st.filters.keys()]) if (c >= n) st.filters.delete(c);
    if (st.sort && st.sort.col >= n) st.sort = null;
    for (let c = st.widths.length; c < n; c++) {
      st.widths.push(columnWidth(this.columns[c]));
      const at = before === null ? -1 : st.order.indexOf(before);
      if (at < 0) st.order.push(c);
      else st.order.splice(at, 0, c);
    }
    st.widths.length = n;
    this.buildHeader();
  }

  private saveSelection(): { sel: Sel; cur: { row: number; slot: number } | null } {
    return { sel: this.sel, cur: this.cur };
  }

  private restoreSelection(s: { sel: Sel; cur: { row: number; slot: number } | null }): void {
    this.sel = s.sel;
    this.cur = s.cur;
    this.afterSelect(true);
  }

  // ---- context menu ---------------------------------------------------------

  private hideContextMenu(): void {
    this.ctxMenu.style.display = "none";
  }

  private showContextMenu(e: MouseEvent, items: Array<[string, string, () => void] | null>): void {
    e.preventDefault();
    e.stopPropagation();
    this.ctxMenu.replaceChildren();
    for (const it of items) {
      if (it === null) {
        const sep = document.createElement("div");
        sep.className = "menu-sep";
        this.ctxMenu.append(sep);
        continue;
      }
      const [label, hint, run] = it;
      const b = document.createElement("button");
      b.className = "menu-item";
      const l = document.createElement("span");
      l.textContent = label;
      b.append(l);
      if (hint) {
        const h = document.createElement("span");
        h.className = "menu-hint";
        h.textContent = hint;
        b.append(h);
      }
      b.addEventListener("click", () => {
        this.hideContextMenu();
        this.scroll.focus({ preventScroll: true });
        run();
      });
      this.ctxMenu.append(b);
    }
    this.ctxMenu.style.display = "";
    // Keep the menu on screen.
    const { width, height } = this.ctxMenu.getBoundingClientRect();
    const x = Math.min(e.clientX, window.innerWidth - width - 4);
    const y = Math.min(e.clientY, window.innerHeight - height - 4);
    this.ctxMenu.style.left = `${Math.max(4, x)}px`;
    this.ctxMenu.style.top = `${Math.max(4, y)}px`;
  }

  /** Right-click a column header: select it (unless it's already in a
   *  column selection), then offer column actions. */
  private onHeaderContext(e: MouseEvent, slot: number): void {
    this.scroll.focus({ preventScroll: true });
    const s = this.sel;
    const inSel = (s.kind === "cols" && slot >= s.c0 && slot <= s.c1) || s.kind === "all";
    if (!inSel) this.selectColumn(slot, false);
    const cols = this.selColumns();
    const ci = this.visibleColumns()[slot];
    const c = this.columns[ci];
    const n = cols.length;
    const plural = n === 1 ? "column" : `${n} columns`;
    const items: Array<[string, string, () => void] | null> = [];
    if (c.sortable) {
      items.push([`Sort ${c.name} ascending`, "", () => this.setSort({ col: ci, desc: false })]);
      items.push([`Sort ${c.name} descending`, "", () => this.setSort({ col: ci, desc: true })]);
      if (this.st.sort) items.push(["Clear sort", "", () => this.setSort(null)]);
      items.push(null);
    }
    items.push([`Copy ${plural}`, "⌘C", () => void this.copySelection(false)]);
    items.push([`Clear ${plural}`, "⌫", () => void this.clearCells()]);
    items.push(null);
    items.push([`Hide ${plural}`, "", () => this.setHidden(cols, true)]);
    items.push([`Delete ${plural}`, "⌘⌫", () => this.deleteColumns(cols)]);
    items.push(null);
    items.push(["Insert index column", "", () => void this.insertIndexColumn(slot)]);
    this.showContextMenu(e, items);
  }

  /** Right-click a cell (`slot`) or row number (`slot` null): keep a
   *  selection that contains it, else select it; then offer edits. */
  private onBodyContext(e: MouseEvent, r: number, slot: number | null): void {
    this.scroll.focus({ preventScroll: true });
    const inSel = slot === null ? this.rowTouched(r) && this.sel.kind !== "cols" : this.cellSelected(r, slot);
    if (!inSel) {
      if (slot === null) {
        this.sel = { kind: "rows", ranges: [[r, r]] };
        this.anchorRow = r;
      } else {
        this.cur = { row: r, slot };
        this.sel = { kind: "cells", r0: r, r1: r, c0: slot, c1: slot };
      }
      this.afterSelect();
    }
    const ranges = this.selRowRanges() ?? [];
    const nr = countRanges(ranges);
    const rowsLabel = nr === 1 ? "row" : `${nr.toLocaleString()} rows`;
    const cols = this.sel.kind === "cells" ? this.selColumns() : [];
    const whole = this.sel.kind === "rows" || this.sel.kind === "all";
    const items: Array<[string, string, () => void] | null> = [];
    if (slot !== null && this.sel.kind === "cells" && this.sel.r0 === this.sel.r1 && this.sel.c0 === this.sel.c1) {
      items.push(["Edit cell", "↩", () => this.startEdit(r, slot)], null);
    }
    items.push(
      ["Copy", "⌘C", () => void this.copySelection(false)],
      ["Cut", "⌘X", () => void this.cutCells()],
      ["Paste", "⌘V", () => void this.paste()],
      ["Clear contents", "⌫", () => void this.clearCells()],
      null,
      [`Delete ${rowsLabel}`, whole ? "⌘⌫" : "", () => void this.deleteRows()],
    );
    if (cols.length > 0) {
      items.push([`Delete ${cols.length === 1 ? "column" : `${cols.length} columns`}`, "", () => this.deleteColumns(cols)]);
    }
    items.push(null);
    items.push(["Insert index column", "", () => void this.insertIndexColumn(slot)]);
    this.showContextMenu(e, items);
  }

  private setSort(sort: TableSort | null): void {
    this.st.sort = sort;
    this.buildHeader();
    void this.rebuildView();
  }

  // ---- row drag (move rows) -------------------------------------------------

  /** Drag the selected rows (pressed on one of their row numbers) to a new
   *  position. A plain click without movement selects just that row. */
  private startRowDrag(e: MouseEvent, r: number, ranges: Ranges): void {
    const startY = e.clientY;
    let dragging = false;
    let to = -1;
    let lastY = e.clientY;
    let raf = 0;

    const dropAt = (clientY: number): number => {
      const y = clientY - this.body.getBoundingClientRect().top;
      return Math.max(0, Math.min(this.nrows, Math.round(y / ROW_H)));
    };
    const showMark = (): void => {
      to = dropAt(lastY);
      this.rowDropMark.style.top = `${to * ROW_H - 1}px`;
      this.rowDropMark.style.display = "";
    };
    // Auto-scroll while the pointer is near the top/bottom edge.
    const tick = (): void => {
      raf = 0;
      if (!dragging) return;
      const rect = this.scroll.getBoundingClientRect();
      const top = rect.top + this.headerRow.offsetHeight;
      const edge = 28;
      let dy = 0;
      if (lastY < top + edge) dy = -Math.ceil((top + edge - lastY) / 3);
      else if (lastY > rect.bottom - edge) dy = Math.ceil((lastY - rect.bottom + edge) / 3);
      if (dy !== 0) {
        this.scroll.scrollTop += dy;
        showMark();
        raf = requestAnimationFrame(tick);
      }
    };
    const move = (ev: MouseEvent): void => {
      lastY = ev.clientY;
      if (!dragging && Math.abs(ev.clientY - startY) < DRAG_THRESHOLD) return;
      if (!dragging) {
        dragging = true;
        this.root.classList.add("row-dragging");
      }
      showMark();
      if (!raf) raf = requestAnimationFrame(tick);
    };
    const up = (): void => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      if (raf) cancelAnimationFrame(raf);
      this.root.classList.remove("row-dragging");
      this.rowDropMark.style.display = "none";
      if (!dragging) {
        // A click on an already-selected row number: just that row.
        this.sel = { kind: "rows", ranges: [[r, r]] };
        this.anchorRow = r;
        this.cur = { row: r, slot: this.cur?.slot ?? 0 };
        this.afterSelect();
        this.activate(r);
        return;
      }
      void this.moveRows(ranges, to);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  private async moveRows(ranges: Ranges, to: number): Promise<void> {
    const n = countRanges(ranges);
    // Dropping inside/next to a single moved block changes nothing.
    if (ranges.length === 1 && to >= ranges[0][0] && to <= ranges[0][1] + 1) return;
    const ok = await this.applyEditKeepSort({ kind: "moveRows", ranges, to }, `moved ${n.toLocaleString()} row${n === 1 ? "" : "s"}`);
    if (!ok) return;
    // The moved rows now sit together where they were dropped.
    const before = ranges.reduce((a, [lo, hi]) => a + Math.max(0, Math.min(hi, to - 1) - lo + 1), 0);
    const start = to - before;
    this.sel = { kind: "rows", ranges: [[start, start + n - 1]] };
    this.anchorRow = start;
    this.afterSelect(true);
  }

  /** A row move bakes the shown order (sort / nearest-first) into the row
   *  order, like a spreadsheet's sort: the sort indicator switches off. */
  private async applyEditKeepSort(op: TableEditOp, msg: string): Promise<boolean> {
    const hadSort = this.st.sort !== null;
    try {
      await tableEdit(this.path, this.hdu, op);
    } catch (err) {
      this.flash(`edit failed: ${String(err)}`);
      return false;
    }
    this.pushUndo({ kind: "backend", sort: { sort: this.st.sort, before: this.st.sortBeforeCone } });
    this.st.sort = null;
    this.st.sortBeforeCone = null;
    this.buildHeader();
    await this.rebuildView(true);
    this.flash(`${msg}${hadSort ? " (the sort is now the row order)" : ""} · ⌘Z undoes`);
    return true;
  }

  // ---- copy -------------------------------------------------------------------

  /** Copy the selection as TSV. True if something was copied. */
  private async copySelection(withHeader: boolean): Promise<boolean> {
    const s = this.sel;
    const vis = this.visibleColumns();
    const names = (slots: number[]): string => slots.map((k) => this.columns[vis[k]].name).join("\t");
    const slotRange = (c0: number, c1: number): number[] => Array.from({ length: c1 - c0 + 1 }, (_, i) => c0 + i);
    const allSlots = slotRange(0, vis.length - 1);

    let ranges: Ranges;
    let slots: number[];
    let header: boolean;
    switch (s.kind) {
      case "none":
        this.flash("nothing selected");
        return false;
      case "hdr": {
        const line =
          s.which === "name" ? names(allSlots) : allSlots.map((k) => this.columns[vis[k]].unit ?? "").join("\t");
        return this.writeOut(line + "\n", s.which === "name" ? "copied column names" : "copied units");
      }
      case "cells":
        ranges = [[s.r0, s.r1]];
        slots = slotRange(s.c0, s.c1);
        header = withHeader;
        break;
      case "rows":
        ranges = s.ranges;
        slots = allSlots;
        header = true;
        break;
      case "cols":
        ranges = [[0, this.nrows - 1]];
        slots = slotRange(s.c0, s.c1);
        header = true;
        break;
      case "all":
        ranges = [[0, this.nrows - 1]];
        slots = allSlots;
        header = true;
        break;
    }
    const n = countRanges(ranges);
    if (n > MAX_COPY_ROWS) {
      this.flash(`too many rows to copy (${n.toLocaleString()} > ${MAX_COPY_ROWS.toLocaleString()}) — use Export`);
      return false;
    }
    // A single cell copies bare (no trailing newline), like a spreadsheet.
    if (n === 1 && slots.length === 1 && !header) {
      const cells = await this.cellsAt(ranges[0][0]);
      if (!cells) {
        this.flash("copy failed: rows changed");
        return false;
      }
      return this.writeOut(copyValue(cells[vis[slots[0]]]), `copied ${this.columns[vis[slots[0]]].name}`);
    }
    if (n > 5000) this.flash(`copying ${n.toLocaleString()} rows…`);
    const lines: string[] = header ? [names(slots)] : [];
    for (const [lo, hi] of ranges) {
      for (let r = lo; r <= hi; r++) {
        const cells = await this.cellsAt(r);
        if (!cells) {
          this.flash("copy failed: rows changed");
          return false;
        }
        lines.push(slots.map((k) => copyValue(cells[vis[k]]).replace(/[\t\n]/g, " ")).join("\t"));
      }
    }
    const what =
      s.kind === "cells"
        ? `${n.toLocaleString()}×${slots.length} cells`
        : `${n.toLocaleString()} row${n === 1 ? "" : "s"}${slots.length < vis.length ? ` × ${slots.length} col` : ""}`;
    return this.writeOut(lines.join("\n") + "\n", `copied ${what}`);
  }

  private async writeOut(text: string, done: string): Promise<boolean> {
    try {
      await writeClipboard(text);
      this.flash(done);
      return true;
    } catch (err) {
      this.flash(`copy failed: ${String(err)}`);
      return false;
    }
  }

  /** A view row's cells, fetching (and caching) its chunk if needed. */
  private async cellsAt(r: number): Promise<TableCell[] | undefined> {
    const have = this.rowCells(r);
    if (have) return have;
    const chunk = await this.fetchChunk(Math.floor(r / CHUNK));
    return chunk?.rows[r % CHUNK];
  }
}

// ---- helpers ------------------------------------------------------------------

function emptyState(): TableState {
  return {
    order: [],
    hidden: new Set(),
    widths: [],
    sort: null,
    filters: new Map(),
    cone: null,
    sortBeforeCone: null,
    deleted: new Set(),
    undo: [],
  };
}

function inRanges(sel: Ranges, r: number): boolean {
  for (const [lo, hi] of sel) if (r >= lo && r <= hi) return true;
  return false;
}

function countRanges(sel: Ranges): number {
  return sel.reduce((a, [lo, hi]) => a + hi - lo + 1, 0);
}

/** Toggle one row in a range list, keeping ranges sorted and disjoint. */
function toggleRow(sel: Ranges, r: number): Ranges {
  const out: Ranges = [];
  let removed = false;
  for (const [lo, hi] of sel) {
    if (r >= lo && r <= hi) {
      removed = true;
      if (lo <= r - 1) out.push([lo, r - 1]);
      if (r + 1 <= hi) out.push([r + 1, hi]);
    } else {
      out.push([lo, hi]);
    }
  }
  if (!removed) out.push([r, r]);
  out.sort((a, b) => a[0] - b[0]);
  const merged: Ranges = [];
  for (const rg of out) {
    const prev = merged[merged.length - 1];
    if (prev && rg[0] <= prev[1] + 1) prev[1] = Math.max(prev[1], rg[1]);
    else merged.push([rg[0], rg[1]]);
  }
  return merged;
}

async function writeClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Fallback for webviews without async clipboard permission.
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    if (!ok) throw new Error("clipboard unavailable");
  }
}

function columnWidth(c: TableColumn): number {
  const base = c.name.length * 8 + 40; // room for the ⇅ control
  if (c.kind === "float") return Math.min(190, Math.max(110, base));
  if (c.kind === "int") return Math.min(150, Math.max(80, base));
  // Text/other: scale a bit with the declared repeat (string length).
  const byLen = c.repeat * 8 + 24;
  return Math.min(280, Math.max(90, Math.max(base, byLen)));
}

/** Full-precision text for the clipboard (JS shortest round-trip floats). */
function copyValue(v: TableCell): string {
  if (v === null) return "";
  if (typeof v === "boolean") return v ? "True" : "False";
  return String(v);
}

function formatCell(v: TableCell): string {
  if (typeof v === "boolean") return v ? "T" : "F";
  if (typeof v === "string") return v;
  if (typeof v === "number") {
    if (Number.isInteger(v)) return String(v);
    const a = Math.abs(v);
    if (a !== 0 && (a >= 1e6 || a < 1e-4)) return v.toExponential(5);
    // Trim trailing zeros from a fixed rendering.
    return v.toFixed(6).replace(/\.?0+$/, "");
  }
  return "";
}
