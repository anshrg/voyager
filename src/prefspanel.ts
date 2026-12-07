// Preferences panel (⌘, / Voyager → Preferences…): a floating sheet over the
// app with a section sidebar and a search box. Built entirely from PREF_DEFS
// (prefs.ts), so a new preference shows up here, searchable, with no UI work.
//
// Search matches every whitespace-separated term against a preference's
// section, label, help text and keywords. While searching, results from all
// sections are listed together under section headings and the sidebar shows
// per-section match counts.

import { PREF_DEFS, PREF_SECTIONS, getPref, onPrefChange, setChoicePref, setPref, type PrefDef, type PrefSection } from "./prefs";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function haystack(d: PrefDef): string {
  return [d.section, d.label, d.help, ...(d.keywords ?? [])].join(" ").toLowerCase();
}

function terms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter((t) => t.length > 0);
}

function matches(d: PrefDef, ts: string[]): boolean {
  const h = haystack(d);
  return ts.every((t) => h.includes(t));
}

/** `text` as nodes, with every occurrence of any term wrapped in <mark>. */
function highlighted(text: string, ts: string[]): Node[] {
  if (ts.length === 0) return [document.createTextNode(text)];
  const lower = text.toLowerCase();
  const hit = new Array<boolean>(text.length).fill(false);
  for (const t of ts) {
    for (let i = lower.indexOf(t); i >= 0; i = lower.indexOf(t, i + 1)) hit.fill(true, i, i + t.length);
  }
  const out: Node[] = [];
  let i = 0;
  while (i < text.length) {
    let j = i;
    while (j < text.length && hit[j] === hit[i]) j++;
    const chunk = text.slice(i, j);
    if (hit[i]) out.push(el("mark", undefined, chunk));
    else out.push(document.createTextNode(chunk));
    i = j;
  }
  return out;
}

export class PreferencesPanel {
  private readonly backdrop: HTMLElement;
  private readonly search: HTMLInputElement;
  private readonly sidebar: HTMLElement;
  private readonly content: HTMLElement;
  private section: PrefSection = PREF_SECTIONS[0];
  private opened = false;
  private returnFocus: Element | null = null;
  /** Controls on screen, so an outside change can update them in place. */
  private controls: { def: PrefDef; sync: () => void }[] = [];

  constructor(parent: HTMLElement) {
    this.backdrop = el("div", "prefs-backdrop");
    this.backdrop.style.display = "none";
    // Click outside the sheet closes it (mousedown so a text-selection drag
    // that ends on the backdrop doesn't).
    this.backdrop.addEventListener("mousedown", (e) => {
      if (e.target === this.backdrop) this.close();
    });

    const sheet = el("div", "prefs-sheet");
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-label", "Preferences");

    const head = el("div", "prefs-head");
    head.append(el("div", "prefs-title", "Preferences"));
    this.search = el("input", "prefs-search");
    this.search.type = "search";
    this.search.placeholder = "Search preferences";
    this.search.spellcheck = false;
    this.search.addEventListener("input", () => this.render());
    const close = el("button", "prefs-close", "×");
    close.title = "Close (Esc)";
    close.addEventListener("click", () => this.close());
    head.append(this.search, close);

    const body = el("div", "prefs-body");
    this.sidebar = el("nav", "prefs-sidebar");
    this.content = el("div", "prefs-content");
    body.append(this.sidebar, this.content);

    sheet.append(head, body);
    this.backdrop.append(sheet);
    parent.append(this.backdrop);

    // Capture phase: while open, the panel owns the keyboard, so app
    // shortcuts (g, b, [, ], Delete, ⌘Z…) don't act on the image behind it.
    window.addEventListener("keydown", (e) => this.onKey(e), true);
    // Keep switches in step if a preference changes elsewhere.
    onPrefChange(() => {
      for (const c of this.controls) c.sync();
    });
  }

  get isOpen(): boolean {
    return this.opened;
  }

  open(): void {
    if (!this.opened) {
      this.opened = true;
      this.returnFocus = document.activeElement;
      this.backdrop.style.display = "";
      this.render();
    }
    this.search.focus();
    this.search.select();
  }

