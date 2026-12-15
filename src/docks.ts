// Inspector docks (layout redesign): the panels that inspect the focused pane
// — Display, Regions, Selected region, Positions, … — live in a right dock
// and, if the user drags any there, a left dock. Each panel shows only when
// it applies to the focused pane's kind (image / composite / table / header).
//
// Panels move by their header: drag to reorder within a dock or to dock on
// the other side; the chevron collapses one. Window ▸ lists every panel
// (show/hide) and Reset Panel Layout restores the default. The layout is
// remembered per machine.
//
// Panel content is a persistent element owned by main.ts; the docks only
// move it around, so controls keep their ids, listeners and state.

import { icon, iconButton, setIcon } from "./icons";

export interface PanelDef<C> {
  id: string;
  title: string;
  /** Persistent content (moved between docks, never rebuilt here). */
  body: HTMLElement;
  /** Whether the panel applies to the focused pane (`ctx`). */
  applies(ctx: C): boolean;
  /** Controls shown in the header, before the chevron. */
  actions?: HTMLElement;
}

interface Layout {
  L: string[];
  R: string[];
  collapsed: string[];
  hidden: string[];
}

type Side = "L" | "R";

const STORE = "voyager.panels";
/** Pointer travel (px) before a press on a panel header becomes a drag. */
const DRAG_PX = 4;

interface PanelEl {
  root: HTMLElement;
  chev: HTMLButtonElement;
}

export class Docks<C> {
  private readonly defs: PanelDef<C>[];
  private readonly docks: Record<Side, HTMLElement>;
  private readonly els = new Map<string, PanelEl>();
  private readonly defaultLayout: Layout;
  private layout: Layout;
  private ctx: C | null = null;
  /** Extra content pinned to the top of the right dock (context line). */
  private readonly rightHead: HTMLElement | null;
  private readonly emptyHint: (ctx: C | null, side: Side) => string;
  private readonly onChange: () => void;

  constructor(opts: {
    left: HTMLElement;
    right: HTMLElement;
    defs: PanelDef<C>[];
    rightHead?: HTMLElement;
    /** Text for a dock with no applicable panel. */
    emptyHint: (ctx: C | null, side: Side) => string;
    /** Called after the layout or visibility changes (refresh menus, load
     *  data a newly shown panel needs). */
    onChange: () => void;
  }) {
    this.defs = opts.defs;
    this.docks = { L: opts.left, R: opts.right };
    this.rightHead = opts.rightHead ?? null;
    this.emptyHint = opts.emptyHint;
    this.onChange = opts.onChange;
    this.defaultLayout = { L: [], R: this.defs.map((d) => d.id), collapsed: [], hidden: [] };
    this.layout = this.load();
    for (const d of this.defs) this.els.set(d.id, this.build(d));
  }

  /** Lay out the panels that apply to `ctx` (the focused pane). */
  render(ctx: C | null): void {
    this.ctx = ctx;
    for (const side of ["L", "R"] as const) {
      const dock = this.docks[side];
      const kids: HTMLElement[] = [];
      if (side === "R" && this.rightHead) kids.push(this.rightHead);
      const shown = this.layout[side].filter((id) => this.applies(id));
      for (const id of shown) {
        const pe = this.els.get(id);
        if (!pe) continue;
        const collapsed = this.layout.collapsed.includes(id);
        pe.root.classList.toggle("collapsed", collapsed);
        setIcon(pe.chev, collapsed ? "chevRight" : "chevDown", 14);
        pe.chev.title = collapsed ? "Expand" : "Collapse";
        kids.push(pe.root);
      }
      if (shown.length === 0 && (side === "R" || this.layout.L.length > 0)) {
        const hint = document.createElement("div");
        hint.className = "dock-empty";
        hint.textContent = this.emptyHint(ctx, side);
        kids.push(hint);
      }
      dock.replaceChildren(...kids);
      dock.classList.toggle("has-panels", side === "R" || this.layout.L.length > 0);
    }
  }

  /** The panel is on screen and expanded (worth filling with data). */
  isShown(id: string): boolean {
    return this.applies(id) && !this.layout.collapsed.includes(id);
  }

  isHidden(id: string): boolean {
    return this.layout.hidden.includes(id);
  }

  setHidden(id: string, hidden: boolean): void {
    this.layout.hidden = this.layout.hidden.filter((x) => x !== id);
    if (hidden) this.layout.hidden.push(id);
    this.commit();
  }

  /** Every panel (for the Window menu). */
  panels(): { id: string; title: string; hidden: boolean }[] {
    return this.defs.map((d) => ({ id: d.id, title: d.title, hidden: this.isHidden(d.id) }));
  }

  reset(): void {
    this.layout = structuredClone(this.defaultLayout);
    this.commit();
  }

  // ---- internals ------------------------------------------------------------

  private applies(id: string): boolean {
    if (this.ctx === null || this.layout.hidden.includes(id)) return false;
    return this.defs.find((d) => d.id === id)?.applies(this.ctx) ?? false;
  }

