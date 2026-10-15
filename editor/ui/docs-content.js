/* The in-editor book (Help ▸ Documentation) — loader.
   All words live in ui/docs/<locale>/*.json (see ui/docs/README.md). English is the source
   language; any other locale falls back to English chapter-by-chapter and string-by-string,
   so a half-translated book still opens. `_ui.json` holds the modal's own labels + group names;
   every other file is one chapter. */

const FILES = import.meta.glob("./docs/*/*.json", { eager: true, import: "default" });

// byLocale[locale] = { ui: {...}, chapters: { id: {...} } }
const byLocale = {};
for (const path in FILES) {
  const m = /^\.\/docs\/([^/]+)\/([^/]+)\.json$/.exec(path);
  if (!m) continue;
  const bucket = byLocale[m[1]] || (byLocale[m[1]] = { ui: {}, chapters: {} });
  if (m[2] === "_ui") bucket.ui = FILES[path];
  else bucket.chapters[FILES[path].id || m[2]] = FILES[path];
}

export const DOC_LOCALES = Object.keys(byLocale);
const SOURCE = "en";

/** UI strings for a locale, English filling any gaps. */
export function docsUi(locale) {
  const en = (byLocale[SOURCE] || { ui: {} }).ui;
  const loc = (byLocale[locale] || { ui: {} }).ui;
  return { ...en, ...loc, groups: { ...en.groups, ...loc.groups } };
}

/** Chapters for a locale, sorted by group then order. A translated chapter replaces the English
    one wholesale; its blocks are matched to English by position, so a missing block falls back. */
export function docsChapters(locale) {
  const en = (byLocale[SOURCE] || { chapters: {} }).chapters;
  const loc = (byLocale[locale] || { chapters: {} }).chapters;
  const groupOrder = (docsUi(SOURCE).groupOrder) || [];
  const out = Object.keys(en).map((id) => {
    const base = en[id], tr = loc[id];
    if (!tr) return base;
    const blocks = base.blocks.map((b, i) => (tr.blocks && tr.blocks[i]) ? { ...tr.blocks[i], ...(b.hidden ? { hidden: true } : {}) } : b);
    return { ...base, ...tr, id, group: base.group, order: base.order, blocks };
  });
  out.sort((a, b) => (groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group)) || (a.order - b.order));
  return out;
}

/** The reader's chosen language (Preferences ▸ Language). */
export function currentDocsLocale() {
  try { return localStorage.getItem("aland.locale") || SOURCE; } catch (e) { return SOURCE; }
}
