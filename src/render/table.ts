// Virtualized table viewer (M4 + issue #2 polish). Renders a FITS table HDU:
// - click-to-sort headers; drag a header to reorder, drag its right edge to
//   resize (double-click the edge to reset); a Columns menu shows/hides them;
// - a TOPCAT-style filter row with one input per visible column, ANDed;
// - row selection (click, shift-click range, ⌘-click toggle, ↑/↓, ⌘A) and
//   copy: ⌘C copies the clicked cell when one row is selected, otherwise the
//   selected rows as TSV with a header; ⇧⌘C always copies whole rows.
//
// Only the visible row window is in the DOM — a tall spacer establishes the
// scroll height, rows are absolutely positioned and re-fetched from the
// backend on scroll (row chunks are cached so scrolling back is instant).
// Sort/filter run in Rust; the frontend only asks for the current view's row
// windows. Column layout + sort + filters are remembered per table for the
// session, so switching frames and back keeps them.

import {
  tableColumns,
  tableRows,
  tableView,
  tableViewPos,
  type TableCell,
  type TableColumn,
  type TableFilter,
  type TableSort,
} from "../api";

const ROW_H = 22; // px per row; must match .table-row height in CSS
const CHUNK = 200; // rows fetched per backend request
const OVERSCAN = 8; // extra rows rendered above/below the viewport
const MIN_COL_W = 40;
const DRAG_THRESHOLD = 4; // px before a header press becomes a reorder drag
const MAX_COPY_ROWS = 100_000;

/** Per-table layout + query state, kept for the session. */
interface TableState {
  order: number[]; // column indices in display order (hidden ones included)
  hidden: Set<number>;
  widths: number[]; // by column index
  sort: TableSort | null;
  filters: Map<number, string>; // column index → raw query
}

/** Selected view positions as inclusive, disjoint [lo, hi] ranges. */
type Ranges = Array<[number, number]>;

export class TableView {
  private readonly root: HTMLElement;
  private readonly scroll: HTMLElement;
  private readonly inner: HTMLElement;
  private readonly headerRow: HTMLElement;
  private readonly namesRow: HTMLElement;
  private readonly filterRow: HTMLElement;
  private readonly dropMark: HTMLElement;
  private readonly body: HTMLElement;
  private readonly sizer: HTMLElement;
  private readonly status: HTMLSpanElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly colsMenu: HTMLElement;

  private path = "";
  private hdu = 0;
  private columns: TableColumn[] = [];
  private st: TableState = emptyState();
  private readonly saved = new Map<string, TableState>();
  private readonly pendingHidden = new Map<string, Set<number>>();
  private nrows = 0;
  private message = "";

  private selection: Ranges = [];
  private anchor = -1;
  /** The cell last clicked (view row + column index), for single-cell copy. */
  private selCell: { row: number; col: number } | null = null;

  /** Loaded row chunks, keyed by chunk index (row/CHUNK). */
  private chunks = new Map<number, TableCell[][]>();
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
    this.status = document.createElement("span");
    this.status.className = "table-status";
    this.status.title =
      "Click a row to select it (and locate it on the image); shift-click extends, ⌘-click toggles, ↑/↓ move, ⌘A selects all.\n" +
      "⌘C copies the clicked cell (one row selected) or the selected rows as TSV; ⇧⌘C always copies rows.";
    const colsWrap = document.createElement("div");
    colsWrap.className = "table-cols-wrap";
    colsWrap.append(colsBtn, this.colsMenu);
    bar.append(colsWrap, this.clearBtn, this.status);

    this.scroll = document.createElement("div");
    this.scroll.className = "table-scroll";
    this.scroll.tabIndex = 0;
    this.inner = document.createElement("div");
    this.inner.className = "table-inner";
    this.headerRow = document.createElement("div");
    this.headerRow.className = "table-header";
    this.namesRow = document.createElement("div");
    this.namesRow.className = "table-names";
    this.filterRow = document.createElement("div");
    this.filterRow.className = "table-filters";
    this.dropMark = document.createElement("div");
    this.dropMark.className = "table-drop-mark";
    this.dropMark.style.display = "none";
    this.headerRow.append(this.namesRow, this.filterRow, this.dropMark);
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

  /** Visible column indices in display order (what CSV export writes). */
  visibleColumns(): number[] {
    return this.st.order.filter((c) => !this.st.hidden.has(c));
  }

