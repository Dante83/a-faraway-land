/* Editor UI translations (i18next).
   English is the SOURCE language and the KEY: the code says t("Save project") and English needs no
   file at all. Other languages are flat JSON maps in ui/locales/<code>.json, { "English text":
   "translation" }, loaded on demand. A string with no translation shows its English key, so a
   half-translated language still works.

   Interpolation is {name} (single braces), not i18next's default {{name}}: the Documentation book
   already uses {{Icon}} for its own inline markup, and one token style per file keeps the two apart.

   The Documentation book keeps its own per-chapter files (docs-content.js) but reads the same
   language choice, so Preferences ▸ Language drives both. */
import React from "react";
import i18next from "i18next";
import { initReactI18next } from "react-i18next";

/** Languages the editor can be set to. `name` is the language's own name, so a reader who cannot
    read the current UI language can still find theirs. */
export const LANGUAGES = [
  { code: "en", name: "English" },
  { code: "id", name: "Bahasa Indonesia" },
  { code: "de", name: "Deutsch" },
  { code: "es", name: "Español" },
  { code: "fr", name: "Français" },
  { code: "it", name: "Italiano" },
  { code: "pl", name: "Polski" },
  { code: "pt", name: "Português" },
  { code: "vi", name: "Tiếng Việt" },
  { code: "ru", name: "Русский" },
  { code: "ur", name: "اردو" },
  { code: "ar", name: "العربية" },
  { code: "hi", name: "हिन्दी" },
  { code: "bn", name: "বাংলা" },
  { code: "th", name: "ไทย" },
  { code: "zh", name: "中文" },
  { code: "ja", name: "日本語" },
  { code: "ko", name: "한국어" },
];

// Pseudo-locale "xx": accented, ~40% longer English. Finds strings that were never extracted and layouts
// that break on long text. It is NOT in the picker; in a dev build set it from the console:
//   localStorage.setItem("aland.locale", "xx"); location.reload()
const PSEUDO = "xx";
const isDev = () => !!(import.meta.env && import.meta.env.DEV);
const known = (code) => LANGUAGES.some((l) => l.code === code) || (code === PSEUDO && isDev());

const STORE_KEY = "aland.locale";
const SOURCE = "en";

export function readLocale() {
  try {
    const code = window.localStorage.getItem(STORE_KEY) || SOURCE;
    return known(code) ? code : SOURCE;
  } catch (e) { return SOURCE; }
}
function writeLocale(code) {
  try { window.localStorage.setItem(STORE_KEY, code); } catch (e) { /* private window: the choice lasts until reload */ }
}

const LOADERS = import.meta.glob("./locales/*.json", { import: "default" });

async function loadBundle(code) {
  if (code === SOURCE || code === "xx" || i18next.hasResourceBundle(code, "translation")) return;
  const load = LOADERS["./locales/" + code + ".json"];
  const bundle = load ? await load() : {};
  i18next.addResourceBundle(code, "translation", bundle, true, true);
}

// Pseudo-locale: keeps {tokens} intact, accents the vowels, and pads with the tail of the string.
const ACCENTS = { a: "á", e: "é", i: "í", o: "ó", u: "ú", A: "Á", E: "É", I: "Í", O: "Ó", U: "Ú" };
const pseudo = {
  type: "postProcessor",
  name: "pseudo",
  process(value, key, options, translator) {
    if (!translator || translator.language !== "xx" || typeof value !== "string") return value;
    const parts = value.split(/(\{[^}]*\}|<\/?[a-z]+>)/);
    const out = parts.map((p) => (p.startsWith("{") || p.startsWith("<") ? p : p.replace(/[aeiouAEIOU]/g, (c) => ACCENTS[c])));
    // Long text is padded in short runs with spaces between, so a note can still wrap (one unbroken
    // run of tildes would overflow its box and hide whether the real layout copes).
    const n = Math.ceil(value.length * 0.4);
    const pad = value.length > 30 ? ("~~~~ ".repeat(Math.ceil(n / 5))).trimEnd() : "~".repeat(n);
    return "[" + out.join("") + (value.length > 30 ? " " : "") + pad + "]";
  }
};