  private commit(): void {
    try {
      localStorage.setItem(STORE, JSON.stringify(this.layout));
    } catch {
      // per-machine convenience only
    }
    this.render(this.ctx);
    this.onChange();
  }

  private load(): Layout {
    const ids = this.defs.map((d) => d.id);
    let raw: unknown = null;
    try {
      raw = JSON.parse(localStorage.getItem(STORE) ?? "null");
    } catch {
      raw = null;
    }
    const strs = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && ids.includes(x)) : [];
    if (!raw || typeof raw !== "object") return structuredClone(this.defaultLayout);
    const r = raw as Record<string, unknown>;
    const L = strs(r.L);
    const R = strs(r.R).filter((id) => !L.includes(id));
    // Panels added since the layout was saved join the right dock in their
    // default place.
    for (const id of ids) {
      if (L.includes(id) || R.includes(id)) continue;
      const after = ids.slice(0, ids.indexOf(id)).reverse().find((x) => R.includes(x));
      R.splice(after ? R.indexOf(after) + 1 : 0, 0, id);
    }
    return { L, R, collapsed: strs(r.collapsed), hidden: strs(r.hidden) };
  }

  private build(d: PanelDef<C>): PanelEl {
    const root = document.createElement("section");
    root.className = "panel";
    root.dataset.panel = d.id;
    const head = document.createElement("div");
    head.className = "panel-head";
    head.title = "Drag to move this panel; dock it on either side";
    const grip = document.createElement("span");
    grip.className = "panel-grip";
    grip.append(icon("grip", 14));
    const title = document.createElement("span");
    title.className = "panel-title";
    title.textContent = d.title;
    const chev = iconButton("chevDown", "Collapse", () => {
      const c = this.layout.collapsed;
      this.layout.collapsed = c.includes(d.id) ? c.filter((x) => x !== d.id) : [...c, d.id];
      this.commit();
    }, "xs", 14);
    head.append(grip, title);
    if (d.actions) head.append(d.actions);
    head.append(chev);
    const body = document.createElement("div");
    body.className = "panel-body";
    body.append(d.body);
    root.append(head, body);
    this.bindDrag(head, root, d.id);
    return { root, chev };
  }

  /** Pointer-driven drag (HTML5 DnD is unreliable in WKWebView). */
  private bindDrag(head: HTMLElement, root: HTMLElement, id: string): void {
    // No text selection from a press on the header (WebKit extends one over
    // whatever the drag crosses, even from a user-select:none element).
    head.addEventListener("mousedown", (e) => e.preventDefault());
    head.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
      const x0 = e.clientX;
      const y0 = e.clientY;
      let dragging = false;
      let target: { side: Side; before: string | null } | null = null;
      const line = document.createElement("div");
      line.className = "panel-drop";
      head.setPointerCapture(e.pointerId);

      const sideAt = (x: number, y: number): Side | null => {
        for (const side of ["L", "R"] as const) {
          const r = this.docks[side].getBoundingClientRect();
          // An empty left dock is a thin drop strip while dragging; give it
          // some slack so it's easy to hit.
          const slack = side === "L" && r.width < 80 ? 60 : 0;
          if (x >= r.left - slack && x <= r.right + slack && y >= r.top && y <= r.bottom) return side;
        }
        return null;
      };
      const onMove = (ev: PointerEvent): void => {
        if (!dragging) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_PX) return;
          dragging = true;
          root.classList.add("dragging");
          document.body.classList.add("dragging-panel");
          window.getSelection()?.removeAllRanges();
        }
        const side = sideAt(ev.clientX, ev.clientY);
        line.remove();
        target = null;
        if (!side) return;
        const dock = this.docks[side];
        const secs = [...dock.querySelectorAll<HTMLElement>(":scope > .panel")].filter((s) => s !== root);
        const before = secs.find((s) => {
          const r = s.getBoundingClientRect();
          return ev.clientY < r.top + r.height / 2;
        });
        if (before) dock.insertBefore(line, before);
        else dock.append(line);
        target = { side, before: before?.dataset.panel ?? null };
      };
      const onEnd = (ev: PointerEvent): void => {
        head.removeEventListener("pointermove", onMove);
        head.removeEventListener("pointerup", onEnd);
        head.removeEventListener("pointercancel", onEnd);
        if (head.hasPointerCapture(ev.pointerId)) head.releasePointerCapture(ev.pointerId);
        line.remove();
        root.classList.remove("dragging");
        document.body.classList.remove("dragging-panel");
        if (!dragging || !target) return;
        const { side, before } = target;
        this.layout.L = this.layout.L.filter((x) => x !== id);
        this.layout.R = this.layout.R.filter((x) => x !== id);
        const list = this.layout[side];
        const at = before ? list.indexOf(before) : -1;
        if (at >= 0) list.splice(at, 0, id);
        else list.push(id);
        this.commit();
      };
      head.addEventListener("pointermove", onMove);
      head.addEventListener("pointerup", onEnd);
      head.addEventListener("pointercancel", onEnd);
    });
  }
}
