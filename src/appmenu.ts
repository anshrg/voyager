// The native menu bar (layout redesign): every command, with its shortcut,
// in one predictable place — File, Edit, View, Image, Region, Table, Window.
// Built from the frontend with Tauri's menu API so each item calls straight
// into the app, and checkmarks / enabled states follow the app's state
// (`sync`).
//
// Shortcuts: WKWebView offers a key to the page first and only passes it on
// to the menu if the page didn't handle it (preventDefault). So a field or
// panel that owns a key (⌘Z in a text box, ⌘W in Preferences) keeps it, and
// everything else reaches the menu. Bare-letter shortcuts (B, G, [, ]) are
// handled by the page, never as menu accelerators — those would fire while
// typing too.

import { CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu } from "@tauri-apps/api/menu";
import { DISPLAY_PARTS, PART_LABEL, type DisplayPart } from "./displaylock";
import type { RegionTool } from "./render/viewer";

export type PaneLayout = "single" | "side" | "stack" | "grid";
export type Lock = "none" | "wcs" | "pixel";

export interface MenuState {
  layout: PaneLayout;
  tabs: "top" | "left";
  inspector: boolean;
  lock: Lock;
  /** Display-lock parts on (scale / limits / colorbar). */
  displayLocks: ReadonlySet<DisplayPart>;
  tool: RegionTool;
  /** A frame is open. */
  frame: boolean;
  /** The focused pane shows an image / a table. */
  image: boolean;
  table: boolean;
  panes: number;
  /** The focused table's sources are drawn on the images. */
  overlay: boolean;
  /** Some image shows catalog markers. */
  markers: boolean;
  /** Panels hidden from the docks (Window menu). */
  hiddenPanels: Set<string>;
}

export interface AppMenuHost {
  preferences(): void;
  open(): void;
  close(): void;
  closeFrame(): void;
  undo(): void;
  redo(): void;
  loadRegions(): void;
  saveLayer(): void;
  exportTable(format: "fits" | "csv"): void;
  layout(l: PaneLayout): void;
  showAllFrames(): void;
  openAllExtensions(): void;
  fit(): void;
  tabs(o: "top" | "left"): void;
  toggleInspector(): void;
  goto(): void;
  blink(): void;
  lock(m: Lock): void;
  /** Lock all three display parts, or unlock all if all are on. */
  displayLockAll(): void;
  /** Turn one display-lock part on or off. */
  toggleDisplayLock(part: DisplayPart): void;
  /** One-shot: copy the focused image's look (all parts if none given). */
  matchDisplay(parts?: readonly DisplayPart[]): void;
  cyclePane(dir: number): void;
  newRgb(): void;
  tool(t: RegionTool): void;
  newLayer(): void;
  deleteRegions(): void;
  newXmatch(): void;
  toggleOverlay(): void;
  clearMarkers(): void;
  togglePanel(id: string): void;
  resetPanels(): void;
}

type Item = MenuItem | CheckMenuItem;

export class AppMenu {
  private readonly checks: [CheckMenuItem, (s: MenuState) => boolean][] = [];
  private readonly enables: [Item, (s: MenuState) => boolean][] = [];
  /** Last value sent per item, so `sync` only crosses IPC for changes. */
  private readonly sent = new Map<Item, { checked?: boolean; enabled?: boolean }>();
  private state: MenuState | null = null;
  private pending: Promise<void> = Promise.resolve();

  private constructor() {}

