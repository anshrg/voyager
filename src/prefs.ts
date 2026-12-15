// Per-machine user preferences, persisted in localStorage. Read them at the
// point of use (e.g. on each wheel event) so a change takes effect in every
// frame at once without plumbing it through each Viewer.
//
// Adding a preference: a field in `Prefs` + `DEFAULTS`, a validator case in
// `load`, and a `PREF_DEFS` entry (`kind: "toggle"` for a boolean, "choice"
// with `options` for one of a few strings) — the Preferences panel
// (prefspanel.ts) builds its sidebar, controls and search index from
// PREF_DEFS.

export interface Prefs {
  /** Wheel zoom keeps the image point under the cursor fixed (true) or zooms
   *  about the view center (false, the original behavior). */
  zoomToCursor: boolean;
  /** Frame tabs across the top of the panes, or down the left with the
   *  active file's extensions listed under its tab. */
  frameTabs: "top" | "left";
  /** Name an image's tab by its filter (from FILTER/PUPIL etc., else a
   *  filter token in the filename) or always by its file name. */
  tabNames: "filter" | "file";
}

export type PrefKey = keyof Prefs;

/** Keys whose value is a boolean (rendered as a switch). */
type BoolKey = { [K in PrefKey]: Prefs[K] extends boolean ? K : never }[PrefKey];
/** Keys whose value is one of a few strings (rendered as a segmented control). */
export type ChoiceKey = { [K in PrefKey]: Prefs[K] extends string ? K : never }[PrefKey];

interface PrefDefBase {
  /** Sidebar section; sections appear in `PREF_SECTIONS` order. */
  section: PrefSection;
  label: string;
  help: string;
  /** Extra search terms that appear in neither label nor help. */
  keywords?: string[];
}

export type PrefDef =
  | (PrefDefBase & { key: BoolKey; kind: "toggle" })
  | (PrefDefBase & { key: ChoiceKey; kind: "choice"; options: readonly { value: string; label: string }[] });

export const PREF_SECTIONS = ["Layout", "Navigation"] as const;
export type PrefSection = (typeof PREF_SECTIONS)[number];

export const PREF_DEFS: readonly PrefDef[] = [
  {
    key: "frameTabs",
    kind: "choice",
    section: "Layout",
    label: "Frame tabs",
    help:
      "Where the open files' tabs go. Top: a tab strip over the panes; hover a tab for its extensions. " +
      "Left: a list down the side, with the active file's extensions under its tab.",
    options: [
      { value: "top", label: "Top" },
      { value: "left", label: "Left" },
    ],
    keywords: ["tabs", "vertical", "horizontal", "sidebar", "frames", "files", "extensions", "hdu"],
  },
  {
    key: "tabNames",
    kind: "choice",
    section: "Layout",
    label: "Tab names",
    help:
      "Filter: an image's tab shows its filter (e.g. F444W) when the header or the file name identifies one; " +
      "two open files with the same filter add their file names. File: always the file name. " +
      "The tooltip always has the full path.",
    options: [
      { value: "filter", label: "Filter" },
      { value: "file", label: "File" },
    ],
    keywords: ["tabs", "names", "titles", "band", "filter", "filename", "jwst", "hst", "nircam", "miri"],
  },
  {
    key: "zoomToCursor",
    kind: "toggle",
    section: "Navigation",
    label: "Zoom toward the cursor",
    help:
      "Scrolling zooms in and out around the point under the mouse pointer. " +
      "Off: zoom about the center of the view.",
    keywords: ["scroll", "wheel", "trackpad", "pinch", "anchor", "mouse"],
  },
];

const KEY = "voyager.prefs";
const DEFAULTS: Prefs = { zoomToCursor: false, frameTabs: "top", tabNames: "filter" };

function load(): Prefs {
  const out: Prefs = { ...DEFAULTS };
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        const p = parsed as Partial<Record<PrefKey, unknown>>;
        if (typeof p.zoomToCursor === "boolean") out.zoomToCursor = p.zoomToCursor;
        if (p.frameTabs === "top" || p.frameTabs === "left") out.frameTabs = p.frameTabs;
        if (p.tabNames === "filter" || p.tabNames === "file") out.tabNames = p.tabNames;
      }
    }
  } catch {
    // storage unavailable or corrupt: defaults
  }
  return out;
}

const current: Prefs = load();
const listeners = new Set<(key: PrefKey) => void>();

export function getPref<K extends PrefKey>(key: K): Prefs[K] {
  return current[key];
}

export function setPref<K extends PrefKey>(key: K, value: Prefs[K]): void {
  if (current[key] === value) return;
  current[key] = value;
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // per-machine convenience only
  }
  for (const fn of listeners) fn(key);
}

/** Set a choice preference to one of its PREF_DEFS option values (anything
 *  else is ignored). */
export function setChoicePref(key: ChoiceKey, value: string): void {
  const def = PREF_DEFS.find((d) => d.key === key);
  if (def?.kind !== "choice" || !def.options.some((o) => o.value === value)) return;
  setPref(key, value as Prefs[ChoiceKey]);
}

/** Be told when any preference changes; returns an unsubscribe. */
export function onPrefChange(fn: (key: PrefKey) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
