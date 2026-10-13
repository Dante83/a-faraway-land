//check-editor-scopes — every `B` in the editor sources must have a binding in scope.
//
//WHY THIS EXISTS. The editor sources are single IIFEs with NO module-scope `B`; each function
//opens with its own `var B = window.ALandEditor;`. That is a deliberate style (the bridge is
//swapped wholesale at boot, and a captured module-level alias would go stale), but it has one
//sharp edge: forget the line and you get a ReferenceError that only fires when that function
//is actually called.
//
//`_preservePristineHeight` in save.js shipped without it. It runs once per height tile at the
//top of _bakeHeightPyramid, so it threw on the FIRST tile of every Bake & Export, rejected the
//whole chain, and took the tiles AND all four derived subsystems (sound/water/lighting/navmesh)
//down with it. The symptom was a project that carried days of authoring, compiled cleanly, and
//shipped the flat scaffold — see the "tiles are the flat scaffold" note in dist-build-triage,
//which blamed the exporter never running when in truth it ran and died at line one.
//
//These files are far too large to audit by eye, and the failure is invisible until the exact
//path runs. So: a scope scan. It is a heuristic, not a parser — it brace-matches function
//bodies and checks each `B.` / `B[` use against the declarations and parameters of its
//enclosing scopes. That is enough for the one pattern this codebase uses, and it is allowed
//to be conservative: a false positive costs one `var B` line, a false negative costs a bake.
//
//Run: node tests/test-project-file/check-editor-scopes.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const FILES = [
  'editor/src/save.js',
  ...fs.readdirSync(path.resolve(ROOT, 'editor/src/bridge')).filter(f => f.endsWith('.js')).sort().map(f => 'editor/src/bridge/' + f),
  ...fs.readdirSync(path.resolve(ROOT, 'editor/src/layer-bridge')).filter(f => f.endsWith('.js')).sort().map(f => 'editor/src/layer-bridge/' + f),
  'editor/src/compile.js',
  'editor/src/project.js',
  'editor/src/project-file.js'
].filter(f => fs.existsSync(path.resolve(ROOT, f)));

let pass = 0, fail = 0;
function assert(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }

//Blank out comments and string/template bodies so a `B.` inside prose or a message cannot be
//mistaken for code. Length is preserved where it matters only for the reported line number,
//which we take from the untouched source, so plain removal is fine.
function code(s){
  return s.replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/[^\n]*/g, '')
          .replace(/'(?:\\.|[^'\\])*'/g, "''")
          .replace(/"(?:\\.|[^"\\])*"/g, '""')
          .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

//Every function in the file, with the span of its body. Brace matching skips strings and
//comments, which is the only way `{` inside a regex-ish string does not derail the count.
function functions(src){
  const out = [];
  const re = /function\s*([A-Za-z0-9_$]*)\s*\(([^)]*)\)/g;
  let m;
  while((m = re.exec(src))){
    const open = src.indexOf('{', m.index + m[0].length - 1);
    if(open < 0) continue;
    let depth = 0, j = open, str = null, cmt = null;
    for(; j < src.length; j++){
      const c = src[j], n = src[j + 1];
      if(cmt === 'line'){ if(c === '\n') cmt = null; continue; }
      if(cmt === 'block'){ if(c === '*' && n === '/'){ cmt = null; j++; } continue; }
      if(str){ if(c === '\\'){ j++; continue; } if(c === str) str = null; continue; }
      if(c === '/' && n === '/'){ cmt = 'line'; j++; continue; }
      if(c === '/' && n === '*'){ cmt = 'block'; j++; continue; }
      if(c === '"' || c === "'" || c === '`'){ str = c; continue; }
      if(c === '{') depth++;
      else if(c === '}'){ depth--; if(depth === 0) break; }
    }
    out.push({name: m[1] || '(anonymous)', params: m[2], start: m.index, bodyStart: open, end: j});
  }
  return out;
}

