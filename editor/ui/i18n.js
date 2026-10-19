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
  { code: "es", name: "Español" },
  // Pseudo-locale: accented, ~40% longer English. Finds strings that were never extracted and
  // layouts that break on long text, without waiting for a real translation. Dev builds only.
  ...(import.meta.env && import.meta.env.DEV ? [{ code: "xx", name: "Pseudo (dev)" }] : [])
];

const STORE_KEY = "aland.locale";
const SOURCE = "en";

export function readLocale() {
  try {
    const code = window.localStorage.getItem(STORE_KEY) || SOURCE;
    return LANGUAGES.some((l) => l.code === code) ? code : SOURCE;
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
  if (typeof document !== "undefined") document.documentElement.lang = code === "xx" ? SOURCE : code;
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
  if (!LANGUAGES.some((l) => l.code === code)) return;
  await loadBundle(code);
  writeLocale(code);
  await i18next.changeLanguage(code);
  applyLang(code);
}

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
