#!/usr/bin/env node
/* i18n-wrap — find (and optionally wrap) the user-visible English strings in editor/ui/*.jsx that
   are not yet going through t().

     node scripts/i18n-wrap.mjs ui/modals.jsx            report only
     node scripts/i18n-wrap.mjs ui/modals.jsx --write    wrap what is safe to wrap, report the rest

   WHAT IT WRAPS (these cannot be wrong, whatever the language):
     • JSX text that is the whole content of its element:        <button>Save</button>
       (icons beside it are fine:                                 <button><I.Plus /> New</button>)
     • title / placeholder / aria-label / alt given as a string:  title="Click to edit"
     • either branch of a conditional that is all an element or attribute holds:
                                                                  {busy ? "Saving…" : "Save"}
     • the first argument of alert / confirm / prompt.
   WHAT IT ONLY REPORTS (a person has to restructure them, so a translator can reorder words):
     • text mixed with {expressions} or inline elements:          Painted · {n} strokes
     • template literals with words in them:                      `Delete "${name}"?`
     • table-like object properties (label / title / info / hint …): decide tn() or t() by hand.

   A component gets `const { t } = useTranslation();` (or `{ t: tr }` when it already has a `t`
   of its own); text outside a component uses the module-level T() from ./i18n.js.
   Never changes a string's meaning: the English text stays the key. */
import { parse } from "@babel/parser";
import fs from "node:fs";

const file = process.argv[2];
const WRITE = process.argv.includes("--write");
if (!file) { console.error("usage: i18n-wrap.mjs <file.jsx> [--write]"); process.exit(2); }

const src = fs.readFileSync(file, "utf8");
const ast = parse(src, { sourceType: "module", plugins: ["jsx"] });

const ATTRS = new Set(["title", "placeholder", "aria-label", "alt"]);
const TABLE_KEYS = new Set(["label", "title", "info", "hint", "sub", "desc", "description", "message", "msg", "text", "tip", "placeholder", "name"]);
const WORDY = /[A-Za-z]{3,}/;
const lineOf = (pos) => src.slice(0, pos).split("\n").length;

const edits = [];          // { start, end, text }
const manual = [];         // { line, kind, snippet }
const hookNeeded = new Map();   // top statement -> { body, name }
let usedT = false, usedHook = false;