  /** Build the menu bar and install it as the app menu. */
  static async install(host: AppMenuHost, panels: { id: string; title: string }[]): Promise<AppMenu> {
    const m = new AppMenu();
    const sep = (): Promise<PredefinedMenuItem> => PredefinedMenuItem.new({ item: "Separator" });
    const pre = (item: "Cut" | "Copy" | "Paste" | "SelectAll" | "Minimize" | "Maximize" | "Fullscreen" | "Hide" | "HideOthers" | "ShowAll" | "Quit" | "Services" | "BringAllToFront"): Promise<PredefinedMenuItem> =>
      PredefinedMenuItem.new({ item });
    const item = async (
      text: string,
      action: () => void,
      opts: { accel?: string; enabled?: (s: MenuState) => boolean } = {},
    ): Promise<MenuItem> => {
      const it = await MenuItem.new({ text, accelerator: opts.accel, action: () => m.after(action) });
      if (opts.enabled) m.enables.push([it, opts.enabled]);
      return it;
    };
    const check = async (
      text: string,
      action: () => void,
      checked: (s: MenuState) => boolean,
      opts: { accel?: string; enabled?: (s: MenuState) => boolean } = {},
    ): Promise<CheckMenuItem> => {
      const it = await CheckMenuItem.new({ text, accelerator: opts.accel, checked: false, action: () => m.after(action) });
      m.checks.push([it, checked]);
      if (opts.enabled) m.enables.push([it, opts.enabled]);
      return it;
    };
    const sub = (text: string, items: Promise<MenuItem | CheckMenuItem | PredefinedMenuItem | Submenu>[]): Promise<Submenu> =>
      Promise.all(items).then((its) => Submenu.new({ text, items: its }));

    const image = (s: MenuState): boolean => s.image;
    const table = (s: MenuState): boolean => s.table;

    const app = sub("Voyager", [
      PredefinedMenuItem.new({ item: { About: null } }),
      sep(),
      item("Preferences…", host.preferences, { accel: "CmdOrCtrl+," }),
      sep(),
      pre("Services"),
      sep(),
      pre("Hide"),
      pre("HideOthers"),
      pre("ShowAll"),
      sep(),
      pre("Quit"),
    ]);
    const file = sub("File", [
      item("Open…", host.open, { accel: "CmdOrCtrl+O" }),
      sep(),
      // ⌘W closes the focused pane when there are several, else its frame.
      item("Close", host.close, { accel: "CmdOrCtrl+W", enabled: (s) => s.frame }),
      item("Close Frame", host.closeFrame, { accel: "CmdOrCtrl+Shift+W", enabled: (s) => s.frame }),
      sep(),
      item("Load Regions…", host.loadRegions, { accel: "CmdOrCtrl+L", enabled: image }),
      item("Save Region Layer…", host.saveLayer, { accel: "CmdOrCtrl+S", enabled: image }),
      sep(),
      item("Export Table as FITS…", () => host.exportTable("fits"), { accel: "CmdOrCtrl+Shift+E", enabled: table }),
      item("Export Table as CSV…", () => host.exportTable("csv"), { enabled: table }),
    ]);
    // Undo/Redo are the app's: a text field's own undo, else the focused
    // table's edits or image's region edits. The rest act on the selection.
    const edit = sub("Edit", [
      item("Undo", host.undo, { accel: "CmdOrCtrl+Z" }),
      item("Redo", host.redo, { accel: "CmdOrCtrl+Shift+Z" }),
      sep(),
      pre("Cut"),
      pre("Copy"),
      pre("Paste"),
      pre("SelectAll"),
    ]);
    const layouts: [PaneLayout, string, string][] = [
      ["single", "Single", "CmdOrCtrl+1"],
      ["side", "Side by Side", "CmdOrCtrl+2"],
      ["stack", "Stacked", "CmdOrCtrl+3"],
      ["grid", "Grid", "CmdOrCtrl+4"],
    ];
    const view = sub("View", [
      ...layouts.map(([l, text, accel]) => check(text, () => host.layout(l), (s) => s.layout === l, { accel })),
      sep(),
      item("Open All Extensions as Panes", host.openAllExtensions, { enabled: (s) => s.frame }),
      item("Show All Frames as Panes", host.showAllFrames, { accel: "CmdOrCtrl+Shift+A", enabled: (s) => s.frame }),
      sep(),
      item("Fit Image", host.fit, { accel: "CmdOrCtrl+0", enabled: image }),
      sep(),
      sub("Frame Tabs", [
        check("Top", () => host.tabs("top"), (s) => s.tabs === "top"),
        check("Left", () => host.tabs("left"), (s) => s.tabs === "left"),
      ]),
      // Not ⌥⌘I: WebKit's Web Inspector takes that in dev builds.
      check("Inspector", host.toggleInspector, (s) => s.inspector, { accel: "Alt+CmdOrCtrl+0" }),
      sep(),
      pre("Fullscreen"),
    ]);
    const imageMenu = sub("Image", [
      item("Go to Coordinate…", host.goto, { accel: "CmdOrCtrl+G", enabled: (s) => s.frame }),
      sep(),
      item("Blink Panes  (B)", host.blink, { enabled: (s) => s.frame }),
      sub("Lock Pan & Zoom", [
        check("Off", () => host.lock("none"), (s) => s.lock === "none"),
        check("Sky (WCS)", () => host.lock("wcs"), (s) => s.lock === "wcs"),
        check("Pixel", () => host.lock("pixel"), (s) => s.lock === "pixel"),
      ]),
      sub("Lock Display", [
        check("Scale, Limits & Colorbar", host.displayLockAll, (s) => s.displayLocks.size === DISPLAY_PARTS.length),
        sep(),
        ...DISPLAY_PARTS.map((p) =>
          check(PART_LABEL[p], () => host.toggleDisplayLock(p), (s) => s.displayLocks.has(p)),
        ),
      ]),
      sub("Match Display", [
        item("Scale, Limits & Colorbar", () => host.matchDisplay(), { enabled: image }),
        sep(),
        ...DISPLAY_PARTS.map((p) => item(PART_LABEL[p], () => host.matchDisplay([p]), { enabled: image })),
      ]),
      sep(),
      item("Next Pane  (])", () => host.cyclePane(1), { enabled: (s) => s.frame }),
      item("Previous Pane  ([)", () => host.cyclePane(-1), { enabled: (s) => s.frame }),
      sep(),
      item("New RGB Composite…", host.newRgb, { enabled: (s) => s.frame }),
    ]);
    const tools: [RegionTool, string][] = [
      ["pan", "Pan"],
      ["select", "Select"],
      ["lasso", "Lasso"],
      ["draw", "Draw"],
    ];
    const region = sub("Region", [
      ...tools.map(([t, text]) => check(text, () => host.tool(t), (s) => s.tool === t, { enabled: image })),
      sep(),
      item("Load Regions…", host.loadRegions, { enabled: image }),
      item("New Layer", host.newLayer, { enabled: image }),
      item("Save Layer…", host.saveLayer, { enabled: image }),
      sep(),
      item("Delete Selected  (⌫)", host.deleteRegions, { enabled: image }),
    ]);
    const tableMenu = sub("Table", [
      item("New Crossmatch…", host.newXmatch, { enabled: (s) => s.frame }),
      sep(),
      check("Show Sources on Images", host.toggleOverlay, (s) => s.overlay, { enabled: table }),
      item("Clear Source Markers", host.clearMarkers, { enabled: (s) => s.markers }),
      sep(),
      item("Export as FITS…", () => host.exportTable("fits"), { enabled: table }),
      item("Export as CSV…", () => host.exportTable("csv"), { enabled: table }),
    ]);
    const windowMenu = sub("Window", [
      pre("Minimize"),
      pre("Maximize"),
      sep(),
      ...panels.map((p) => check(p.title, () => host.togglePanel(p.id), (s) => !s.hiddenPanels.has(p.id))),
      sep(),
      item("Reset Panel Layout", host.resetPanels),
      sep(),
      pre("BringAllToFront"),
    ]);
    const subs = await Promise.all([app, file, edit, view, imageMenu, region, tableMenu, windowMenu]);
    const menu = await Menu.new({ items: subs });
    await menu.setAsAppMenu();
    await subs[7].setAsWindowsMenuForNSApp();
    return m;
  }

