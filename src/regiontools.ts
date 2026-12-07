// Tool palette: the fixed strip on the left of the panes, shared by every
// image pane (#20, layout redesign). It holds what the pointer does —
// pan · select · lasso · draw (shapes fly out to the right) — and the region
// actions that go with drawing: load .reg, undo, redo, delete. Workspace
// actions (layout, blink, lock, fit, RGB) live in the bottom dock and menus.
//
// Pure DOM; main.ts owns the state and passes intents through the host.

import { iconButton, setIcon, type IconName } from "./icons";
import type { CreatableShape } from "./render/regionlayer";
import type { RegionTool } from "./render/viewer";

export interface RegionToolsHost {
  load(): void;
  setTool(tool: RegionTool, shape: CreatableShape | null): void;
  undo(): void;
  redo(): void;
  deleteSelected(): void;
}

const SHAPES: { shape: CreatableShape; tip: string }[] = [
  { shape: "circle", tip: "Draw circles: drag from the center outwards" },
  { shape: "box", tip: "Draw boxes: drag corner to corner" },
  { shape: "ellipse", tip: "Draw ellipses: drag out the bounding box" },
  { shape: "annulus", tip: "Draw annuli: drag from the center outwards" },
  { shape: "point", tip: "Draw points: click" },
  {
    shape: "polygon",
    tip: "Draw polygons: click to add vertices; close by clicking the first vertex, double-clicking, or Enter",
  },
];

/** Shared behavior of the editing tools, appended to their tooltips. */
const EDIT_TIP =
  "\n\nClick a region to select it; drag its body to move, its handles to resize/rotate. " +
  "Several selected: drag the box corners to scale, the knob to rotate. " +
  "Selected polygon: double-click an edge to add a vertex, a vertex to remove it. " +
  "Shift-drag: add to the selection · ⌥-drag or right-drag: pan · Delete removes · ⌘Z/⌘⇧Z undo/redo.";

export interface RegionToolsState {
  tool: RegionTool;
  shape: CreatableShape;
  /** The focused pane shows an image (tools apply); else they're disabled. */
  enabled: boolean;
  canUndo: boolean;
  canRedo: boolean;
  hasSelection: boolean;
}

export class RegionTools {
  readonly root: HTMLElement;
  private readonly toolBtns = new Map<string, HTMLButtonElement>();
  private readonly drawBtn: HTMLButtonElement;
  private readonly loadBtn: HTMLButtonElement;
  private readonly flyout: HTMLElement;
  private readonly undoBtn: HTMLButtonElement;
  private readonly redoBtn: HTMLButtonElement;
  private readonly deleteBtn: HTMLButtonElement;
  private readonly host: RegionToolsHost;
  private state: RegionToolsState | null = null;

  constructor(host: RegionToolsHost) {
    this.host = host;
    this.root = document.createElement("div");
    this.root.className = "tools";
    this.root.setAttribute("aria-label", "Pointer tools");
    const btn = (name: IconName, tip: string, onClick: () => void): HTMLButtonElement =>
      iconButton(name, tip, onClick, "tool-btn");
    const sep = (): HTMLElement => {
      const d = document.createElement("div");
      d.className = "tool-sep";
      return d;
    };
    const tool = (name: IconName, tip: string, t: RegionTool): HTMLButtonElement => {
      const b = btn(name, tip, () => host.setTool(t, null));
      this.toolBtns.set(name, b);
      return b;
    };

    // What the pointer does.
    const pan = tool("pan", "Pan (default): drag pans, click selects a region or pins the readout. No editing.", "pan");
    const select = tool("select", "Select: drag empty space to select every region it touches." + EDIT_TIP, "select");
    const lasso = tool("lasso", "Lasso: draw a loop to select every region it touches." + EDIT_TIP, "lasso");

    // Draw (+ shape flyout).
    this.drawBtn = btn("circle", "", () => this.onDraw());
    this.drawBtn.classList.add("has-flyout");
    this.flyout = document.createElement("div");
    this.flyout.className = "tool-flyout";
    this.flyout.style.display = "none";
    for (const { shape, tip } of SHAPES) {
      const b = btn(shape, tip, () => {
        this.closeFlyout();
        host.setTool("draw", shape);
      });
      this.toolBtns.set(shape, b);
      this.flyout.append(b);
    }
    const drawWrap = document.createElement("div");
    drawWrap.className = "tool-draw";
    drawWrap.append(this.drawBtn, this.flyout);
    document.addEventListener("pointerdown", (e) => {
      if (this.flyout.style.display !== "none" && !drawWrap.contains(e.target as Node)) this.closeFlyout();
    });

    // Region actions.
    this.loadBtn = btn("load", "Load DS9 region files (.reg) as new layers on the focused image", () => host.load());
    this.undoBtn = btn("undo", "Undo region edit (⌘Z)", () => host.undo());
    this.redoBtn = btn("redo", "Redo region edit (⌘⇧Z)", () => host.redo());
    this.deleteBtn = btn("delete", "Delete the selected region(s) (Delete)", () => host.deleteSelected());

    this.root.append(pan, select, lasso, drawWrap, sep(), this.loadBtn, sep(), this.undoBtn, this.redoBtn, this.deleteBtn);
  }

  /** Draw button toggles drawing: off → draw with the last shape and open
   *  the shape flyout; on → back to Pan. */
  private onDraw(): void {
    if (this.state?.tool === "draw") {
      this.closeFlyout();
      this.host.setTool("pan", null);
      return;
    }
    this.host.setTool("draw", this.state?.shape ?? "circle");
    this.flyout.style.display = "";
  }

  private closeFlyout(): void {
    this.flyout.style.display = "none";
  }

  /** Reflect the current tool + undo/selection state. */
  sync(state: RegionToolsState): void {
    this.state = state;
    const key = state.tool === "draw" ? state.shape : state.tool;
    for (const [k, b] of this.toolBtns) {
      b.classList.toggle("on", k === key);
      b.disabled = !state.enabled;
    }
    // The Draw button wears the current shape's icon.
    setIcon(this.drawBtn, state.shape);
    this.drawBtn.classList.toggle("on", state.tool === "draw");
    this.drawBtn.disabled = !state.enabled;
    const drawTip =
      state.tool === "draw"
        ? `Drawing ${state.shape}s: click to stop (back to Pan). Pick another shape from the strip.` + EDIT_TIP
        : `Draw regions (last shape: ${state.shape}); opens the shape strip.` + EDIT_TIP;
    this.drawBtn.title = drawTip;
    this.drawBtn.setAttribute("aria-label", `Draw ${state.shape}s`);
    this.loadBtn.disabled = !state.enabled;
    this.undoBtn.disabled = !state.enabled || !state.canUndo;
    this.redoBtn.disabled = !state.enabled || !state.canRedo;
    this.deleteBtn.disabled = !state.enabled || !state.hasSelection;
    if (!state.enabled) this.closeFlyout();
  }
}
