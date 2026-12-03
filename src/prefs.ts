// Per-machine user preferences, persisted in localStorage. Read them at the
// point of use (e.g. on each wheel event) so a change takes effect in every
// frame at once without plumbing it through each Viewer.
//
// Adding a preference: a field in `Prefs` + `DEFAULTS`, a validator case in
// `load`, and a `PREF_DEFS` entry — the Preferences panel (prefspanel.ts)
// builds its sidebar, controls and search index from PREF_DEFS.

export interface Prefs {
  /** Wheel zoom keeps the image point under the cursor fixed (true) or zooms
   *  about the view center (false, the original behavior). */
  zoomToCursor: boolean;
}

export type PrefKey = keyof Prefs;

/** Keys whose value is a boolean (rendered as a switch). */
type BoolKey = { [K in PrefKey]: Prefs[K] extends boolean ? K : never }[PrefKey];

export interface PrefDef {
  key: BoolKey;
  kind: "toggle";
  /** Sidebar section; sections appear in `PREF_SECTIONS` order. */
  section: PrefSection;
  label: string;
  help: string;
  /** Extra search terms that appear in neither label nor help. */
  keywords?: string[];
}

export const PREF_SECTIONS = ["Navigation"] as const;
export type PrefSection = (typeof PREF_SECTIONS)[number];

export const PREF_DEFS: readonly PrefDef[] = [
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
const DEFAULTS: Prefs = { zoomToCursor: false };

function load(): Prefs {
  const out: Prefs = { ...DEFAULTS };
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        const p = parsed as Partial<Record<PrefKey, unknown>>;
        if (typeof p.zoomToCursor === "boolean") out.zoomToCursor = p.zoomToCursor;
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

/** Be told when any preference changes; returns an unsubscribe. */
export function onPrefChange(fn: (key: PrefKey) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