  /** Reflect app state (checkmarks, enabled items). Cheap to call often:
   *  only changes cross to the native side, one batch at a time. */
  sync(state: MenuState): void {
    this.state = state;
    this.pending = this.pending.then(() => this.flush()).catch(() => undefined);
  }

  private async flush(): Promise<void> {
    const s = this.state;
    if (!s) return;
    const jobs: Promise<void>[] = [];
    for (const [it, f] of this.checks) {
      const v = f(s);
      const last = this.sent.get(it) ?? {};
      if (last.checked !== v) {
        this.sent.set(it, { ...last, checked: v });
        jobs.push(it.setChecked(v));
      }
    }
    for (const [it, f] of this.enables) {
      const v = f(s);
      const last = this.sent.get(it) ?? {};
      if (last.enabled !== v) {
        this.sent.set(it, { ...last, enabled: v });
        jobs.push(it.setEnabled(v));
      }
    }
    await Promise.all(jobs);
  }

  /** Run a menu action, then re-assert checkmarks (a click toggles a check
   *  item natively, even one that's part of a radio-like group). */
  private after(action: () => void): void {
    action();
    for (const [it] of this.checks) {
      const last = this.sent.get(it);
      if (last) last.checked = undefined;
    }
    if (this.state) this.sync(this.state);
  }
}