//A scope's OWN text: its body minus every nested function body. Without this subtraction the
//file-level IIFE looks like it declares B — because dozens of its children do — and it
//silently vouches for every function in the file.
function ownText(src, fns, g){
  const inner = fns.filter(h => h !== g && h.start > g.start && h.end <= g.end);
  const outer = inner.filter(h => !inner.some(k => k !== h && k.start < h.start && k.end > h.end))
                     .sort((a, b) => a.start - b.start);
  let out = '', cur = g.bodyStart;
  for(const h of outer){ out += src.slice(cur, h.start); cur = h.end + 1; }
  return code(out + src.slice(cur, g.end + 1));
}

//`var B`, `let B`, `const B`, a `B` parameter, or a catch/for binding — anything that makes
//the identifier resolvable inside this scope.
function binds(g, own){
  if(/(^|,)\s*B\s*(,|$)/.test(g.params)) return true;
  return /\b(?:var|let|const)\s+B\b/.test(own);
}

//The check itself, over source text. Returns the offending functions, outermost-first.
function offenders(src){
  const fns = functions(src);
  const own = new Map(fns.map(f => [f, ownText(src, fns, f)]));
  const bad = [];
  for(const f of fns){
    if(!/\bB\s*[.[]/.test(own.get(f))) continue;          //no direct use in this scope
    const resolved = fns.some(g =>
      g.start <= f.start && g.end >= f.end && binds(g, own.get(g)));
    if(!resolved) bad.push(f);
  }
  //Report only the OUTERMOST offender in each nest. A missing `var B` in a named function
  //makes every callback inside it unresolved too, and listing all of them buries the one
  //line you actually have to add — the real case reported four entries for one bug.
  return bad
    .filter(f => !bad.some(g => g !== f && g.start < f.start && g.end > f.end))
    .map(f => ({name: f.name, line: src.slice(0, f.start).split('\n').length}));
}

console.log('--- every `B` reference resolves to a binding ---');
FILES.forEach(rel => {
  const bad = offenders(fs.readFileSync(path.resolve(ROOT, rel), 'utf8'));
  assert(bad.length === 0,
    rel + ': ' + bad.length + ' function(s) use B with no binding in scope — ' +
    bad.map(b => b.name + '() at line ' + b.line).join(', ') +
    '. Add `var B = window.ALandEditor;` at the top of each.');
});

//--- the scanner must actually be able to fail --------------------------------------------
//A guard that cannot fire is worse than no guard: it reports green forever. Feed it the two
//shapes that matter and check it calls them correctly.
console.log('--- the scanner itself ---');
{
  const names = (src) => offenders(src).map(f => f.name);

  //The exact shape of the shipped bug: a sibling function that forgot its alias, inside an
  //IIFE whose OTHER functions all have one.
  const buggy = names(
    '(function(){\n' +
    '  function good(){ var B = window.ALandEditor; return B.thing; }\n' +
    '  function bad(lod){ return B.hasPristineHeight(lod); }\n' +
    '})();\n');
  assert(buggy.length === 1 && buggy[0] === 'bad',
    'the scanner FLAGS a sibling function missing its `var B` (got: ' + JSON.stringify(buggy) + ')');

  //...and does not cry wolf on the legitimate ways B is already in scope.
  const clean = names(
    '(function(){\n' +
    '  function own(){ var B = window.ALandEditor; return B.a; }\n' +
    '  function param(B){ return B.b; }\n' +           //_referencedAssetIds(B) is this shape
    '  function closure(){\n' +
    '    var B = window.ALandEditor;\n' +
    '    return [1].map(function(){ return B.c; });\n' + //inherited from the enclosing scope
    '  }\n' +
    '  function prose(){ /* B.nothing here */ return "B.also not"; }\n' +
    '})();\n');
  assert(clean.length === 0,
    'the scanner does NOT flag own-var / parameter / closure / comment+string cases (got: ' +
    JSON.stringify(clean) + ')');
}

console.log((fail ? '\u2717 ' : '\u2713 ') + 'check-editor-scopes: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