function applyLang(code) {
  if (typeof document === "undefined") return;
  document.documentElement.lang = code === "xx" ? SOURCE : code;
  // The editor's own layout (panels left and right, toolbars) never mirrors; Arabic and Urdu text
  // still reads right-to-left inside it (styles.css, unicode-bidi: plaintext).
}

/** Call once before the first render, so the first paint is already in the chosen language. */
export async function initI18n() {
  const lng = readLocale();
  await i18next
    .use(pseudo)
    .use(initReactI18next)
    .init({
      lng,
      fallbackLng: SOURCE,
      resources: {},
      // English sentences contain '.' and ':', so neither may mean "nested key" or "namespace".
      keySeparator: false,
      nsSeparator: false,
      returnEmptyString: false,
      postProcess: ["pseudo"],
      interpolation: { prefix: "{", suffix: "}", escapeValue: false },
      react: { useSuspense: false }
    });
  await loadBundle(lng);
  // Re-assert after the bundle is in, so hooks that mounted early pick it up.
  await i18next.changeLanguage(lng);
  applyLang(lng);
  return i18next;
}

/** Switch language live (Preferences ▸ Language). Resolves once every `t()` has the new strings. */
export async function setLanguage(code) {
  if (!known(code)) return;
  await loadBundle(code);
  writeLocale(code);
  await i18next.changeLanguage(code);
  applyLang(code);
}

/** The language to hand to Intl (dates, numbers, relative times). The dev pseudo-locale has no
    Intl data, so it reads as the browser default. */
export const intlLocale = () => { const l = i18next.language; return !l || l === "xx" ? undefined : l; };

/** "14 minutes ago" in the chosen language (Intl does the plural forms and word order). */
export function timeAgo(ms) {
  if (!ms) return "—";
  const d = Date.now() - ms;
  const units = [[31536000000, "year"], [2592000000, "month"], [604800000, "week"], [86400000, "day"], [3600000, "hour"], [60000, "minute"]];
  for (const [span, unit] of units) {
    const n = Math.floor(d / span);
    if (n >= 1) {
      try { return new Intl.RelativeTimeFormat(intlLocale(), { numeric: "always" }).format(-n, unit); }
      catch (e) { return `${n} ${unit}${n === 1 ? "" : "s"} ago`; }
    }
  }
  return i18next.t("just now");
}

/** The names the app gives layers itself, stored in the project as English. A layer still carrying one
    shows it translated; anything the user typed is theirs and is shown as written. */
const DEFAULT_LAYER_NAMES = new Set([
  "Group", "Layer", "Terrain Layer", "Texture Layer", "Object Layer", "Sound Layer", "Ambient Bed", "Water Layer",
  "Paths Layer", "Lighting Layer", "Navmesh Layer", "Sculpt", "Base Heightmap", "Rock", "Dirt", "Grass", "Scatter",
  "Emitters", "Bodies", "Routes", "Lights", "Walkable", "Terrain", "Texture", "Objects", "Sound", "Ambience", "Water",
  "Paths", "Lighting", "Navmesh"
]);
export const layerName = (name) => (DEFAULT_LAYER_NAMES.has(name) ? i18next.t(name) : name);

/** For code outside React (hotkey registry, native dialogs, toasts): t("English text", { name }). */
export const t = (key, options) => i18next.t(key, options);

/** Plural pick for the two forms English has: tp("{count} road", "{count} roads", n). Both are keys, so
    each language can translate both; `count` is always passed as a {count} variable. */
export const tp = (one, other, n, vars) => i18next.t(n === 1 ? one : other, { count: n, ...vars });

/** Text with a little inline markup: rich("Import a <code>.glb</code> or <b>FBX</b>", vars) gives React
    nodes. Only <b>, <i> and <code> are understood, and a translation must keep the same tags. */
export function rich(key, vars) {
  const text = i18next.t(key, vars);
  const re = /<(b|i|code)>([\s\S]*?)<\/\1>/g;
  const out = [];
  let last = 0, m, n = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(React.createElement(m[1], m[1] === "b" ? { key: n++, style: { color: "var(--text)" } } : { key: n++ }, m[2]));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Marks an English string in a data table for extraction without translating it yet; the code that
    renders the table calls t() on it. (t(variable) is invisible to the key extractor, tn("...") is not.) */
export const tn = (s) => s;

export default i18next;