  close(): void {
    if (!this.opened) return;
    this.opened = false;
    this.backdrop.style.display = "none";
    if (this.returnFocus instanceof HTMLElement) this.returnFocus.focus();
    else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    this.returnFocus = null;
  }

  toggle(): void {
    if (this.opened) this.close();
    else this.open();
  }

  private onKey(e: KeyboardEvent): void {
    if (!this.opened) return;
    e.stopPropagation();
    const cmd = e.metaKey || e.ctrlKey;
    if (e.key === "Escape") {
      e.preventDefault();
      if (this.search.value) {
        this.search.value = "";
        this.render();
      } else {
        this.close();
      }
    } else if (cmd && (e.key === "," || e.key.toLowerCase() === "w")) {
      e.preventDefault();
      this.close();
    } else if (cmd && e.key.toLowerCase() === "f") {
      e.preventDefault();
      this.search.focus();
      this.search.select();
    }
  }

  private render(): void {
    const ts = terms(this.search.value);
    const searching = ts.length > 0;
    const hits = searching ? PREF_DEFS.filter((d) => matches(d, ts)) : [];

    // Sidebar: sections, with match counts (and dimmed when empty) while searching.
    this.sidebar.replaceChildren();
    for (const s of PREF_SECTIONS) {
      const b = el("button", "prefs-nav");
      b.append(el("span", undefined, s));
      if (searching) {
        const n = hits.filter((d) => d.section === s).length;
        b.append(el("span", "prefs-nav-count", String(n)));
        b.classList.toggle("empty", n === 0);
      } else {
        b.classList.toggle("active", s === this.section);
      }
      b.addEventListener("click", () => {
        this.section = s;
        this.search.value = "";
        this.render();
      });
      this.sidebar.append(b);
    }

    // Content: the chosen section, or every match grouped by section.
    this.content.replaceChildren();
    this.controls = [];
    if (!searching) {
      this.content.append(el("h2", "prefs-section-title", this.section));
      for (const d of PREF_DEFS) if (d.section === this.section) this.content.append(this.row(d, []));
      return;
    }
    if (hits.length === 0) {
      this.content.append(el("div", "prefs-empty", `No preferences match “${this.search.value.trim()}”.`));
      return;
    }
    for (const s of PREF_SECTIONS) {
      const inSection = hits.filter((d) => d.section === s);
      if (inSection.length === 0) continue;
      this.content.append(el("h2", "prefs-section-title", s));
      for (const d of inSection) this.content.append(this.row(d, ts));
    }
  }

  private row(d: PrefDef, ts: string[]): HTMLElement {
    const row = el(d.kind === "toggle" ? "label" : "div", "prefs-row");
    const text = el("div", "prefs-row-text");
    const label = el("div", "prefs-row-label");
    label.append(...highlighted(d.label, ts));
    const help = el("div", "prefs-row-help");
    help.append(...highlighted(d.help, ts));
    text.append(label, help);

    if (d.kind === "choice") {
      const seg = el("div", "seg prefs-seg");
      seg.setAttribute("role", "radiogroup");
      seg.setAttribute("aria-label", d.label);
      const btns = d.options.map((o) => {
        const b = el("button", undefined, o.label);
        b.setAttribute("role", "radio");
        b.addEventListener("click", () => setChoicePref(d.key, o.value));
        seg.append(b);
        return { b, value: o.value };
      });
      const sync = (): void => {
        for (const { b, value } of btns) {
          const on = getPref(d.key) === value;
          b.classList.toggle("on", on);
          b.setAttribute("aria-checked", String(on));
        }
      };
      sync();
      this.controls.push({ def: d, sync });
      row.append(text, seg);
      return row;
    }
    const key = d.key;
    const sw = el("input", "prefs-switch");
    sw.type = "checkbox";
    sw.setAttribute("role", "switch");
    sw.checked = getPref(key);
    sw.addEventListener("change", () => setPref(key, sw.checked));
    this.controls.push({ def: d, sync: () => (sw.checked = getPref(key)) });
    row.append(text, sw);
    return row;
  }
}
