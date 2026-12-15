// Frame tabs (layout redesign): one tab per open file or derived product
// (RGB composite, crossmatch result), across the top of the panes or down the
// left (a preference). A tab shows its kind, name, the extension it's on, and
// which panes show it.
//
// Clicking a tab shows that frame in the focused pane; its + opens it in a new
// pane. A file's extensions (HDUs) are one hover away: a popover under a top
// tab (clicking the active tab toggles it), or a list under the active left
// tab. Each extension row shows it in the focused pane, opens its header, or
// (+) opens it in a new pane. Tabs reorder by dragging.
//
// Pure DOM; main.ts owns frames and panes and answers through the host.

import { icon, iconButton, type IconName } from "./icons";

export type Part = "data" | "header";

export interface TabItem<F> {
  frame: F;
  name: string;
  /** Tooltip: full path, size, HDUs, open time. */
  tip: string;
  icon: IconName;
  /** The extension the frame is on, e.g. "SCI" or "header · SCI"; "" for
   *  none shown (a composite's icon already says what it is). */
  ext: string;
  /** 1-based numbers of the panes showing this frame (when there are several). */
  panes: number[];
  /** Some pane shows this frame. Its + (a new pane) only appears when none
   *  does: a frame shows in one pane at most, so + would only refocus it. */
  inPane: boolean;
  /** Shown in the focused pane. */
  active: boolean;
  /** A band frame listed under its expanded composite. */
  nested: boolean;
  /** Composite: whether its band frames are listed under it. */
  expanded: boolean | null;
  closeTip: string;
}

export interface ExtRow {
  hdu: number;
  label: string;
  detail: string;
  icon: IconName;
  /** Has data to show (image or table); otherwise only its header opens. */
  hasData: boolean;
  /** Its header can be shown (composites have none of their own). */
  hasHeader: boolean;
  /** What of it the focused pane shows. */
  shown: Part | null;
}

export interface FrameTabsHost<F> {
  items(): TabItem<F>[];
  exts(f: F): ExtRow[];
  /** 1-based number of the focused pane (for the popover hint). */
  focusedPane(): number;
  activate(f: F): void;
  openNew(f: F): void;
  close(f: F): void;
  toggleExpand(f: F): void;
  /** Move `f` next to `target`; false if they can't be reordered together. */
  canReorder(f: F, target: F): boolean;
  reorder(f: F, target: F, after: boolean): void;
  showExt(f: F, hdu: number, part: Part): void;
  openExtNew(f: F, hdu: number, part: Part): void;
  openAll(f: F): void;
  newRgb(): void;
  newXmatch(): void;
  /** A tab is dragged out of the strip to (x, y): mark the pane drop zone
   *  there; false if there's no pane under the pointer. */
  dragOver(f: F, x: number, y: number): boolean;
  /** Dropped out of the strip at (x, y). */
  drop(f: F, x: number, y: number): void;
  /** The drag ended (clear any drop marks). */
  dragEnd(): void;
}

/** Hover delay before a tab's extension popover opens, and grace period
 *  before it closes once the pointer leaves. */
const SHOW_MS = 280;
const HIDE_MS = 220;
const DRAG_PX = 4;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

export class FrameTabs<F> {
  private readonly top: HTMLElement;
  private readonly left: HTMLElement;
  /** The tabs scroll inside these; the RGB / crossmatch buttons stay put
   *  beside (top) or below (left) them. */
  private readonly topScroll = el("div", "ftab-scroll htab-scroll");
  private readonly leftScroll = el("div", "ftab-scroll vtab-scroll");
  private readonly topTail = el("div", "ftab-tail");
  private readonly leftFoot = el("div", "vtabs-foot");
  /** Last active frame, to scroll its tab into view when it changes. */
  private lastActive: F | null = null;
  private readonly host: FrameTabsHost<F>;
  private readonly pop: HTMLElement;
  private orientation: "top" | "left" = "top";
  private popFor: F | null = null;
  private showTimer: number | undefined;
  private hideTimer: number | undefined;
  private dragging = false;
  /** Tab element → its frame, rebuilt on every render. */
  private readonly tabFrames = new Map<HTMLElement, F>();

  constructor(top: HTMLElement, left: HTMLElement, host: FrameTabsHost<F>) {
    this.top = top;
    this.left = left;
    this.host = host;
    top.replaceChildren(this.topScroll, this.topTail);
    left.replaceChildren(this.leftScroll, this.leftFoot);
    this.pop = el("div", "ext-pop");
    this.pop.style.display = "none";
    this.pop.addEventListener("pointerenter", () => clearTimeout(this.hideTimer));
    this.pop.addEventListener("pointerleave", () => this.scheduleHide());
    document.body.append(this.pop);
    document.addEventListener("pointerdown", (e) => {
      const t = e.target as Node;
      if (this.pop.contains(t)) return;
      if (t instanceof Element && t.closest(".ftab")) return;
      this.hidePopover();
    });
    window.addEventListener("blur", () => this.hidePopover());
  }

