// Region layer manager (issue #18): several DS9 region files on one image.
// The inspector's Regions panel lists the focused image's layers — each a
// loaded .reg file or an "untitled" layer drawn from scratch — with
// visibility, active (draw-into) marker, color, copy, save and close.
//
// State lives on the image view (main.ts owns it); this module renders the
// panel and reports user intents through a host interface.

import { iconButton } from "./icons";

/** One region layer of a frame. Regions themselves live in the frame's
 *  Viewer, tagged with `layer = id`. */
export interface RegionLayer {
  id: number;
  /** File name, or "untitled N". */
  name: string;
  /** Source/last-saved .reg path; null = drawn in Voyager, never saved. */
  path: string | null;
  visible: boolean;
  /** Parser warnings from the last load (unsupported shapes etc.). */
  warnings: string[];
}

let nextLayerId = 1;

export function newLayer(name: string, path: string | null): RegionLayer {
  return { id: nextLayerId++, name, path, visible: true, warnings: [] };
}

export interface RegionPanelHost {
  /** Region count per layer id (from the viewer). */
  counts(): Map<number, number>;
  /** Each layer's region color (shared, or the first one + `mixed`). */
  colors(): Map<number, { color: string; mixed: boolean }>;
  toggleVisible(id: number): void;
  setActive(id: number): void;
  /** Recolor every region of a layer (one undo step per picker session,
   *  identified by `session`). */
  setColor(id: number, color: string, session: number): void;
  save(id: number): void;
  /** Other open image frames a layer can be copied onto. */
  copyTargets(): { key: number; name: string }[];
  /** Copy a layer onto those frames (sky-matched when both have a WCS). */
  copyTo(id: number, targets: number[]): void;
  close(id: number): void;
  load(): void;
  newLayer(): void;
  showAll(visible: boolean): void;
}

/** Any CSS color (DS9 names like "green", "cyan") → #rrggbb for <input type=color>. */
export function toHex(color: string | null): string {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return "#00ff00";
  ctx.fillStyle = "#00ff00";
  ctx.fillStyle = color ?? "#00ff00";
  const v = ctx.fillStyle;
  return v.startsWith("#") ? v : "#00ff00";
}

let pickerSession = 0;
/** A new id each time a color picker is opened/committed, so one drag through
 *  the picker coalesces into one undo step. */