const isFn = (n) => n && (n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression");

function patternNames(p, out) {
  if (!p) return;
  switch (p.type) {
    case "Identifier": out.add(p.name); break;
    case "AssignmentPattern": patternNames(p.left, out); break;
    case "RestElement": patternNames(p.argument, out); break;
    case "ArrayPattern": p.elements.forEach((e) => patternNames(e, out)); break;
    case "ObjectPattern": p.properties.forEach((x) => patternNames(x.value || x.argument, out)); break;
  }
}
// Names a function binds directly (params + var/let/const + nested function declarations).
function bindingsOf(fn) {
  const out = new Set();
  fn.params.forEach((p) => patternNames(p, out));
  const visit = (n) => {
    if (!n || typeof n.type !== "string") return;
    if (n !== fn && isFn(n)) { if (n.type === "FunctionDeclaration" && n.id) out.add(n.id.name); return; }
    if (n.type === "VariableDeclarator") patternNames(n.id, out);
    if (n.type === "CatchClause") patternNames(n.param, out);
    for (const k of Object.keys(n)) {
      if (k === "loc" || k === "extra") continue;
      const v = n[k];
      if (Array.isArray(v)) v.forEach(visit); else if (v && typeof v === "object") visit(v);
    }
  };
  visit(fn.body);
  return out;
}

// The top-level statement's function, if it is a component (capitalised name).
function topInfo(stmt) {
  let d = stmt;
  if (d.type === "ExportNamedDeclaration" || d.type === "ExportDefaultDeclaration") d = d.declaration;
  if (!d) return null;
  if (d.type === "FunctionDeclaration") return { fn: d, name: d.id && d.id.name };
  if (d.type === "VariableDeclaration" && d.declarations.length === 1) {
    const x = d.declarations[0];
    if (x.init && isFn(x.init) && x.id.type === "Identifier") return { fn: x.init, name: x.id.name };
  }
  return null;
}

const existingHook = (fn) => {
  const body = src.slice(fn.start, fn.end);
  const m = /const\s*\{\s*t(?:\s*:\s*(\w+))?\s*\}\s*=\s*useTranslation\(\)/.exec(body);
  return m ? (m[1] || "t") : null;
};

function walk(node, ctx) {
  if (!node || typeof node.type !== "string") return;

  let c = ctx;
  if (isFn(node)) c = { ...ctx, scopes: [...ctx.scopes, bindingsOf(node)] };

  switch (node.type) {
    case "JSXElement":
    case "JSXFragment": handleChildren(node, c); break;
    case "JSXAttribute": handleAttr(node, c); break;
    case "CallExpression": handleCall(node, c); break;
    case "ObjectProperty": handleProp(node, c); break;
  }

  for (const k of Object.keys(node)) {
    if (k === "loc" || k === "extra") continue;
    const v = node[k];
    if (Array.isArray(v)) v.forEach((x) => walk(x, c));
    else if (v && typeof v === "object") walk(v, c);
  }
}

// Which translate-function name is usable at this spot, or null (shadowed: a person decides).
function fnAt(ctx, node, kind) {
  if (!ctx.top) return null;
  if (!ctx.top.component) return "T";
  const name = ctx.top.hookName;
  // an inner function (below the component's own top) that re-binds the name hides the hook
  for (let i = 1; i < ctx.scopes.length; i++) if (ctx.scopes[i].has(name)) return null;
  if (!ctx.top.hasHook) hookNeeded.set(ctx.top.stmt, ctx.top);
  return name;
}

function wrapAt(ctx, node, text, kind, replaceFn) {
  const fn = fnAt(ctx, node, kind);
  if (!fn) { manual.push({ line: lineOf(node.start), kind: "shadowed t", snippet: text.slice(0, 80) }); return; }
  if (fn === "T") usedT = true; else usedHook = true;
  replaceFn(fn);
}

function handleChildren(el, ctx) {
  const kids = el.children || [];
  const tag = el.openingElement && el.openingElement.name;
  const tagName = tag && (tag.name || (tag.object && tag.object.name));
  if (tagName === "style" || tagName === "script") return;
  const meaningful = kids.filter((k) => !(k.type === "JSXText" && !/\S/.test(k.value)) && !(k.type === "JSXExpressionContainer" && k.expression.type === "JSXEmptyExpression"));
  const mixed = meaningful.some((k) => k.type === "JSXExpressionContainer" || k.type === "JSXFragment" || (k.type === "JSXElement" && !k.openingElement.selfClosing));
  const texts = meaningful.filter((k) => k.type === "JSXText");
  for (const t of texts) {
    const key = jsxKey(t.value);
    if (!WORDY.test(key)) continue;
    if (mixed) { manual.push({ line: lineOf(t.start), kind: "mixed text", snippet: key.slice(0, 80) }); continue; }
    const lead = /^[ \t]+\S/.test(t.value) ? " " : "";
    const trail = /\S[ \t]+$/.test(t.value) ? " " : "";
    wrapAt(ctx, t, key, "text", (fn) => edits.push({ start: t.start, end: t.end, text: `${lead}{${fn}(${JSON.stringify(key)})}${trail}` }));
  }
  // {cond ? "a" : "b"} as the whole content
  if (!mixed || meaningful.length === 1) {
    for (const k of meaningful) {
      if (k.type === "JSXExpressionContainer") wrapConditional(k.expression, ctx);
    }
  } else {
    for (const k of meaningful) {
      if (k.type === "JSXExpressionContainer" && hasCondWords(k.expression))
        manual.push({ line: lineOf(k.start), kind: "conditional in mixed content", snippet: src.slice(k.start, k.end).slice(0, 80) });
    }
  }
}

function jsxKey(value) {
  const lines = value.split(/\r\n|\n|\r/);
  const parts = [];
  lines.forEach((l, i) => {
    let s = l;
    if (i > 0) s = s.replace(/^[ \t]+/, "");
    if (i < lines.length - 1) s = s.replace(/[ \t]+$/, "");
    if (s) parts.push(s);
  });
  return parts.join(" ").trim();
}

const strWords = (n) => n && n.type === "StringLiteral" && WORDY.test(n.value);
function hasCondWords(n) {
  if (!n) return false;
  if (n.type === "ConditionalExpression") return strWords(n.consequent) || strWords(n.alternate) || hasCondWords(n.consequent) || hasCondWords(n.alternate);
  return false;
}
function wrapConditional(n, ctx) {
  if (!n || n.type !== "ConditionalExpression") return;
  for (const b of [n.consequent, n.alternate]) {
    if (strWords(b)) wrapAt(ctx, b, b.value, "cond", (fn) => edits.push({ start: b.start, end: b.end, text: `${fn}(${JSON.stringify(b.value)})` }));
    else wrapConditional(b, ctx);
  }
}

function handleAttr(a, ctx) {
  const name = a.name.type === "JSXIdentifier" ? a.name.name : null;
  const parentTag = null;
  if (!name) return;
  const isTranslatable = ATTRS.has(name);
  if (!isTranslatable) return;
  const v = a.value;
  if (!v) return;
  if (v.type === "StringLiteral") {
    if (!WORDY.test(v.value)) return;
    wrapAt(ctx, a, v.value, "attr", (fn) => edits.push({ start: v.start, end: v.end, text: `{${fn}(${JSON.stringify(v.value)})}` }));
  } else if (v.type === "JSXExpressionContainer") {
    wrapConditional(v.expression, ctx);
    if (v.expression.type === "TemplateLiteral" && v.expression.quasis.some((q) => WORDY.test(q.value.cooked || "")))
      manual.push({ line: lineOf(v.start), kind: `template in ${name}`, snippet: src.slice(v.start, v.end).slice(0, 80) });
  }
}

function handleCall(call, ctx) {
  const callee = call.callee;
  const nm = callee.type === "Identifier" ? callee.name
    : (callee.type === "MemberExpression" && callee.object.name === "window" && callee.property.name) || null;
  if (!["alert", "confirm", "prompt"].includes(nm)) return;
  const a = call.arguments[0];
  if (!a) return;
  if (a.type === "StringLiteral" && WORDY.test(a.value)) {
    wrapAt(ctx, a, a.value, "dialog", (fn) => edits.push({ start: a.start, end: a.end, text: `${fn}(${JSON.stringify(a.value)})` }));
  } else if (a.type === "TemplateLiteral" || a.type === "BinaryExpression") {
    manual.push({ line: lineOf(a.start), kind: `${nm}() text built from pieces`, snippet: src.slice(a.start, a.end).slice(0, 80) });
  }
}

function handleProp(p, ctx) {
  const key = p.key && (p.key.name || p.key.value);
  if (!TABLE_KEYS.has(key)) return;
  const v = p.value;
  if (v && v.type === "StringLiteral" && WORDY.test(v.value) && (v.value.trim().includes(" ") || /^[A-Z][a-z]{3,}/.test(v.value)))
    manual.push({ line: lineOf(v.start), kind: `table "${key}"`, snippet: JSON.stringify(v.value).slice(0, 80) });
}

// ── strays: multi-word string literals that never reach t() (--strays) ──
// Not wrapped automatically — a person decides whether it is user-visible. Skips what is
// obviously code: arguments of t/T/tn/tp/rich/console.*, JSX attributes that are not text,
// import sources, object keys, and strings with no space in them.
const STRAYS = process.argv.includes("--strays");
const SKIP_CALLEES = new Set(["t", "T", "tr", "tn", "tp", "rich", "require", "querySelector", "querySelectorAll", "getElementById", "addEventListener", "removeEventListener", "dispatchEvent", "CustomEvent", "setAttribute", "getItem", "setItem", "removeItem", "createElement", "Error", "fetch", "RegExp", "matchMedia", "import"]);
const SKIP_ATTRS = new Set(["className", "style", "key", "type", "value", "id", "name", "href", "src", "accept", "rel", "target", "role", "htmlFor", "viewBox", "d", "fill", "stroke", "transform", "points", "xmlns", "data-pick", "data-pickgrid", "autoComplete", "spellCheck"]);
function strays(node, parent, key) {
  if (!node || typeof node.type !== "string") return;
  if (node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration") return;
  if (node.type === "CallExpression") {
    const c = node.callee;
    const nm = c.type === "Identifier" ? c.name : (c.type === "MemberExpression" && c.property.name) || "";
    if (SKIP_CALLEES.has(nm) || (c.type === "MemberExpression" && c.object.name === "console")) return;
  }
  if (node.type === "JSXAttribute" && node.name.name && SKIP_ATTRS.has(node.name.name)) return;
  if (node.type === "BinaryExpression" && ["===", "!==", "==", "!="].includes(node.operator)) return;
  if (node.type === "SwitchCase") { for (const k of node.consequent) strays(k, node, "consequent"); return; }
  if ((node.type === "ObjectProperty" || node.type === "ObjectMethod") && key === "key") return;
  if (node.type === "StringLiteral" && /[A-Za-z]{3,}/.test(node.value) && /\s/.test(node.value.trim()) && !/^[\w\s,.-]*\/|^#|^(?:\.|https?:)/.test(node.value) && !/^[a-z][\w-]*( [a-z][\w-]*)*$/.test(node.value))
    manual.push({ line: lineOf(node.start), kind: "string", snippet: JSON.stringify(node.value).slice(0, 90) });
  if (node.type === "TemplateLiteral" && node.quasis.some((q) => /[A-Za-z]{3,}\s+[A-Za-z]{2,}/.test(q.value.cooked || "")))
    manual.push({ line: lineOf(node.start), kind: "template", snippet: src.slice(node.start, node.end).replace(/\s+/g, " ").slice(0, 90) });
  for (const k of Object.keys(node)) {
    if (k === "loc" || k === "extra") continue;
    const v = node[k];
    if (Array.isArray(v)) v.forEach((x) => strays(x, node, k)); else if (v && typeof v === "object") strays(v, node, k);
  }
}
if (STRAYS) {
  for (const stmt of ast.program.body) strays(stmt, null, "");
  manual.sort((a, b) => a.line - b.line);
  console.log(`${file}: ${manual.length} stray string(s)`);
  for (const m of manual) console.log(`  ${String(m.line).padStart(5)}  ${m.kind.padEnd(9)} ${m.snippet}`);
  process.exit(0);
}

// ── undefined: calls to t / tr / T / tn / tp / rich with nothing of that name in scope (--undef) ──
if (process.argv.includes("--undef")) {
  const names = new Set(["t", "tr", "T", "tn", "tp", "rich"]);
  const moduleScope = new Set();
  for (const st of ast.program.body) {
    if (st.type === "ImportDeclaration") st.specifiers.forEach((sp) => moduleScope.add(sp.local.name));
    const d = (st.type === "ExportNamedDeclaration" || st.type === "ExportDefaultDeclaration") ? st.declaration : st;
    if (d && d.type === "VariableDeclaration") d.declarations.forEach((x) => patternNames(x.id, moduleScope));
    if (d && d.type === "FunctionDeclaration" && d.id) moduleScope.add(d.id.name);
  }
  const bad = [];
  (function visit(node, scopes) {
    if (!node || typeof node.type !== "string") return;
    let sc = scopes;
    if (isFn(node)) sc = [...scopes, bindingsOf(node)];
    if (node.type === "CallExpression" && node.callee.type === "Identifier" && names.has(node.callee.name)) {
      const n = node.callee.name;
      if (!moduleScope.has(n) && !sc.some((x) => x.has(n))) bad.push({ line: lineOf(node.start), n });
    }
    for (const k of Object.keys(node)) {
      if (k === "loc" || k === "extra") continue;
      const v = node[k];
      if (Array.isArray(v)) v.forEach((x) => visit(x, sc)); else if (v && typeof v === "object") visit(v, sc);
    }
  })(ast.program, []);
  console.log(`${file}: ${bad.length} undefined call(s)`);
  for (const b of bad) console.log(`  ${String(b.line).padStart(5)}  ${b.n}() has no binding here`);
  process.exit(bad.length ? 1 : 0);
}

// ── run ──
for (const stmt of ast.program.body) {
  const info = topInfo(stmt);
  const top = { stmt, component: false, hasHook: false, hookName: "t", fn: null };
  if (info && info.name && /^[A-Z]/.test(info.name)) {
    top.component = true;
    top.fn = info.fn;
    const hook = existingHook(info.fn);
    if (hook) { top.hasHook = true; top.hookName = hook; }
    else if (bindingsOf(info.fn).has("t")) top.hookName = "tr";
    if (info.fn.body.type !== "BlockStatement") { top.component = false; top.exprBody = true; }
    else top.body = info.fn.body;
  }
  walk(stmt, { top, scopes: [info && info.fn ? bindingsOf(info.fn) : new Set()] });
  if (top.exprBody) manual.push({ line: lineOf(stmt.start), kind: "component with expression body: add the hook by hand", snippet: info.name });
}

// hooks
for (const top of hookNeeded.values()) {
  const decl = top.hookName === "t" ? "const { t } = useTranslation();" : `const { t: ${top.hookName} } = useTranslation();`;
  edits.push({ start: top.body.start + 1, end: top.body.start + 1, text: `\n  ${decl}` });
}

// imports
const imports = ast.program.body.filter((s) => s.type === "ImportDeclaration");
const lastImportEnd = imports.length ? imports[imports.length - 1].end : 0;
if ((usedHook || hookNeeded.size) && !/from\s+"react-i18next"/.test(src))
  edits.push({ start: lastImportEnd, end: lastImportEnd, text: '\nimport { useTranslation } from "react-i18next";' });
if (usedT) {
  const m = /import\s*\{([^}]*)\}\s*from\s*"\.\/i18n\.js";/.exec(src);
  if (!m) edits.push({ start: lastImportEnd, end: lastImportEnd, text: '\nimport { t as T } from "./i18n.js";' });
  else if (!/\bt as T\b/.test(m[1])) {
    const at = m.index + m[0].indexOf("{") + 1;
    edits.push({ start: at, end: at, text: " t as T," });
  }
}

console.log(`${file}: ${edits.length} edit(s), ${manual.length} for a person`);
if (WRITE && edits.length) {
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let out = src;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  fs.writeFileSync(file, out);
  console.log("written");
}
manual.sort((a, b) => a.line - b.line);
for (const m of manual) console.log(`  ${String(m.line).padStart(5)}  ${m.kind.padEnd(28)} ${m.snippet}`);
