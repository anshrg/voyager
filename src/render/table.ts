// Virtualized table viewer (M4 + issue #2 polish), spreadsheet-style:
// - a two-part row gutter on the left: "#" = position in the current view
//   (1-based, like Sheets) and "row" = the native FITS row (0-based, like
//   astropy/numpy indexing);
// - header rows: column names (click selects the column, drag reorders, the
//   right edge resizes, the ▲▼ control sorts), units (only when any column has
//   one), and a per-column filter row (ANDed);
// - selection like Sheets: click a cell, shift-click / shift-arrows for a
//   block, click a gutter number for whole rows (shift/⌘ extend/toggle), a
//   header for whole columns, a header-row label for that row (names /
//   units), ⌘A for everything. ⌘C copies; whole rows/columns include the
//   column names, cell blocks don't (⇧⌘C adds them);
// - an optional sky-region filter (coordinate search → Filter): rows inside a
//   circle/box, nearest first until the user picks a column sort.
//
// Only the visible row window is in the DOM — a tall spacer establishes the
// scroll height, rows are absolutely positioned and fetched from the backend
// in chunks (cached, so scrolling back is instant). Sort/filter run in Rust.
// Column layout + sort + filters are remembered per table for the session.

import {
  tableColumns,
  tableRows,
  tableView,
  tableViewPos,
  type TableCell,
  type TableColumn,
  type TableCone,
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
}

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

  private path = "";
  private hdu = 0;
  private columns: TableColumn[] = [];
  private st: TableState = emptyState();
  private readonly saved = new Map<string, TableState>();
  private readonly pendingHidden = new Map<string, Set<number>>();
  private nrows = 0;
  /** Rows in the whole table (sizes the native "row" gutter column). */
  private totalRows = 0;
  private message = "";
  private gutterW = [40, 48]; // "#" and "row" widths, px

  private sel: Sel = { kind: "none" };
  /** Active cell (keyboard cursor + shift-click anchor), view row + slot. */
  private cur: { row: number; slot: number } | null = null;
  private anchorRow = -1; // gutter shift-click anchor
  private anchorCol = -1; // header shift-click anchor (slot)
  private flashPos = -1;
  private flashUntil = 0;

  private chunks = new Map<number, Chunk>();
  private pending = new Set<number>();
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
    document.addEventListener("pointerdown", (e) => {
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
      "⌘C copies (whole rows/columns include column names; ⇧⌘C adds them to a cell block). Esc clears the selection.";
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
    this.sizer.append(this.body);
    this.inner.append(this.headerRow, this.sizer);
    this.scroll.append(this.inner);
    this.scroll.addEventListener("scroll", () => this.queueRender());
    this.scroll.addEventListener("keydown", (e) => this.onKey(e));

    this.root.append(bar, this.scroll);
    container.append(this.root);
  }

  /** Repaint the visible window — call after the pane becomes visible, since
   *  virtualization needs a real clientHeight to know what to render. */
  refresh(): void {
    if (this.columns.length > 0) this.render();
  }

  /** Start a table (not loaded yet) with some columns hidden — e.g. the
   *  empty side of a one-sided crossmatch join. */
  presetHidden(path: string, hdu: number, cols: number[]): void {
    this.pendingHidden.set(`${path}#${hdu}`, new Set(cols));
  }

  /** Visible column indices in display order. */
  visibleColumns(): number[] {
    return this.st.order.filter((c) => !this.st.hidden.has(c));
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

  /** Load a table HDU (columns + first window), restoring its saved layout.
   *  `totalRows` is the HDU's row count (for sizing the row-number gutter). */
  async load(path: string, hdu: number, totalRows = 0): Promise<void> {
    this.path = path;
    this.hdu = hdu;
    this.totalRows = totalRows;
    this.columns = await tableColumns(path, hdu);
    const key = `${path}#${hdu}`;
    let st = this.saved.get(key);
    if (!st || st.widths.length !== this.columns.length) {
      st = emptyState();
      st.order = this.columns.map((c) => c.index);
      st.widths = this.columns.map((c) => columnWidth(c));
      st.hidden = new Set([...(this.pendingHidden.get(key) ?? [])].filter((c) => c < this.columns.length));
      if (st.hidden.size >= this.columns.length) st.hidden.clear();
      this.pendingHidden.delete(key);
      this.saved.set(key, st);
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

  /** (Re)build the backend view for the current sort/filters, then repaint. */
  private async rebuildView(): Promise<void> {
    this.generation++;
    const gen = this.generation;
    this.chunks.clear();
    this.pending.clear();
    // View order changed → old positions are meaningless.
    this.sel = { kind: "none" };
    this.cur = null;
    this.message = "";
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
      this.status.textContent = `table error: ${String(err)}`;
      return;
    }
    if (gen !== this.generation) return;
    this.nrows = nrows;
    this.sizeGutter();
    this.sizer.style.height = `${nrows * ROW_H}px`;
    this.updateStatus();
    this.scroll.scrollTop = 0;
    this.render();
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
    return this.gutterW[0] + this.gutterW[1];
  }

  /** Fit the gutter to the widest row numbers. */
  private sizeGutter(): void {
    const digits = (n: number): number => String(Math.max(1, n)).length;
    const w0 = Math.max(34, digits(this.nrows) * 7.5 + 14);
    const w1 = Math.max(40, digits(this.nativeRowCount()) * 7.5 + 14);
    if (w0 !== this.gutterW[0] || w1 !== this.gutterW[1]) {
      this.gutterW = [w0, w1];
      this.buildHeader();
    }
  }

  private nativeRowCount(): number {
    return Math.max(this.nrows, this.totalRows);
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

    // Names-row gutter carries the gutter's own column titles.
    const ng = document.createElement("div");
    ng.className = "tg tg-head tg-split clickable";
    ng.style.width = `${this.gutterTotal()}px`;
    const n0 = document.createElement("span");
    n0.style.width = `${this.gutterW[0]}px`;
    n0.textContent = "#";
    const n1 = document.createElement("span");
    n1.style.width = `${this.gutterW[1]}px`;
    n1.textContent = "row";
    ng.append(n0, n1);
    ng.title =
      "# = position in the current view (1-based); row = row in the FITS file (0-based, as in astropy).\n" +
      "Click to select the column names (⌘C copies them).";
    ng.addEventListener("click", () => this.selectHeaderRow("name"));
    this.namesRow.append(ng);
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
      return this.st.order.filter((c) => !q || this.columns[c].name.toLowerCase().includes(q));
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
    const top = this.scroll.scrollTop;
    const viewH = this.scroll.clientHeight;
    const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
    const last = Math.min(this.nrows - 1, Math.ceil((top + viewH) / ROW_H) + OVERSCAN);

    for (let ci = Math.floor(first / CHUNK); ci <= Math.floor(last / CHUNK); ci++) {
      if (!this.chunks.has(ci) && !this.pending.has(ci)) void this.fetchChunk(ci);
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

  private rowNative(r: number): number | undefined {
    return this.chunks.get(Math.floor(r / CHUNK))?.index[r % CHUNK];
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
    row.style.transform = `translateY(${r * ROW_H}px)`;
    if (r % 2 === 1) row.classList.add("odd");
    if (flash) row.classList.add("flash");
    const wholeRow = (this.sel.kind === "rows" && inRanges(this.sel.ranges, r)) || this.sel.kind === "all";
    if (wholeRow) row.classList.add("selected");
    const cells = this.rowCells(r);

    const g = document.createElement("div");
    g.className = "tg";
    if (this.rowTouched(r)) g.classList.add("gsel");
    g.style.width = `${this.gutterTotal()}px`;
    const g0 = document.createElement("span");
    g0.style.width = `${this.gutterW[0]}px`;
    g0.textContent = String(r + 1);
    const g1 = document.createElement("span");
    g1.className = "native";
    g1.style.width = `${this.gutterW[1]}px`;
    const native = this.rowNative(r);
    g1.textContent = native === undefined ? "" : String(native);
    g.append(g0, g1);
    g.addEventListener("mousedown", (e) => this.onGutterDown(e, r));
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
      row.append(cell);
    });
    return row;
  }

  // ---- selection ------------------------------------------------------------

  private afterSelect(): void {
    this.message = "";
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
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key;
    if (mod && key.toLowerCase() === "c") {
      e.preventDefault();
      void this.copySelection(e.shiftKey);
    } else if (mod && key.toLowerCase() === "a") {
      e.preventDefault();
      if (this.nrows > 0) {
        this.sel = { kind: "all" };
        this.afterSelect();
      }
    } else if (key === "Escape") {
      if (this.sel.kind !== "none") this.clearSelection();
      else this.restoreSortBeforeCone();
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

  // ---- copy -------------------------------------------------------------------

  private async copySelection(withHeader: boolean): Promise<void> {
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
        return;
      case "hdr": {
        const line =
          s.which === "name" ? names(allSlots) : allSlots.map((k) => this.columns[vis[k]].unit ?? "").join("\t");
        await this.writeOut(line + "\n", s.which === "name" ? "copied column names" : "copied units");
        return;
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
      return;
    }
    // A single cell copies bare (no trailing newline), like a spreadsheet.
    if (n === 1 && slots.length === 1 && !header) {
      const cells = await this.cellsAt(ranges[0][0]);
      if (!cells) return this.flash("copy failed: rows changed");
      await this.writeOut(copyValue(cells[vis[slots[0]]]), `copied ${this.columns[vis[slots[0]]].name}`);
      return;
    }
    if (n > 5000) this.flash(`copying ${n.toLocaleString()} rows…`);
    const lines: string[] = header ? [names(slots)] : [];
    for (const [lo, hi] of ranges) {
      for (let r = lo; r <= hi; r++) {
        const cells = await this.cellsAt(r);
        if (!cells) return this.flash("copy failed: rows changed");
        lines.push(slots.map((k) => copyValue(cells[vis[k]]).replace(/[\t\n]/g, " ")).join("\t"));
      }
    }
    const what =
      s.kind === "cells"
        ? `${n.toLocaleString()}×${slots.length} cells`
        : `${n.toLocaleString()} row${n === 1 ? "" : "s"}${slots.length < vis.length ? ` × ${slots.length} col` : ""}`;
    await this.writeOut(lines.join("\n") + "\n", `copied ${what}`);
  }

  private async writeOut(text: string, done: string): Promise<void> {
    try {
      await writeClipboard(text);
      this.flash(done);
    } catch (err) {
      this.flash(`copy failed: ${String(err)}`);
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