export function nextPickerSession(): number {
  return ++pickerSession;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

/** Render the layer list into `root` (the panel's body). */
export function renderRegionLayers(
  root: HTMLElement,
  layers: readonly RegionLayer[],
  active: number | null,
  host: RegionPanelHost,
): void {
  root.replaceChildren();
  const counts = host.counts();
  const colors = host.colors();
  if (layers.length === 0) {
    root.append(el("div", "rl-empty", "No region layers. Load a .reg file, or draw with the Draw tool."));
  }
  for (const l of layers) {
    const row = el("div", "rl-row");
    if (!l.visible) row.classList.add("off");
    if (l.id === active) row.classList.add("active");

    const vis = iconButton(l.visible ? "eye" : "eyeOff", l.visible ? "Hide this layer" : "Show this layer", () =>
      host.toggleVisible(l.id), "sm" + (l.visible ? "" : " off"), 15);

    const act = el("input");
    act.type = "radio";
    act.name = "rl-active";
    act.checked = l.id === active;
    act.title = "Active layer: new regions you draw go here";
    act.addEventListener("change", () => host.setActive(l.id));

    const name = el("span", "rl-name");
    name.append(el("span", "rl-name-text", l.name), el("span", "rl-count", ` ${counts.get(l.id) ?? 0}`));
    name.title =
      (l.path ?? "drawn in Voyager — not saved yet") +
      (l.warnings.length > 0 ? `\n\n${l.warnings.length} warning(s):\n${l.warnings.slice(0, 8).join("\n")}` : "");
    if (l.warnings.length > 0) name.append(el("span", "rl-warn", " ⚠"));

    const color = el("input", "rl-color");
    color.type = "color";
    const lc = colors.get(l.id);
    color.value = toHex(lc?.color ?? "#00ff00");
    color.classList.toggle("mixed", lc?.mixed ?? false);
    color.disabled = !lc;
    color.title = lc?.mixed
      ? "Regions have mixed colors — pick one to recolor the whole layer (⌘Z undoes)"
      : "Recolor every region in this layer (⌘Z undoes)";
    let session = nextPickerSession();
    color.addEventListener("click", () => {
      session = nextPickerSession();
    });
    color.addEventListener("input", () => {
      color.classList.remove("mixed");
      host.setColor(l.id, color.value, session);
    });
    color.addEventListener("change", () => {
      host.setColor(l.id, color.value, session);
      session = nextPickerSession();
    });

    const copy = iconButton("copy", "Copy this layer onto other open images (matched on the sky when both have a WCS)", (e) => {
      e.stopPropagation();
      openCopyMenu(copy, l.id, host);
    }, "sm", 15);
    const save = iconButton("save", "Save this layer as a .reg file (coordinates from “save as” below)", () => host.save(l.id), "sm", 15);
    const close = iconButton("close", "Remove this layer (unsaved edits are lost)", () => host.close(l.id), "sm", 15);

    row.append(vis, act, name, color, copy, save, close);
    root.append(row);
  }
}

/** Small popup under a layer's copy button: one entry per other image, plus
 *  "All images". Closes on pick or outside click. */
function openCopyMenu(anchor: HTMLElement, id: number, host: RegionPanelHost): void {
  document.querySelector(".rl-copy-menu")?.remove();
  const targets = host.copyTargets();
  const menu = el("div", "rl-copy-menu");
  const head = el("div", "rl-copy-head", "Copy layer to");
  menu.append(head);
  if (targets.length === 0) {
    menu.append(el("div", "rl-dim", "no other images open"));
  } else {
    const item = (label: string, keys: number[]): void => {
      const b = el("button", "rl-copy-item", label);
      b.addEventListener("click", () => {
        menu.remove();
        host.copyTo(id, keys);
      });
      menu.append(b);
    };
    for (const t of targets) item(t.name, [t.key]);
    if (targets.length > 1) item(`All ${targets.length} images`, targets.map((t) => t.key));
  }
  document.body.append(menu);
  const a = anchor.getBoundingClientRect();
  menu.style.top = `${a.bottom + 4}px`;
  menu.style.left = `${Math.max(4, Math.min(a.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 4))}px`;
  const close = (e: PointerEvent): void => {
    if (!menu.contains(e.target as Node)) {
      menu.remove();
      document.removeEventListener("pointerdown", close, true);
    }
  };
  setTimeout(() => document.addEventListener("pointerdown", close, true));
}

/** The Regions panel's content: the layer list and a footer of layer
 *  actions; returns the list body (render layers into it) and the
 *  save-frame select. */
export function buildRegionPanel(host: RegionPanelHost): {
  root: HTMLElement;
  body: HTMLElement;
  frameSelect: HTMLSelectElement;
} {
  const root = el("div", "region-panel");
  const body = el("div", "rl-body");
  const foot = el("div", "rl-foot");
  const frameSelect = el("select", "control-select");
  for (const f of ["image", "sky"]) {
    const o = el("option", "", f);
    o.value = f;
    frameSelect.append(o);
  }
  frameSelect.title = "Coordinate frame for saved layers (sky = icrs via the image WCS, image = pixels)";
  foot.append(
    iconButton("load", "Add one or more .reg files as new layers", () => host.load(), "sm", 15),
    iconButton("plus", "New empty layer to draw into", () => host.newLayer(), "sm", 15),
    iconButton("eye", "Show all layers", () => host.showAll(true), "sm", 15),
    iconButton("eyeOff", "Hide all layers", () => host.showAll(false), "sm", 15),
    el("span", "rl-spacer"),
    el("span", "rl-dim", "save as"),
    frameSelect,
  );
  root.append(body, foot);
  return { root, body, frameSelect };
}
