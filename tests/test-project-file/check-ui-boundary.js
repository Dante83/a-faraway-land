//check-ui-boundary — the two dependency boundaries around the editor bridge.
//
//1. The React UI (editor/ui/*.jsx, ES modules) talks to the bridge through its PUBLIC surface only: no
//   ALandEditor._private members, and no reaching through it into the director's or the layer
//   store's private fields (B.director._x, B.layers._x). It used to do this ~110 times, which
//   meant any rename inside the bridge could break a panel with no error until someone opened
//   it. Need something new? Add a public method or getter on the bridge, next to the state.
//2. The runtime library (src/js) never reaches for the editor (window.ALandEditor). It ships in
//   builds where there is no editor; anything the editor wants to offer it is handed IN (e.g.
//   NavmeshRuntime.setDebugHost).
//
//Comments and strings are stripped first, so prose may still mention these names.
//
//Run: node tests/test-project-file/check-ui-boundary.js   (exit 0 = all pass)
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
function assert(cond, msg) { if (cond) pass++; else { fail++; console.error('  ✗ ' + msg); } }

//Blank comments and string/template bodies, keeping newlines so line numbers still line up.
function code(s) {
  const keepLines = (m) => m.replace(/[^\n]/g, ' ');
  return s.replace(/\/\*[\s\S]*?\*\//g, keepLines)
          .replace(/(^|[^:\\])\/\/[^\n]*/g, (m, p) => p + keepLines(m.slice(p.length)))
          .replace(/'(?:\\.|[^'\\\n])*'/g, keepLines)
          .replace(/"(?:\\.|[^"\\\n])*"/g, keepLines);
}
const lineAt = (s, i) => s.slice(0, i).split('\n').length;

function walk(dir, ext) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'vendor' && e.name !== 'node_modules') out.push(...walk(p, ext)); }
    else if (ext.some(x => e.name.endsWith(x))) out.push(p);
  }
  return out;
}

//--- 1. the UI ---------------------------------------------------------------------------
const uiFiles = walk(path.join(ROOT, 'editor/ui'), ['.jsx', '.js']);
for (const f of uiFiles) {
  const rel = path.relative(ROOT, f);
  const src = code(fs.readFileSync(f, 'utf8'));
  //Every local name bound to the bridge: const B = window.ALandEditor (and friends).
  const aliases = new Set(['ALandEditor']);
  for (const m of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:window\.)?ALandEditor\b/g)) aliases.add(m[1]);
  const roots = [...aliases].map(a => a.replace(/\$/g, '\\$')).join('|');
  const re = new RegExp('(?:\\bwindow\\.|(?<![\\w$.]))(' + roots + ')\\.(?:(director|layers)\\.)?(_[A-Za-z0-9_$]+)', 'g');
  let found = 0;
  for (const m of src.matchAll(re)) {
    found++;
    assert(false, `${rel}:${lineAt(src, m.index)} reaches a private bridge member (${m[0].replace(/^window\./, '')}) — add a public accessor`);
  }
  if (!found) pass++;
}

//--- 1b. the UI stays ES modules -----------------------------------------------------------
//It used to be text/babel scripts sharing one global scope (window.X = X between files), which
//let a later file silently replace an earlier file's function. Share through import/export.
{
  const html = fs.readFileSync(path.join(ROOT, 'editor/index.html'), 'utf8');
  assert(!/type="text\/babel"/.test(html) && !/@babel\/standalone/.test(html), 'editor/index.html loads no text/babel scripts / Babel standalone');
  assert(/<script type="module" src="\/editor\/ui\/main\.jsx"><\/script>/.test(html), 'editor/index.html enters the UI through the editor/ui/main.jsx module');
  for (const f of uiFiles) {
    const src = code(fs.readFileSync(f, 'utf8'));
    const m = /^window\.([A-Za-z_$][\w$]*)\s*=\s*\1\s*;/m.exec(src);
    assert(!m, `${path.relative(ROOT, f)}:${m ? lineAt(src, m.index) : 0} shares ${m && m[1]} through window — export it instead`);
  }
}

//--- 2. the runtime ----------------------------------------------------------------------
const rtFiles = walk(path.join(ROOT, 'src/js'), ['.js']);
for (const f of rtFiles) {
  const src = code(fs.readFileSync(f, 'utf8'));
  const m = /\bALandEditor\b/.exec(src);
  assert(!m, `${path.relative(ROOT, f)}:${m ? lineAt(src, m.index) : 0} refers to ALandEditor — the runtime must not depend on the editor; have the editor hand it what it needs`);
}

console.log(`${fail ? '✗' : '✓'} check-ui-boundary: ${pass} passed, ${fail} failed (${uiFiles.length} UI files, ${rtFiles.length} runtime files)`);
process.exit(fail ? 1 : 0);