  /** Scroll to and select a native table row (image→row reverse link).
   *  Looks up the row's position in the current sort/filter view via the
   *  backend, so an active sort/filter is preserved. Only falls back to
   *  clearing sort/filters if the row is filtered out of the current view
   *  (there's no other way to make it visible). */
  async revealRow(nativeRow: number): Promise<void> {
    if (nativeRow < 0 || this.columns.length === 0) return;
    let pos = await tableViewPos(this.path, this.hdu, nativeRow);
    if (pos === null) {
      this.st.sort = null;
      this.st.filters.clear();
      this.buildHeader();
      await this.rebuildView();
      if (nativeRow >= this.nrows) return;
      pos = nativeRow;
    }
    this.selection = [[pos, pos]];
    this.anchor = pos;
    this.selCell = null;
    // Center the row in the viewport where possible.
    const target = pos * ROW_H - this.scroll.clientHeight / 2 + ROW_H / 2;
    this.scroll.scrollTop = Math.max(0, target);
    this.updateStatus();
    this.render();
  }

  /** Remove the row selection/highlight. */
  clearHighlight(): void {
    if (this.selection.length === 0) return;
    this.selection = [];
    this.selCell = null;
    this.updateStatus();
    this.render();
  }

  /** Load a table HDU (columns + first window), restoring its saved layout. */
  async load(path: string, hdu: number): Promise<void> {
    this.path = path;
    this.hdu = hdu;
    this.columns = await tableColumns(path, hdu);
    const key = `${path}#${hdu}`;
    let st = this.saved.get(key);
    if (!st || st.widths.length !== this.columns.length) {
      st = {
        order: this.columns.map((c) => c.index),
        hidden: new Set([...(this.pendingHidden.get(key) ?? [])].filter((c) => c < this.columns.length)),
        widths: this.columns.map((c) => columnWidth(c)),
        sort: null,
        filters: new Map(),
      };
      this.pendingHidden.delete(key);
      if (st.hidden.size >= this.columns.length) st.hidden.clear();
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
    this.selection = []; // view order changed → old positions are meaningless
    this.anchor = -1;
    this.selCell = null;
    this.message = "";
    const filters = this.activeFilters();
    this.clearBtn.style.display = filters.length > 0 ? "" : "none";
    let nrows: number;
    try {
      nrows = await tableView(this.path, this.hdu, this.st.sort, filters);
    } catch (err) {
      this.status.textContent = `table error: ${String(err)}`;
      return;
    }
    if (gen !== this.generation) return;
    this.nrows = nrows;
    this.sizer.style.height = `${nrows * ROW_H}px`;
    this.updateStatus();
    this.scroll.scrollTop = 0;
    this.render();
  }

  private updateStatus(): void {
    const parts = [`${this.nrows.toLocaleString()} rows`];
    const nf = this.activeFilters().length;
    if (nf > 0) parts[0] += ` (${nf} filter${nf === 1 ? "" : "s"})`;
    const nh = this.st.hidden.size;
    if (nh > 0) parts.push(`${nh} column${nh === 1 ? "" : "s"} hidden`);
    const ns = countSelected(this.selection);
    if (ns > 1) parts.push(`${ns.toLocaleString()} selected`);
    if (this.message) parts.push(this.message);
    this.status.textContent = parts.join(" · ");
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

  // ---- header: names (sort / reorder / resize) + filter row ----------------

  private totalWidth(): number {
    return this.visibleColumns().reduce((a, c) => a + this.st.widths[c], 0);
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

  private buildHeader(): void {
    this.namesRow.replaceChildren();
    this.filterRow.replaceChildren();
    this.applyWidths();
    for (const ci of this.visibleColumns()) {
      const c = this.columns[ci];
      const w = `${this.st.widths[ci]}px`;
      const numeric = c.kind === "int" || c.kind === "float";

      const cell = document.createElement("div");
      cell.className = "th";
      cell.dataset.col = String(ci);
      cell.style.width = w;
      if (numeric) cell.classList.add("num");
      if (c.sortable) cell.classList.add("sortable");
      const label = document.createElement("span");
      label.className = "th-name";
      label.textContent = c.name;
      cell.append(label);
      if (c.unit) {
        const unit = document.createElement("span");
        unit.className = "th-unit";
        unit.textContent = c.unit;
        cell.append(unit);
      }
      const arrow = document.createElement("span");
      arrow.className = "th-sort";
      if (this.st.sort?.col === ci) arrow.textContent = this.st.sort.desc ? " ▼" : " ▲";
      cell.append(arrow);
      cell.title = [c.name, c.unit ? `[${c.unit}]` : "", c.tform].filter(Boolean).join(" ");
      const grip = document.createElement("div");
      grip.className = "th-resize";
      grip.title = "Drag to resize, double-click to reset";
      cell.append(grip);
      cell.addEventListener("pointerdown", (e) => this.onHeaderPointerDown(e, ci, cell));
      grip.addEventListener("pointerdown", (e) => this.onResizePointerDown(e, ci, cell));
      grip.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        this.setWidth(ci, columnWidth(c));
      });
      this.namesRow.append(cell);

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
    }
    this.updateStatus();
  }

  /** Press on a header: a click sorts, a drag reorders. */
  private onHeaderPointerDown(e: PointerEvent, col: number, cell: HTMLElement): void {
    if (e.button !== 0) return;
    const startX = e.clientX;
    let dragging = false;
    let dropBefore: number | null = null; // display slot to insert before
    cell.setPointerCapture(e.pointerId);
    const vis = this.visibleColumns();

    const move = (ev: PointerEvent): void => {
      if (!dragging && Math.abs(ev.clientX - startX) < DRAG_THRESHOLD) return;
      if (!dragging) {
        dragging = true;
        cell.classList.add("dragging");
      }
      // Header-local x of the pointer → nearest column boundary.
      const x = ev.clientX - this.namesRow.getBoundingClientRect().left;
      let acc = 0;
      let slot = vis.length;
      for (let i = 0; i < vis.length; i++) {
        const w = this.st.widths[vis[i]];
        if (x < acc + w / 2) {
          slot = i;
          break;
        }
        acc += w;
      }
      dropBefore = slot;
      const markX = vis.slice(0, slot).reduce((a, c) => a + this.st.widths[c], 0);
      this.dropMark.style.left = `${markX - 1}px`;
      this.dropMark.style.display = "";
    };
    const up = (): void => {
      cell.removeEventListener("pointermove", move);
      cell.removeEventListener("pointerup", up);
      cell.removeEventListener("pointercancel", up);
      cell.classList.remove("dragging");
      this.dropMark.style.display = "none";
      if (!dragging) {
        if (this.columns[col].sortable) this.cycleSort(col);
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
    const grip = e.currentTarget as HTMLElement;
    grip.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = this.st.widths[col];
    cell.classList.add("resizing");
    const move = (ev: PointerEvent): void => {
      this.setWidth(col, Math.max(MIN_COL_W, Math.round(startW + ev.clientX - startX)));
    };
    const up = (): void => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      cell.classList.remove("resizing");
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  }

  private setWidth(col: number, w: number): void {
    this.st.widths[col] = w;
    const slot = this.visibleColumns().indexOf(col);
    const th = this.namesRow.children[slot] as HTMLElement | undefined;
    const tf = this.filterRow.children[slot] as HTMLElement | undefined;
    if (th) th.style.width = `${w}px`;
    if (tf) tf.style.width = `${w}px`;
    this.applyWidths();
    this.render();
  }

  /** Cycle a column's sort: none → asc → desc → none. */
  private cycleSort(col: number): void {
    const s = this.st.sort;
    if (!s || s.col !== col) this.st.sort = { col, desc: false };
    else if (!s.desc) this.st.sort = { col, desc: true };
    else this.st.sort = null;
    for (const th of this.namesRow.querySelectorAll<HTMLElement>(".th")) {
      const arrow = th.querySelector(".th-sort");
      if (!arrow) continue;
      const c = Number(th.dataset.col);
      arrow.textContent = this.st.sort?.col === c ? (this.st.sort.desc ? " ▼" : " ▲") : "";
    }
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
    const frag = document.createDocumentFragment();
    for (let r = first; r <= last; r++) frag.append(this.rowEl(r, vis));
    this.body.replaceChildren(frag);
  }

  private async fetchChunk(ci: number): Promise<TableCell[][] | null> {
    this.pending.add(ci);
    const gen = this.generation;
    try {
      const page = await tableRows(this.path, this.hdu, ci * CHUNK, CHUNK);
      if (gen !== this.generation) return null;
      this.chunks.set(ci, page.rows);
      this.queueRender();
      return page.rows;
    } catch {
      return null;
    } finally {
      this.pending.delete(ci);
    }
  }

  private rowCells(r: number): TableCell[] | undefined {
    return this.chunks.get(Math.floor(r / CHUNK))?.[r % CHUNK];
  }

  private rowEl(r: number, vis: number[]): HTMLElement {
    const row = document.createElement("div");
    row.className = "table-row";
    row.style.transform = `translateY(${r * ROW_H}px)`;
    if (r % 2 === 1) row.classList.add("odd");
    if (isSelected(this.selection, r)) row.classList.add("selected");
    const cells = this.rowCells(r);
    if (cells) row.classList.add("clickable");
    for (const ci of vis) {
      const c = this.columns[ci];
      const cell = document.createElement("div");
      cell.className = "td";
      cell.style.width = `${this.st.widths[ci]}px`;
      if (c.kind === "int" || c.kind === "float") cell.classList.add("num");
      if (this.selCell && this.selCell.row === r && this.selCell.col === ci) cell.classList.add("cur");
      if (cells) {
        const v = cells[ci];
        if (v === null) cell.classList.add("null");
        else cell.textContent = formatCell(v);
      } else {
        cell.classList.add("loading");
      }
      cell.addEventListener("mousedown", (e) => this.onCellDown(e, r, ci));
      row.append(cell);
    }
    return row;
  }

  private onCellDown(e: MouseEvent, r: number, col: number): void {
    if (e.button !== 0) return;
    e.preventDefault(); // no text selection; keep focus for ⌘C
    this.scroll.focus({ preventScroll: true });
    this.message = "";
    if (e.shiftKey && this.anchor >= 0) {
      this.selection = [[Math.min(this.anchor, r), Math.max(this.anchor, r)]];
      this.selCell = null;
    } else if (e.metaKey || e.ctrlKey) {
      this.selection = toggleRow(this.selection, r);
      this.anchor = r;
      this.selCell = null;
    } else {
      this.selectOne(r, col, true);
      return;
    }
    this.updateStatus();
    this.render();
  }

  /** Select a single row (and cell); optionally fire the locate callback. */
  private selectOne(r: number, col: number | null, activate: boolean): void {
    this.selection = [[r, r]];
    this.anchor = r;
    this.selCell = col === null ? null : { row: r, col };
    this.updateStatus();
    this.render();
    const cells = this.rowCells(r);
    if (activate && cells) this.onRowActivate?.(cells, this.columns);
  }

  private onKey(e: KeyboardEvent): void {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "c") {
      e.preventDefault();
      void this.copySelection(e.shiftKey);
    } else if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      if (this.nrows > 0) {
        this.selection = [[0, this.nrows - 1]];
        this.selCell = null;
        this.updateStatus();
        this.render();
      }
    } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !mod && this.nrows > 0) {
      e.preventDefault();
      const cur = this.anchor >= 0 ? this.anchor : -1;
      const next = Math.max(0, Math.min(this.nrows - 1, cur + (e.key === "ArrowDown" ? 1 : -1)));
      this.selectOne(next, this.selCell?.col ?? null, true);
      // Keep the row in view.
      const y = next * ROW_H;
      const headerH = this.headerRow.offsetHeight;
      if (y < this.scroll.scrollTop) this.scroll.scrollTop = y;
      else if (y + ROW_H > this.scroll.scrollTop + this.scroll.clientHeight - headerH) {
        this.scroll.scrollTop = y + ROW_H - this.scroll.clientHeight + headerH;
      }
    }
  }

