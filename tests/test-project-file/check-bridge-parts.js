//check-bridge-parts — the editor's two bridges are split into parts (editor/src/bridge/*.js and
//editor/src/layer-bridge/*.js), and the parts of each share private names ONLY through one
//namespace object: P for the bridge, LBP for the layer-bridge (see each one's core.js header).
//
//THE FAILURE THIS GUARDS: a part calls `_someHelper()` that lives in ANOTHER part. Nothing
//complains at load — the call is inside a function — and the editor throws a ReferenceError
//only when that one gesture runs, maybe weeks later. So, statically, for every part:
//  · no unshadowed reference to a name that is a top-level declaration of a DIFFERENT part
//    (it must be `P.name`);
//  · every `P.name` used is exported — assigned at a part's TOP level — by exactly one part
//    (assignments inside functions are runtime state writes, not exports);
//  · no part reads, at LOAD time (outside any function), a P name a later part exports.
//
//Run: node tests/test-project-file/check-bridge-parts.js   (exit 0 = all pass)
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

//rollup (Vite's bundler) ships an ESTree parser; it's a transitive dep, so find it under pnpm's store.
function loadParser() {
  const store = path.join(ROOT, 'editor/node_modules/.pnpm');
  const dir = fs.existsSync(store) && fs.readdirSync(store).filter(d => /^rollup@\d/.test(d)).sort().pop();
  if (!dir) { console.log('check-bridge-parts: SKIPPED (no rollup in editor/node_modules — run pnpm install in editor/)'); process.exit(0); }
  return require(path.join(store, dir, 'node_modules/rollup/dist/parseAst.js')).parseAst;
}
const parseAst = loadParser();

const html = fs.readFileSync(path.join(ROOT, 'editor/index.html'), 'utf8');

let pass = 0, fail = 0;
function assert(cond, msg) { if (cond) pass++; else { fail++; console.error('  ✗ ' + msg); } }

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


//One split script set: `dir` under editor/src, sharing through identifier `ID`. `prelude` names
//are re-declared by every part on purpose (B, the guards' locals, the namespace itself).
function checkSplit(dir, ID, prelude) {
  const DIR = path.join(ROOT, 'editor/src', dir);
  const re = new RegExp('src="/editor/src/' + dir + '/([\\w-]+\\.js)"', 'g');
  const order = [...html.matchAll(re)].map(m => m[1]);   //load order = index.html's order
  const onDisk = fs.readdirSync(DIR).filter(f => f.endsWith('.js')).sort();
  assert(order.length && [...order].sort().join() === onDisk.join(),
    `index.html loads exactly the files in editor/src/${dir}/ (html: ${order.join(',')} · disk: ${onDisk.join(',')})`);

  const parts = order.filter(f => onDisk.includes(f)).map(f => {
    const src = fs.readFileSync(path.join(DIR, f), 'utf8');
    const body = iifeBody(parseAst(src));
    assert(!!body, `${dir}/${f} is one IIFE`);
    return { f: dir + '/' + f, src, body: body || [], top: body ? topDecls(body) : new Set() };
  });
  const skip = new Set(prelude.concat(ID));
  const owner = new Map(); //top-level name -> part
  for (const p of parts) for (const n of p.top) if (!skip.has(n)) owner.set(n, owner.has(n) ? owner.get(n) + ',' + p.f : p.f);
  for (const [n, o] of owner) assert(!o.includes(','), `${n} is declared at top level in only one part (${o})`);

  const exported = new Map(), uses = [];
  parts.forEach((p, idx) => {
    //Walk the IIFE's body with an EMPTY scope chain: the part's own top-level names (including
    //`var ${ID}`) are its top level, not shadowing.
    const w = function w(n, scopes, parent, key) {
      if (!n || typeof n.type !== 'string') return;
      if (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression') {
        const s = new Set(); n.params.forEach(q => pat(q, s));
        if (n.id && n.type === 'FunctionExpression') s.add(n.id.name);
        if (n.body.type === 'BlockStatement') hoist(n.body, s);
        n.params.forEach(q => w(q, [...scopes, s], n, 'params'));
        w(n.body, [...scopes, s], n, 'body');
        return;
      }
      if (n.type === 'CatchClause') { const s = new Set(); pat(n.param, s); w(n.body, [...scopes, s], n, 'body'); return; }
      if (n.type === 'MemberExpression' && !n.computed && n.object.type === 'Identifier' && n.object.name === ID &&
          !scopes.some(s => s.has(ID))) {
        const nm = n.property.name;
        const isExport = parent && parent.type === 'AssignmentExpression' && key === 'left' && scopes.length === 0;
        if (isExport) exported.set(nm, (exported.get(nm) || []).concat({ part: p.f, idx }));
        else uses.push({ nm, part: p.f, idx, loadTime: scopes.length === 0 });
      }
      if (n.type === 'Identifier') {
        if (parent && parent.type === 'MemberExpression' && key === 'property' && !parent.computed) return;
        if (parent && parent.type === 'Property' && key === 'key' && !parent.computed && !parent.shorthand) return;
        if (owner.has(n.name) && !p.top.has(n.name) && !scopes.some(s => s.has(n.name))) {
          const line = p.src.slice(0, n.start).split('\n').length;
          assert(false, `${p.f}:${line} uses ${n.name}, which lives in ${owner.get(n.name)} — write ${ID}.${n.name} (and export it there)`);
        }
        return;
      }
      for (const k in n) {
        if (k === 'start' || k === 'end' || k === 'type') continue;
        const v = n[k];
        if (Array.isArray(v)) v.forEach(c => w(c, scopes, n, k)); else if (v && typeof v === 'object') w(v, scopes, n, k);
      }
    };
    p.body.forEach(st => w(st, [], null, null));
  });

  for (const [nm, defs] of exported) assert(defs.length === 1, `${ID}.${nm} is exported once (found: ${defs.map(d => d.part).join(', ')})`);
  for (const u of uses) {
    const defs = exported.get(u.nm);
    assert(!!defs, `${u.part} uses ${ID}.${u.nm}, which no part exports`);
    if (defs && u.loadTime) assert(defs[0].idx <= u.idx, `${u.part} reads ${ID}.${u.nm} at LOAD time but ${defs[0].part} loads later`);
  }
  //A shared function/const is exported by the part that declares it. (Shared reassigned STATE has
  //no declaration at all — it lives only on the namespace — so it has no owner to match.)
  for (const [nm, defs] of exported) if (owner.has(nm)) assert(owner.get(nm) === defs[0].part, `${ID}.${nm} is exported by the part that declares it (${owner.get(nm)} vs ${defs[0].part})`);
  return { parts: parts.length, shared: exported.size };
}

const a = checkSplit('bridge', 'P', ['B']);
const b = checkSplit('layer-bridge', 'LBP', ['B', 'L']);
console.log(`${fail ? '✗' : '✓'} check-bridge-parts: ${pass} passed, ${fail} failed ` +
  `(bridge: ${a.parts} parts / ${a.shared} shared · layer-bridge: ${b.parts} parts / ${b.shared} shared)`);
process.exit(fail ? 1 : 0);
