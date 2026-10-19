/* The in-editor book (Help ▸ Documentation) — loader.
   All words live in ui/docs/<locale>/*.json (see ui/docs/README.md). English is the source
   language; any other locale falls back to English chapter-by-chapter and string-by-string,
   so a half-translated book still opens. `_ui.json` holds the modal's own labels + group names;
   every other file is one chapter. */

// Every language's book is its own set of lazy chunks: nothing loads until the Documentation modal
// asks for the reader's language (and English, which fills any gap). See loadDocs().
const SOURCE = "en";
const LOADERS = import.meta.glob("./docs/*/*.json", { import: "default" });

// byLocale[locale] = { ui: {...}, chapters: { id: {...} } }
const byLocale = {};
const loading = {};
const LOCALES = [...new Set(Object.keys(LOADERS).map((p) => /^\.\/docs\/([^/]+)\//.exec(p)[1]))];

/** Fetch one language's files into byLocale. Safe to call repeatedly. */
function loadOne(locale) {
  if (byLocale[locale]) return Promise.resolve();
  if (loading[locale]) return loading[locale];
  const mine = Object.keys(LOADERS).filter((p) => p.startsWith("./docs/" + locale + "/"));
  loading[locale] = Promise.all(mine.map((p) => LOADERS[p]().then((j) => [p, j]))).then((rows) => {
    const bucket = { ui: {}, chapters: {} };
    for (const [path, j] of rows) {
      const m = /^\.\/docs\/[^/]+\/([^/]+)\.json$/.exec(path);
      if (m[1] === "_ui") bucket.ui = j; else bucket.chapters[j.id || m[1]] = j;
    }
    byLocale[locale] = bucket;
  });
  return loading[locale];
}

/** Load the book for a language (plus English, the fallback). Resolves when docsUi/docsChapters can answer. */
export function loadDocs(locale) {
  return Promise.all([loadOne(SOURCE), locale && locale !== SOURCE ? loadOne(locale) : null]);
}

export const DOC_LOCALES = LOCALES;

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