  // ---- copy -------------------------------------------------------------------

  private async copySelection(forceRows: boolean): Promise<void> {
    const n = countSelected(this.selection);
    if (n === 0) {
      this.flash("nothing selected");
      return;
    }
    const vis = this.visibleColumns();
    let text: string;
    if (!forceRows && n === 1 && this.selCell) {
      const cells = await this.cellsAt(this.selCell.row);
      text = cells ? copyValue(cells[this.selCell.col]) : "";
    } else {
      if (n > MAX_COPY_ROWS) {
        this.flash(`too many rows to copy (${n.toLocaleString()} > ${MAX_COPY_ROWS.toLocaleString()}) — use Export…`);
        return;
      }
      const lines = [vis.map((c) => this.columns[c].name).join("\t")];
      for (const [lo, hi] of this.selection) {
        for (let r = lo; r <= hi; r++) {
          const cells = await this.cellsAt(r);
          if (!cells) {
            this.flash("copy failed: rows changed");
            return;
          }
          lines.push(vis.map((c) => copyValue(cells[c]).replace(/[\t\n]/g, " ")).join("\t"));
        }
      }
      text = lines.join("\n") + "\n";
    }
    try {
      await writeClipboard(text);
      this.flash(
        !forceRows && n === 1 && this.selCell
          ? `copied ${this.columns[this.selCell.col].name}`
          : `copied ${n.toLocaleString()} row${n === 1 ? "" : "s"}`,
      );
    } catch (err) {
      this.flash(`copy failed: ${String(err)}`);
    }
  }

  /** A view row's cells, fetching (and caching) its chunk if needed. */
  private async cellsAt(r: number): Promise<TableCell[] | undefined> {
    const have = this.rowCells(r);
    if (have) return have;
    const rows = await this.fetchChunk(Math.floor(r / CHUNK));
    return rows?.[r % CHUNK];
  }
}

// ---- helpers ------------------------------------------------------------------

function emptyState(): TableState {
  return { order: [], hidden: new Set(), widths: [], sort: null, filters: new Map() };
}

function isSelected(sel: Ranges, r: number): boolean {
  for (const [lo, hi] of sel) if (r >= lo && r <= hi) return true;
  return false;
}

function countSelected(sel: Ranges): number {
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
  // Merge adjacent ranges.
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
  const base = c.name.length * 8 + 28;
  if (c.kind === "float") return Math.min(180, Math.max(110, base));
  if (c.kind === "int") return Math.min(140, Math.max(80, base));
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
