//check-bridge-parts — the editor bridge is split across editor/src/bridge/*.js, and parts share
//private names ONLY through the namespace P (see the header of bridge/core.js).
//
//THE FAILURE THIS GUARDS: a part calls `_someHelper()` that lives in ANOTHER part. Nothing
//complains at load — the call is inside a function — and the editor throws a ReferenceError
//only when that one gesture runs, maybe weeks later. So, statically, for every part:
//  · no unshadowed reference to a name that is a top-level declaration of a DIFFERENT part
//    (it must be `P.name`);
//  · every `P.name` read is exported (`P.name = …`) by exactly one part;
//  · no part loads before a part whose P names it reads at LOAD time (outside any function).
//
//Run: node tests/test-project-file/check-bridge-parts.js   (exit 0 = all pass)
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const DIR = path.join(ROOT, 'editor/src/bridge');

//rollup (Vite's bundler) ships an ESTree parser; it's a transitive dep, so find it under pnpm's store.
function loadParser() {
  const store = path.join(ROOT, 'editor/node_modules/.pnpm');
  const dir = fs.existsSync(store) && fs.readdirSync(store).filter(d => /^rollup@\d/.test(d)).sort().pop();
  if (!dir) { console.log('check-bridge-parts: SKIPPED (no rollup in editor/node_modules — run pnpm install in editor/)'); process.exit(0); }
  return require(path.join(store, dir, 'node_modules/rollup/dist/parseAst.js')).parseAst;
}
const parseAst = loadParser();

//Load order is index.html's order.
const html = fs.readFileSync(path.join(ROOT, 'editor/index.html'), 'utf8');
const order = [...html.matchAll(/src="\/editor\/src\/bridge\/([\w-]+\.js)"/g)].map(m => m[1]);

let pass = 0, fail = 0;
function assert(cond, msg) { if (cond) pass++; else { fail++; console.error('  ✗ ' + msg); } }

const onDisk = fs.readdirSync(DIR).filter(f => f.endsWith('.js')).sort();
assert(order.length && [...order].sort().join() === onDisk.join(),
  'index.html loads exactly the files in editor/src/bridge/ (html: ' + order.join(',') + ' · disk: ' + onDisk.join(',') + ')');

function iifeBody(ast) {
  for (const st of ast.body) { const e = st.expression; if (e && e.type === 'CallExpression' && e.callee.type === 'FunctionExpression') return e.callee.body.body; }
  return null;
}
function topDecls(body) {
  const s = new Set();
  for (const st of body) {
    if (st.type === 'FunctionDeclaration') s.add(st.id.name);
    if (st.type === 'VariableDeclaration') st.declarations.forEach(d => d.id.type === 'Identifier' && s.add(d.id.name));
  }
  return s;
}
function pat(p, s) {
  if (!p) return;
  if (p.type === 'Identifier') s.add(p.name);
  else if (p.type === 'AssignmentPattern') pat(p.left, s);
  else if (p.type === 'RestElement') pat(p.argument, s);
  else if (p.type === 'ArrayPattern') p.elements.forEach(e => pat(e, s));
  else if (p.type === 'ObjectPattern') p.properties.forEach(q => pat(q.type === 'RestElement' ? q.argument : q.value, s));
}
function hoist(body, s) {
  (function h(n) {
    if (!n || typeof n.type !== 'string') return;
    if (n.type === 'VariableDeclaration') n.declarations.forEach(d => pat(d.id, s));
    if (n.type === 'FunctionDeclaration') { s.add(n.id.name); return; }
    if (n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression') return;
    for (const k in n) { if (k === 'start' || k === 'end') continue; const v = n[k]; if (Array.isArray(v)) v.forEach(h); else if (v && typeof v === 'object') h(v); }
  })(body);
}

const parts = order.filter(f => onDisk.includes(f)).map(f => {
  const src = fs.readFileSync(path.join(DIR, f), 'utf8');
  const ast = parseAst(src);
  const body = iifeBody(ast);
  assert(!!body, f + ' is one IIFE');
  return { f, src, ast, body: body || [], top: body ? topDecls(body) : new Set() };
});
const owner = new Map(); //top-level name -> part
for (const p of parts) for (const n of p.top) if (n !== 'B' && n !== 'P') owner.set(n, owner.has(n) ? owner.get(n) + ',' + p.f : p.f);

const exported = new Map(), reads = [];
parts.forEach((p, idx) => {
  //Walk the IIFE's body with an EMPTY scope chain: its own top-level `var P` / helpers are the
  //part's top level, not shadowing.
  const w = function w(n, scopes, inFn, parent, key) {
    if (!n || typeof n.type !== 'string') return;
    if (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression') {
      const s = new Set(); n.params.forEach(q => pat(q, s));
      if (n.id && n.type === 'FunctionExpression') s.add(n.id.name);
      if (n.body.type === 'BlockStatement') hoist(n.body, s);
      n.params.forEach(q => w(q, [...scopes, s], true, n, 'params'));
      w(n.body, [...scopes, s], true, n, 'body');
      return;
    }
    if (n.type === 'CatchClause') { const s = new Set(); pat(n.param, s); w(n.body, [...scopes, s], inFn, n, 'body'); return; }
    if (n.type === 'MemberExpression' && !n.computed && n.object.type === 'Identifier' && n.object.name === 'P' &&
        !scopes.some(s => s.has('P'))) {
      const nm = n.property.name;
      if (parent && parent.type === 'AssignmentExpression' && key === 'left') exported.set(nm, (exported.get(nm) || []).concat({ part: p.f, idx }));
      else reads.push({ nm, part: p.f, idx, loadTime: !inFn });
    }
    if (n.type === 'Identifier') {
      if (parent && parent.type === 'MemberExpression' && key === 'property' && !parent.computed) return;
      if (parent && parent.type === 'Property' && key === 'key' && !parent.computed && !parent.shorthand) return;
      if (owner.has(n.name) && !p.top.has(n.name) && !scopes.some(s => s.has(n.name))) {
        const line = p.src.slice(0, n.start).split('\n').length;
        assert(false, `${p.f}:${line} uses ${n.name}, which lives in ${owner.get(n.name)} — write P.${n.name} (and export it there)`);
      }
      return;
    }
    for (const k in n) {
      if (k === 'start' || k === 'end' || k === 'type') continue;
      const v = n[k];
      if (Array.isArray(v)) v.forEach(c => w(c, scopes, inFn, n, k)); else if (v && typeof v === 'object') w(v, scopes, inFn, n, k);
    }
  };
  p.body.forEach(st => w(st, [], false, null, null));
});

for (const [nm, defs] of exported) assert(defs.length === 1, `P.${nm} is exported once (found: ${defs.map(d => d.part).join(', ')})`);
for (const r of reads) {
  const defs = exported.get(r.nm);
  assert(!!defs, `${r.part} reads P.${r.nm}, which no part exports`);
  if (defs && r.loadTime) assert(defs[0].idx <= r.idx, `${r.part} reads P.${r.nm} at LOAD time but ${defs[0].part} loads later`);
}
for (const [nm, defs] of exported) assert(owner.get(nm) === defs[0].part, `P.${nm} is exported by the part that declares it (${owner.get(nm)} vs ${defs[0].part})`);

console.log(`${fail ? '✗' : '✓'} check-bridge-parts: ${pass} passed, ${fail} failed (${parts.length} parts, ${exported.size} shared names)`);
process.exit(fail ? 1 : 0);