  setOrientation(o: "top" | "left"): void {
    this.orientation = o;
    this.top.style.display = o === "top" ? "" : "none";
    this.left.style.display = o === "left" ? "" : "none";
    this.hidePopover();
    this.render();
  }

  render(): void {
    const items = this.host.items();
    this.tabFrames.clear();
    const derive = [
      iconButton("rgb", "New RGB composite from open image frames…", () => this.host.newRgb(), "sm"),
      iconButton("xmatch", "New crossmatch of two open tables…", () => this.host.newXmatch(), "sm"),
    ];
    const top = this.orientation === "top";
    const tabs = items.map((it) => (top ? this.topTab(it) : this.leftTab(it)));
    (top ? this.topScroll : this.leftScroll).replaceChildren(...tabs);
    (top ? this.topTail : this.leftFoot).replaceChildren(...derive);
    this.top.classList.toggle("empty", items.length === 0);
    // Bring the active tab into view when it changes (a pane focused, a
    // file opened), not on every render, so a manual scroll stays put.
    const act = items.find((i) => i.active && !i.nested)?.frame ?? null;
    if (act !== this.lastActive) {
      this.lastActive = act;
      const node = act !== null ? [...this.tabFrames].find(([, f]) => f === act)?.[0] : undefined;
      node?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    // An open popover follows the state it describes (or closes if its
    // frame is gone).
    if (this.popFor !== null) {
      const it = items.find((i) => i.frame === this.popFor);
      const anchor = it ? [...this.tabFrames].find(([, f]) => f === it.frame)?.[0] : undefined;
      if (it && anchor) this.showPopover(it.frame, anchor);
      else this.hidePopover();
    }
  }

  hidePopover(): void {
    clearTimeout(this.showTimer);
    clearTimeout(this.hideTimer);
    this.pop.style.display = "none";
    this.popFor = null;
  }

  // ---- tabs -------------------------------------------------------------------

  private badges(it: TabItem<F>): HTMLElement[] {
    return it.panes.map((n) => {
      const b = el("span", "pchip", String(n));
      b.title = `Shown in pane ${n}`;
      return b;
    });
  }

  /** The clickable/draggable part of a tab (name, ext, badges). */
  private tabMain(it: TabItem<F>, inner: HTMLElement[]): HTMLElement {
    const main = el("div", "ftab-main");
    main.tabIndex = 0;
    main.setAttribute("role", "tab");
    main.setAttribute("aria-selected", String(it.active));
    main.title = it.tip + (it.active && this.orientation === "top" ? "\n\nClick again for its extensions." : "");
    main.append(icon(it.icon, 15), ...inner, ...this.badges(it));
    main.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.onTabClick(it, main.closest<HTMLElement>(".ftab") ?? main);
      }
    });
    return main;
  }

  /** A composite's expand chevron (or nothing), and the + / × buttons. The
   *  buttons float over the end of the tab on hover (.ftab-btns), so the
   *  name can use their space the rest of the time. */
  private tabButtons(it: TabItem<F>): { exp: HTMLElement[]; tail: HTMLElement[] } {
    const exp =
      it.expanded === null
        ? []
        : [
            iconButton(it.expanded ? "chevDown" : "chevRight", it.expanded ? "Hide the band frames" : "Show the band frames", (e) => {
              e.stopPropagation();
              this.host.toggleExpand(it.frame);
            }, "sm ftab-exp", 14),
          ];
    const plus = it.inPane
      ? []
      : [
          iconButton("plus", `Open ${it.name}${it.ext ? ` (${it.ext})` : ""} in a new pane`, (e) => {
            e.stopPropagation();
            this.hidePopover();
            this.host.openNew(it.frame);
          }, "sm ftab-plus", 14),
        ];
    const btns = el("div", "ftab-btns");
    btns.append(
      ...plus,
      iconButton("close", it.closeTip, (e) => {
        e.stopPropagation();
        this.hidePopover();
        this.host.close(it.frame);
      }, "sm ftab-close", 14),
    );
    return { exp, tail: [btns] };
  }

  private topTab(it: TabItem<F>): HTMLElement {
    const tab = el("div", "ftab htab");
    tab.classList.toggle("active", it.active);
    tab.classList.toggle("nested", it.nested);
    const inner = [el("span", "ftab-name", it.name)];
    if (it.ext) inner.push(el("span", "ftab-ext", it.ext));
    const { exp, tail } = this.tabButtons(it);
    tab.append(...exp, this.tabMain(it, inner), ...tail);
    this.bindTab(tab, it);
    return tab;
  }

  private leftTab(it: TabItem<F>): HTMLElement {
    const tab = el("div", "ftab vtab");
    tab.classList.toggle("active", it.active);
    tab.classList.toggle("nested", it.nested);
    const row = el("div", "vtab-row");
    const txt = el("span", "vtab-txt");
    txt.append(el("span", "ftab-name", it.name));
    if (!it.active && it.ext) txt.append(el("span", "ftab-ext", it.ext));
    const { exp, tail } = this.tabButtons(it);
    row.append(...exp, this.tabMain(it, [txt]), ...tail);
    tab.append(row);
    if (it.active) {
      const list = el("div", "vtab-exts");
      list.append(this.extHead(it.frame), ...this.extRows(it.frame));
      tab.append(list);
    }
    this.bindTab(tab, it);
    return tab;
  }

  private onTabClick(it: TabItem<F>, tab: HTMLElement): void {
    if (it.active && this.orientation === "top") {
      if (this.popFor === it.frame) this.hidePopover();
      else this.showPopover(it.frame, tab);
      return;
    }
    this.hidePopover();
    this.host.activate(it.frame);
  }

  /** Click (activate), drag along the strip (reorder) or out onto a pane
   *  (show it there, or in a new pane at the pane's right edge), hover
   *  (extension popover). Pointer events, not HTML5 DnD (unreliable in
   *  WKWebView). */
  private bindTab(tab: HTMLElement, it: TabItem<F>): void {
    this.tabFrames.set(tab, it.frame);
    const vertical = this.orientation === "left";
    tab.addEventListener("pointerenter", () => {
      if (this.dragging) return;
      // A left tab that's active already lists its extensions inline.
      if (vertical && it.active) return;
      clearTimeout(this.hideTimer);
      if (this.popFor === it.frame) return;
      clearTimeout(this.showTimer);
      this.showTimer = window.setTimeout(() => this.showPopover(it.frame, tab), SHOW_MS);
    });
    tab.addEventListener("pointerleave", () => {
      clearTimeout(this.showTimer);
      if (this.popFor !== null) this.scheduleHide();
    });
    // WebKit starts a text selection from a press even on user-select:none
    // and extends it over whatever the drag crosses (tabs, pane heads).
    tab.addEventListener("mousedown", (e) => e.preventDefault());
    tab.addEventListener("pointerdown", (e) => {
      const t = e.target as HTMLElement;
      if (e.button !== 0 || t.closest("button") || t.closest(".vtab-exts")) return;
      const x0 = e.clientX;
      const y0 = e.clientY;
      let moved = false;
      /** A copy of the tab that follows the pointer while dragging. */
      let ghost: HTMLElement | null = null;
      let drop: { tab: HTMLElement; after: boolean } | null = null;
      /** Over a pane, out of the strip. */
      let onPane = false;
      const siblings = [...this.tabFrames.entries()]
        .filter(([c, f]) => c !== tab && this.host.canReorder(it.frame, f))
        .map(([c]) => c);
      tab.setPointerCapture(e.pointerId);
      const clearMarks = (): void => {
        for (const c of siblings) c.classList.remove("drop-before", "drop-after");
      };
      const onMove = (ev: PointerEvent): void => {
        const pos = vertical ? ev.clientY : ev.clientX;
        if (!moved) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_PX) return;
          moved = true;
          this.dragging = true;
          this.hidePopover();
          tab.classList.add("dragging");
          document.body.classList.add("dragging-tab");
          window.getSelection()?.removeAllRanges();
          ghost = el("div", "ftab-ghost");
          ghost.append(icon(it.icon, 15), el("span", "ftab-name", it.name));
          if (it.ext) ghost.append(el("span", "ftab-ext", it.ext));
          document.body.append(ghost);
        }
        if (ghost) ghost.style.transform = `translate(${ev.clientX + 14}px, ${ev.clientY + 12}px)`;
        const strip = vertical ? this.left : this.top;
        const scroller = vertical ? this.leftScroll : this.topScroll;
        const br = strip.getBoundingClientRect();
        const inStrip = ev.clientX >= br.left && ev.clientX <= br.right && ev.clientY >= br.top && ev.clientY <= br.bottom;
        clearMarks();
        drop = null;
        onPane = !inStrip && this.host.dragOver(it.frame, ev.clientX, ev.clientY);
        if (!inStrip) return;
        this.host.dragEnd();
        const sr = scroller.getBoundingClientRect();
        if (vertical) {
          if (ev.clientY < sr.top + 30) scroller.scrollTop -= 12;
          else if (ev.clientY > sr.bottom - 30) scroller.scrollTop += 12;
        } else if (ev.clientX < sr.left + 30) scroller.scrollLeft -= 12;
        else if (ev.clientX > sr.right - 30) scroller.scrollLeft += 12;
        let best = Infinity;
        for (const c of siblings) {
          const r = c.getBoundingClientRect();
          const mid = vertical ? (r.top + r.bottom) / 2 : (r.left + r.right) / 2;
          const d = Math.abs(pos - mid);
          if (d < best) {
            best = d;
            drop = { tab: c, after: pos > mid };
          }
        }
        if (drop) drop.tab.classList.add(drop.after ? "drop-after" : "drop-before");
      };
      const onEnd = (ev: PointerEvent): void => {
        tab.removeEventListener("pointermove", onMove);
        tab.removeEventListener("pointerup", onEnd);
        tab.removeEventListener("pointercancel", onEnd);
        if (tab.hasPointerCapture(ev.pointerId)) tab.releasePointerCapture(ev.pointerId);
        tab.classList.remove("dragging");
        document.body.classList.remove("dragging-tab");
        ghost?.remove();
        clearMarks();
        this.dragging = false;
        if (!moved) {
          if (ev.type === "pointerup") this.onTabClick(it, tab);
          return;
        }
        if (onPane && ev.type === "pointerup") this.host.drop(it.frame, ev.clientX, ev.clientY);
        this.host.dragEnd();
        if (onPane) return;
        const target = drop ? this.tabFrames.get(drop.tab) : undefined;
        if (target !== undefined && drop) this.host.reorder(it.frame, target, drop.after);
      };
      tab.addEventListener("pointermove", onMove);
      tab.addEventListener("pointerup", onEnd);
      tab.addEventListener("pointercancel", onEnd);
    });
  }

  // ---- extensions -------------------------------------------------------------

  private extHead(f: F): HTMLElement {
    const head = el("div", "ext-head");
    head.append(
      el("span", "ext-head-label", "Extensions"),
      iconButton("openall", "Open every extension of this file as panes", () => {
        this.hidePopover();
        this.host.openAll(f);
      }, "sm", 15),
    );
    return head;
  }

  private extRows(f: F): HTMLElement[] {
    return this.host.exts(f).map((x) => {
      const row = el("div", "xrow");
      row.classList.toggle("sel", x.shown === "data");
      const main = el("button", "xmain");
      main.disabled = !x.hasData;
      main.title = x.hasData ? `Show ${x.label} in the focused pane` : `${x.label} has no data; open its header`;
      main.append(icon(x.icon, 16), el("span", "xlab", x.label), el("span", "xdetail", x.detail));
      main.addEventListener("click", () => {
        this.hidePopover();
        this.host.showExt(f, x.hdu, "data");
      });
      main.addEventListener("mousedown", (e) => e.preventDefault());
      row.append(main);
      if (x.hasHeader) {
        row.append(
          iconButton("header", `Show the ${x.label} header in the focused pane`, () => {
            this.hidePopover();
            this.host.showExt(f, x.hdu, "header");
          }, "sm" + (x.shown === "header" ? " on" : ""), 15),
        );
      } else {
        row.append(el("span", "ib-space"));
      }
      const part: Part = x.hasData ? "data" : "header";
      row.append(
        iconButton("plus", `Open ${x.label}${x.hasData ? "" : " header"} in a new pane`, () => {
          this.hidePopover();
          this.host.openExtNew(f, x.hdu, part);
        }, "sm xplus", 15),
      );
      return row;
    });
  }

  private showPopover(f: F, anchor: HTMLElement): void {
    clearTimeout(this.showTimer);
    clearTimeout(this.hideTimer);
    const name = [...this.tabFrames.entries()].find(([, x]) => x === f)?.[0].querySelector(".ftab-name")?.textContent ?? "";
    const head = this.extHead(f);
    const label = head.querySelector(".ext-head-label");
    if (label) label.textContent = name;
    const hint = el("div", "ext-hint", `Click: show in pane ${this.host.focusedPane()} · +: new pane`);
    this.pop.replaceChildren(head, ...this.extRows(f), hint);
    this.pop.style.display = "";
    this.popFor = f;
    const r = anchor.getBoundingClientRect();
    const vertical = this.orientation === "left";
    const w = this.pop.offsetWidth;
    const h = this.pop.offsetHeight;
    const left = Math.max(4, Math.min(vertical ? r.right + 2 : r.left, window.innerWidth - w - 4));
    const top = Math.max(4, Math.min(vertical ? r.top : r.bottom, window.innerHeight - h - 4));
    this.pop.style.left = `${left}px`;
    this.pop.style.top = `${top}px`;
    this.pop.classList.toggle("from-top", !vertical);
  }

  private scheduleHide(): void {
    clearTimeout(this.showTimer);
    clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => this.hidePopover(), HIDE_MS);
  }
}
