#!/usr/bin/env node
/* check-i18n — the editor UI's translation check (pnpm check-i18n).

     node scripts/check-i18n.mjs                 run every check
     node scripts/check-i18n.mjs --template out.json   also write { "English": "English", … } for a translator
     node scripts/check-i18n.mjs --where out.json      also write { "English": "file:line" }, so a translator can see the context

   1. EXTRACT  every English string the UI can show: the argument of t() / T() / tn() / tp() / rich(),
               the label / options of the shared controls (Slider, Seg, …), and the hotkey registry.
   2. WRAP     no JSX text / title / placeholder / alert is left outside t()        (i18n-wrap.mjs)
   3. SCOPE    no t() call where nothing named t is in scope — the build cannot see it   (--undef)
   4. LOCALES  ui/locales/<code>.json: a translation keeps the SAME {placeholders} and <b>/<code>
               tags as its English key, and no key is stale. Missing keys only report a percentage
               (a half-translated language is fine: the English shows through).

   Exit status is non-zero for 2, 3 and the placeholder / tag part of 4. */
import { parse } from "@babel/parser";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const ui = path.join(here, "..", "ui");
const src = path.join(here, "..", "src");
const wrap = path.join(here, "i18n-wrap.mjs");
const WORDY = /[A-Za-z]{3,}/;

let failures = 0;
const fail = (m) => { failures++; console.error("✗ " + m); };

// ── 1. extract ───────────────────────────────────────────────────────────────────────────
const keys = new Map();   // key -> first "file:line"
const add = (k, where) => { if (typeof k === "string" && k.trim() && !keys.has(k)) keys.set(k, where); };

const TFN = new Set(["t", "T", "tr", "tn", "rich"]);
const OPT_CONSTS = /(_OPTS|_AXES|_REGIONS|_SAMPLES|_COMBINES)$/;
const ABBR = { Sub: "Subtract", Isect: "Intersect", Contig: "Contiguous", Vert: "Vertex", Var: "Variation", Temp: "Temperature", Int: "Intensity", Rough: "Roughness", Metal: "Metalness", AO: "Ambient occlusion" };
const abbrText = (s) => s.replace(/\.$/, "");
const abbrFull = (s) => { let hit = false; const full = abbrText(s).split(" ").map((w) => (ABBR[w] ? (hit = true, ABBR[w]) : w)).join(" "); return hit ? full : null; };

const strOf = (n) => (n && n.type === "StringLiteral") ? n.value
  : (n && n.type === "TemplateLiteral" && n.expressions.length === 0) ? n.quasis[0].value.cooked : null;

function collectStrings(n, where, asLabel) {
  if (!n) return;
  switch (n.type) {
    case "StringLiteral": case "TemplateLiteral": { const v = strOf(n); if (v != null) { add(abbrText(v), where); const f = abbrFull(v); if (f) add(f, where); } break; }
    case "ArrayExpression": n.elements.forEach((e) => collectStrings(e, where, asLabel)); break;
    case "ConditionalExpression": collectStrings(n.consequent, where, asLabel); collectStrings(n.alternate, where, asLabel); break;
    case "LogicalExpression": collectStrings(n.right, where, asLabel); break;
    case "ObjectExpression": {
      const get = (k) => n.properties.find((p) => p.key && (p.key.name === k || p.key.value === k));
      const label = get("label"), title = get("title"), value = get("value");
      if (label) collectStrings(label.value, where, true);
      if (title) collectStrings(title.value, where, true);
      if (value && !label) collectStrings(value.value, where, true);
      break;
    }
    default: break;   // calls (t(...) is counted where it is), identifiers, spreads
  }
}

function walkFile(file) {
  const code = fs.readFileSync(file, "utf8");
  const ast = parse(code, { sourceType: "module", plugins: ["jsx"] });
  const rel = path.relative(path.join(here, ".."), file);
  const at = (n) => `${rel}:${code.slice(0, n.start).split("\n").length}`;
  const visit = (n) => {
    if (!n || typeof n.type !== "string") return;
    if (n.type === "CallExpression" && n.callee.type === "Identifier") {
      const nm = n.callee.name;
      if (TFN.has(nm)) { const v = strOf(n.arguments[0]); if (v != null && WORDY.test(v)) add(v, at(n)); }
      if (nm === "tp") for (const i of [0, 1]) { const v = strOf(n.arguments[i]); if (v != null) add(v, at(n)); }
    }
    if (n.type === "JSXAttribute" && n.name.name) {
      const a = n.name.name, v = n.value;
      if (a === "label" || a === "options") {
        if (v && v.type === "StringLiteral") collectStrings(v, at(n));
        else if (v && v.type === "JSXExpressionContainer") collectStrings(v.expression, at(n));
      }
    }
    if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && OPT_CONSTS.test(n.id.name)) collectStrings(n.init, at(n));
    // any {value, title|label} object lists a pill whose text is its value
    if (n.type === "ObjectExpression") {
      const has = (k) => n.properties.some((p) => p.key && (p.key.name === k || p.key.value === k));
      if (has("value") && (has("title") || has("label"))) collectStrings(n, at(n));
    }
    for (const k of Object.keys(n)) {
      if (k === "loc" || k === "extra") continue;
      const c = n[k];
      if (Array.isArray(c)) c.forEach(visit); else if (c && typeof c === "object") visit(c);
    }
  };
  visit(ast.program);
}

