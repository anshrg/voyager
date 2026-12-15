// Display lock: keep the look of every image pane in step with the focused
// one. DS9 splits this into three locks (scale, scale limits, colorbar) that
// users nearly always want together, so Voyager has one button that locks
// all three, with a popover to pick them individually.
//
//   Scale     stretch + scale mode (zscale/minmax). Each image computes its
//             own limits from the mode, so this works across different units.
//   Limits    the display limits [lo, hi] in data units.
//   Colorbar  colormap + bias/contrast.
//
// The same control shows in the bottom dock and in the Display panel's
// header; main.ts owns the lock state and keeps both in sync.

import { iconButton } from "./icons";

export type DisplayPart = "scale" | "limits" | "colorbar";

export const DISPLAY_PARTS: readonly DisplayPart[] = ["scale", "limits", "colorbar"];

export const PART_LABEL: Record<DisplayPart, string> = {
  scale: "Scale",
  limits: "Limits",
  colorbar: "Colorbar",
};

const PART_HINT: Record<DisplayPart, string> = {
  scale: "Stretch and zscale/minmax; each image keeps its own limits",
  limits: "The same display limits (data units) on every image",
  colorbar: "Colormap, bias and contrast",
};

/** The one-click toggle: lock all three unless all three are already
 *  locked, in which case unlock everything. */
export function toggledAll(locks: ReadonlySet<DisplayPart>): Set<DisplayPart> {
  return locks.size === DISPLAY_PARTS.length ? new Set() : new Set(DISPLAY_PARTS);
}

/** Short badge for a partial lock ("S", "LC", …); "" when none or all. */
export function lockBadge(locks: ReadonlySet<DisplayPart>): string {
  if (locks.size === 0 || locks.size === DISPLAY_PARTS.length) return "";
  return DISPLAY_PARTS.filter((p) => locks.has(p))
    .map((p) => p[0].toUpperCase())
    .join("");
}

/** Plain-language state, for tooltips and the status line. */
export function describeLocks(locks: ReadonlySet<DisplayPart>): string {
  if (locks.size === 0) return "off";
  if (locks.size === DISPLAY_PARTS.length) return "scale, limits and colorbar";
  return DISPLAY_PARTS.filter((p) => locks.has(p))
    .map((p) => PART_LABEL[p].toLowerCase())
    .join(" and ");
}

export interface DisplayLockHost {
  /** Toggle all three parts (the button itself). */
  toggleAll(): void;
  /** Turn one part on or off (popover checkboxes). */
  setPart(part: DisplayPart, on: boolean): void;
}

/** Split button: the lock toggles all three; the caret opens a popover with
 *  one checkbox per part. Right-click on the lock opens the popover too. */
export class DisplayLockControl {
  readonly root: HTMLElement;
  private readonly btn: HTMLButtonElement;
  private readonly badge: HTMLElement;
  private readonly pop: HTMLElement;
  private readonly boxes = new Map<DisplayPart, HTMLInputElement>();

  constructor(
    host: DisplayLockHost,
    opts: { size?: "sm" | "xs" } = {},
  ) {
    const small = opts.size === "xs";
    this.root = document.createElement("span");
    this.root.className = small ? "lock-split xs" : "lock-split";
    this.btn = iconButton("lockDisplay", "", () => host.toggleAll(), small ? "xs" : "", small ? 14 : 18);
    this.badge = document.createElement("span");
    this.badge.className = "badge";
    this.btn.append(this.badge);
    this.btn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.togglePopover();
    });
    const caret = iconButton("chevDown", "Choose what the display lock covers", () => this.togglePopover(), "caret", 10);
    this.root.append(this.btn, caret);

    this.pop = document.createElement("div");
    this.pop.className = "lock-pop";
    this.pop.style.display = "none";
    const head = document.createElement("div");
    head.className = "lock-pop-head";
    head.textContent = "Lock display across image panes";
    this.pop.append(head);
    for (const part of DISPLAY_PARTS) {
      const row = document.createElement("label");
      row.className = "lock-pop-row";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.addEventListener("change", () => host.setPart(part, box.checked));
      const text = document.createElement("span");
      const name = document.createElement("span");
      name.textContent = PART_LABEL[part];
      const hint = document.createElement("span");
      hint.className = "dim small";
      hint.textContent = PART_HINT[part];
      text.append(name, hint);
      row.append(box, text);
      this.boxes.set(part, box);
      this.pop.append(row);
    }
    document.body.append(this.pop);
    document.addEventListener("pointerdown", (e) => {
      const t = e.target as Node;
      if (this.pop.contains(t) || this.root.contains(t)) return;
      this.hidePopover();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.hidePopover();
    });
    window.addEventListener("blur", () => this.hidePopover());
  }

  sync(locks: ReadonlySet<DisplayPart>): void {
    const n = locks.size;
    this.btn.classList.toggle("on", n > 0);
    this.btn.classList.toggle("partial", n > 0 && n < DISPLAY_PARTS.length);
    this.badge.textContent = lockBadge(locks);
    const tip = `Lock display (scale, limits, colorbar) across image panes. Now: ${describeLocks(locks)}. Right-click or ▾ to choose.`;
    this.btn.title = tip;
    this.btn.setAttribute("aria-label", tip);
    for (const [p, box] of this.boxes) box.checked = locks.has(p);
  }

  hidePopover(): void {
    this.pop.style.display = "none";
  }

  private togglePopover(): void {
    if (this.pop.style.display !== "none") {
      this.hidePopover();
      return;
    }
    this.pop.style.display = "";
    // Open above the control when it sits low in the window (the dock),
    // else below it (the panel header); keep it inside the window.
    const r = this.root.getBoundingClientRect();
    const p = this.pop.getBoundingClientRect();
    const left = Math.max(6, Math.min(r.left, window.innerWidth - p.width - 6));
    const above = r.top > window.innerHeight / 2;
    this.pop.style.left = `${left}px`;
    this.pop.style.top = `${above ? r.top - p.height - 6 : r.bottom + 6}px`;
  }
}
