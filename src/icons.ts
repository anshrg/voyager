// Voyager's icon set: 18×18 stroke icons drawn in currentColor, so a button's
// color (dim, hover, accent when on) is the icon's. Buttons in the shell are
// icons with a tooltip, not text.

const PATHS = {
  // View / compare
  fit: '<path d="M3.5 14.5 14.5 3.5"/><path d="M9.5 3.5h5v5"/><path d="M8.5 14.5h-5v-5"/>',
  blink: '<path d="M1.5 9s2.8-5 7.5-5 7.5 5 7.5 5-2.8 5-7.5 5-7.5-5-7.5-5z"/><circle cx="9" cy="9" r="2.2"/>',
  lock: '<rect x="3.5" y="8" width="11" height="8" rx="1.5"/><path d="M6 8V5.5a3 3 0 0 1 6 0V8"/>',
  // The two dock locks: what's locked, drawn big, with a small padlock top
  // right (the badge — sky/px, S/L/C — sits bottom right). Pan & zoom is a
  // four-way move arrow; display is a half-filled contrast disc.
  lockPosition:
    '<path d="M6.5 6v9M2 10.5h9"/><path d="M5 7.5 6.5 6 8 7.5M5 13.5l1.5 1.5L8 13.5M3.5 9 2 10.5 3.5 12M9.5 9l1.5 1.5L9.5 12"/>' +
    '<rect x="11.5" y="5" width="5" height="4" rx="1"/><path d="M12.7 5V3.8a1.3 1.3 0 0 1 2.6 0V5"/>',
  lockDisplay:
    '<circle cx="6.5" cy="10.5" r="4.5"/><path d="M6.5 6a4.5 4.5 0 0 1 0 9z" fill="currentColor"/>' +
    '<rect x="11.5" y="5" width="5" height="4" rx="1"/><path d="M12.7 5V3.8a1.3 1.3 0 0 1 2.6 0V5"/>',
  rgb: '<circle cx="9" cy="6.3" r="3.6"/><circle cx="6.4" cy="10.9" r="3.6"/><circle cx="11.6" cy="10.9" r="3.6"/>',
  xmatch: '<circle cx="6.8" cy="9" r="4.3"/><circle cx="11.2" cy="9" r="4.3"/><path d="M9 6.2v5.6"/>',
  // Layouts (how the open panes are arranged)
  single: '<rect x="2.5" y="3.5" width="13" height="11" rx="1.5"/>',
  cols: '<rect x="2.5" y="3.5" width="13" height="11" rx="1.5"/><path d="M9 3.5v11"/>',
  rows: '<rect x="2.5" y="3.5" width="13" height="11" rx="1.5"/><path d="M2.5 9h13"/>',
  grid: '<rect x="2.5" y="3.5" width="13" height="11" rx="1.5"/><path d="M9 3.5v11M2.5 9h13"/>',
  openall:
    '<rect x="2.5" y="2.5" width="5.5" height="5.5"/><rect x="10" y="2.5" width="5.5" height="5.5"/>' +
    '<rect x="2.5" y="10" width="5.5" height="5.5"/><path d="M12.75 10.25v5M10.25 12.75h5"/>',
  // Pane / extension kinds
  image: '<rect x="2.5" y="3.5" width="13" height="11" rx="1.5"/><circle cx="6.5" cy="7.5" r="1.3"/><path d="M2.5 12.5l4-3.5 3 2.5 2.5-2 3.5 3"/>',
  table: '<rect x="2.5" y="3.5" width="13" height="11" rx="1.5"/><path d="M2.5 7.5h13M2.5 11h13M7 7.5v7"/>',
  header: '<path d="M4.5 2.5h6l3 3v10h-9z"/><path d="M10.5 2.5v3h3"/><path d="M6.5 9h5M6.5 11.5h5M6.5 6.5h2"/>',
  nodata: '<rect x="3.5" y="3.5" width="11" height="11" rx="1.5" stroke-dasharray="2 2"/>',
  // Region tools
  load: '<path d="M2 5.5h5l1.5 1.5H16v8.5H2z"/><path d="M9 13V8.5M7 10.5l2-2 2 2"/>',
  layers: '<path d="M9 2.5 16 6l-7 3.5L2 6z"/><path d="M2 9.5 9 13l7-3.5"/><path d="M2 12.5 9 16l7-3.5"/>',
  pan:
    '<path d="M6.5 9V4.5a1.2 1.2 0 0 1 2.4 0V8.5"/><path d="M8.9 8.5V3.5a1.2 1.2 0 0 1 2.4 0v5"/>' +
    '<path d="M11.3 8.5V5a1.2 1.2 0 0 1 2.4 0v6c0 3-2 5-4.6 5S5 14.5 4.2 12.8L2.8 10a1.2 1.2 0 0 1 2-1.2L6.5 11"/>',
  select: '<path d="M4 2.5v12l3.2-3.1 2.2 4.6 2-1-2.2-4.5H14z" stroke-linejoin="round"/>',
  lasso:
    '<path d="M5 12.5C2.6 11.5 2 9.6 2.6 7.8 3.7 4.6 8.2 2.8 12 3.6s4.8 3.8 3 6.2c-1.6 2.1-5.2 3-8.2 2.7" stroke-dasharray="2.2 1.8"/>' +
    '<circle cx="5.6" cy="13.6" r="1.4"/><path d="M5.2 15c-.3 1-.9 1.6-1.8 1.8"/>',
  circle: '<circle cx="9" cy="9" r="6"/>',
  box: '<rect x="3" y="4.5" width="12" height="9"/>',
  ellipse: '<ellipse cx="9" cy="9" rx="7" ry="4" transform="rotate(-25 9 9)"/>',
  annulus: '<circle cx="9" cy="9" r="6.5"/><circle cx="9" cy="9" r="3"/>',
  point: '<path d="M5 5l8 8M13 5l-8 8"/>',
  polygon: '<path d="M9 2.5 15.5 7l-2.5 8h-8L2.5 7z" stroke-linejoin="round"/>',
  undo: '<path d="M6 4 2.5 7.5 6 11"/><path d="M2.5 7.5H11a4.5 4.5 0 0 1 0 9H8"/>',
  redo: '<path d="M12 4l3.5 3.5L12 11"/><path d="M15.5 7.5H7a4.5 4.5 0 0 0 0 9h3"/>',
  delete: '<path d="M3 5h12M7 5V3h4v2M4.5 5l.8 10.5h7.4L13.5 5"/><path d="M7.5 8v5M10.5 8v5"/>',
  // Generic actions
  plus: '<path d="M9 3.5v11M3.5 9h11"/>',
  close: '<path d="M5 5l8 8M13 5l-8 8"/>',
  chevDown: '<path d="M5 7l4 4 4-4"/>',
  chevRight: '<path d="M7 5l4 4-4 4"/>',
  grip:
    '<circle cx="6.5" cy="4.5" r=".9" fill="currentColor"/><circle cx="11.5" cy="4.5" r=".9" fill="currentColor"/>' +
    '<circle cx="6.5" cy="9" r=".9" fill="currentColor"/><circle cx="11.5" cy="9" r=".9" fill="currentColor"/>' +
    '<circle cx="6.5" cy="13.5" r=".9" fill="currentColor"/><circle cx="11.5" cy="13.5" r=".9" fill="currentColor"/>',
  eye: '<path d="M1.5 9s2.8-5 7.5-5 7.5 5 7.5 5-2.8 5-7.5 5-7.5-5-7.5-5z"/><circle cx="9" cy="9" r="2.2"/>',
  eyeOff: '<path d="M1.5 9s2.8-5 7.5-5 7.5 5 7.5 5-2.8 5-7.5 5-7.5-5-7.5-5z"/><path d="M3 15 15 3"/>',
  save: '<path d="M3.5 3.5h9l2 2v9h-11z"/><path d="M6 3.5v4h6v-4"/><path d="M6 14.5v-4h6v4"/>',
  copy: '<rect x="6" y="6" width="9" height="9" rx="1.5"/><path d="M12 6V4.5A1.5 1.5 0 0 0 10.5 3h-6A1.5 1.5 0 0 0 3 4.5v6A1.5 1.5 0 0 0 4.5 12H6"/>',
  export: '<path d="M9 2.5v9M5.5 6 9 2.5 12.5 6"/><path d="M3.5 11v4h11v-4"/>',
  target: '<circle cx="9" cy="9" r="5"/><path d="M9 1.5v4M9 12.5v4M1.5 9h4M12.5 9h4"/>',
  filter: '<path d="M2.5 4h13l-5 6v5l-3-1.5V10z"/>',
  reset: '<path d="M3.5 9a5.5 5.5 0 1 0 1.6-3.9"/><path d="M3.5 3.5v3h3"/>',
  markers: '<rect x="2.5" y="2.5" width="4" height="4"/><rect x="11" y="5" width="4" height="4"/><rect x="5.5" y="11" width="4" height="4"/>',
  inspector: '<rect x="2.5" y="3.5" width="13" height="11" rx="1.5"/><path d="M11 3.5v11"/><path d="M12.8 6.5h1M12.8 9h1M12.8 11.5h1"/>',
  info: '<circle cx="9" cy="9" r="6.5"/><path d="M9 8v4.5"/><circle cx="9" cy="5.6" r=".6" fill="currentColor"/>',
} as const;

export type IconName = keyof typeof PATHS;

/** An icon as an <svg> element. */
export function icon(name: IconName, size = 18): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 18 18");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.4");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = PATHS[name];
  return svg;
}

/** An icon button (class `ib`, plus `cls`) with a tooltip that doubles as
 *  its accessible name. It doesn't take keyboard focus on click, so app
 *  shortcuts (⌘Z, Delete, [ ]) keep acting on the image or table. */
export function iconButton(name: IconName, tip: string, onClick: (e: MouseEvent) => void, cls = "", size = 18): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = cls ? `ib ${cls}` : "ib";
  b.title = tip;
  b.setAttribute("aria-label", tip);
  b.append(icon(name, size));
  b.addEventListener("click", onClick);
  b.addEventListener("mousedown", (e) => e.preventDefault());
  return b;
}

/** Swap a button's icon in place. */
export function setIcon(b: HTMLElement, name: IconName, size = 18): void {
  b.replaceChildren(icon(name, size));
}