const uiFiles = fs.readdirSync(ui).filter((f) => /\.(jsx|js)$/.test(f) && f !== "i18n.js" && f !== "docs-content.js").map((f) => path.join(ui, f));
for (const f of uiFiles) {
  try { walkFile(f); } catch (e) { fail(`${path.basename(f)}: cannot parse (${e.message})`); }
}
// The hotkey registry is a classic script, so read its labels directly.
{
  const f = path.join(src, "hotkeys.js");
  const code = fs.readFileSync(f, "utf8");
  for (const m of code.matchAll(/\blabel:\s*'((?:[^'\\]|\\.)*)'/g)) add(m[1].replace(/\\'/g, "'"), "src/hotkeys.js");
  for (const m of code.matchAll(/\bgroup:\s*'((?:[^'\\]|\\.)*)'/g)) add(m[1], "src/hotkeys.js");
}
console.log(`${keys.size} translatable strings found`);

// ── 2 + 3. wrap / scope ──────────────────────────────────────────────────────────────────
for (const f of uiFiles.filter((x) => x.endsWith(".jsx"))) {
  const name = path.basename(f);
  const w = spawnSync(process.execPath, [wrap, f], { encoding: "utf8" });
  const first = (w.stdout || "").split("\n")[0] || "";
  const m = /(\d+) edit\(s\), (\d+) for a person/.exec(first);
  if (!m) fail(`${name}: i18n-wrap failed: ${(w.stderr || first).trim().slice(0, 200)}`);
  else if (+m[1] > 0) fail(`${name}: ${m[1]} string(s) not wrapped in t() — run: node scripts/i18n-wrap.mjs ui/${name} --write`);
  const u = spawnSync(process.execPath, [wrap, f, "--undef"], { encoding: "utf8" });
  if (u.status !== 0) fail(`${name}: t() used where it is not defined:\n${(u.stdout || "").split("\n").slice(1).join("\n")}`);
}

// ── 4. locales ───────────────────────────────────────────────────────────────────────────
const tokens = (s, re) => (s.match(re) || []).slice().sort().join("|");
const PH = /\{\w+\}/g, TAG = /<\/?(?:b|i|code)>/g;
const locDir = path.join(ui, "locales");
if (fs.existsSync(locDir)) {
  for (const f of fs.readdirSync(locDir).filter((n) => n.endsWith(".json") && !n.startsWith("_"))) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(locDir, f), "utf8")); } catch (e) { fail(`locales/${f}: bad JSON: ${e.message}`); continue; }
    let done = 0, stale = 0;
    for (const [k, v] of Object.entries(j)) {
      if (!keys.has(k)) { stale++; continue; }
      if (typeof v !== "string" || !v.trim()) continue;
      done++;
      if (tokens(k, PH) !== tokens(v, PH)) fail(`locales/${f}: placeholders differ for “${k.slice(0, 60)}” → “${v.slice(0, 60)}”`);
      if (tokens(k, TAG) !== tokens(v, TAG)) fail(`locales/${f}: <b>/<code> tags differ for “${k.slice(0, 60)}”`);
    }
    const pct = keys.size ? Math.round((done / keys.size) * 100) : 100;
    console.log(`locales/${f}: ${done}/${keys.size} translated (${pct}%)${stale ? `, ${stale} stale key(s)` : ""}`);
  }
}

const ti = process.argv.indexOf("--template");
if (ti > 0 && process.argv[ti + 1]) {
  const out = {};
  for (const k of [...keys.keys()].sort()) out[k] = k;
  fs.writeFileSync(process.argv[ti + 1], JSON.stringify(out, null, 2) + "\n");
  console.log(`wrote ${process.argv[ti + 1]}`);
}

const wi = process.argv.indexOf("--where");
if (wi > 0 && process.argv[wi + 1]) {
  const out = {};
  for (const k of [...keys.keys()].sort()) out[k] = keys.get(k);
  fs.writeFileSync(process.argv[wi + 1], JSON.stringify(out, null, 2) + "\n");
  console.log(`wrote ${process.argv[wi + 1]}`);
}

console.log(failures ? `${failures} problem(s)` : "i18n OK");
process.exit(failures ? 1 : 0);
