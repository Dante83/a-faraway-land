//check-no-overrides — no editor file redefines a function another file put on window.ALandEditor.
//
//THE FAILURE THIS GUARDS: file A defines B.undo; file B saves it and assigns a wrapper; file C
//wraps that. Who wins is decided by <script> tag order, a missing file silently drops a link,
//and reading any one file tells you nothing about what Ctrl+Z does. The editor used to work
//that way (undo/redo, setMode/setTool/setToolValues, _fileStroke, the clipboard). Extending a
//bridge entry point now goes through an explicit extension point instead:
//  B.afterSetMode / afterSetTool / afterSetToolValues   (bridge/core.js)
//  B.addUndoRoute, B.setStrokeFiler                      (bridge/shortcuts.js)
//  B.blockClipboardWhen                                  (bridge/selection.js)
//
//So: every `B.name = function…` (B = window.ALandEditor under any of its aliases) must appear
//in ONE file only, and nothing may assign a function to a COMPUTED member (B[k] = function).
//Plain state fields (B.director = …, B.ui = …) are not functions and are not checked.
//
//Run: node tests/test-project-file/check-no-overrides.js   (exit 0 = all pass)
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const SRC = path.join(ROOT, 'editor/src');

function loadParser() {
  const store = path.join(ROOT, 'editor/node_modules/.pnpm');
  const dir = fs.existsSync(store) && fs.readdirSync(store).filter(d => /^rollup@\d/.test(d)).sort().pop();
  if (!dir) { console.log('check-no-overrides: SKIPPED (no rollup in editor/node_modules — run pnpm install in editor/)'); process.exit(0); }
  return require(path.join(store, dir, 'node_modules/rollup/dist/parseAst.js')).parseAst;
}
const parseAst = loadParser();

const files = [];
for (const d of ['', 'bridge', 'layer-bridge']) {
  for (const f of fs.readdirSync(path.join(SRC, d))) {
    if (f.endsWith('.js') && !f.endsWith('-worker.js')) files.push(path.join(d, f));
  }
}

let pass = 0, fail = 0;
function assert(cond, msg) { if (cond) pass++; else { fail++; console.error('  ✗ ' + msg); } }

//Is `node` an expression naming the editor namespace? `window.ALandEditor`, `ALandEditor`, or a
//local alias assigned from one of those (var B = window.ALandEditor).
function isNs(node, aliases) {
  if (!node) return false;
  if (node.type === 'Identifier') return aliases.has(node.name) || node.name === 'ALandEditor';
  //var B = window.ALandEditor = window.ALandEditor || {}   /   var B = window.ALandEditor || {}
  if (node.type === 'AssignmentExpression') return isNs(node.left, aliases);
  if (node.type === 'LogicalExpression') return isNs(node.left, aliases);
  return node.type === 'MemberExpression' && !node.computed && node.property.name === 'ALandEditor' &&
    node.object.type === 'Identifier' && node.object.name === 'window';
}
const isFn = (n) => n && (n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression');

const definedIn = new Map(); //name -> Set(files)
for (const rel of files) {
  const src = fs.readFileSync(path.join(SRC, rel), 'utf8');
  const ast = parseAst(src);
  const aliases = new Set();
  (function walk(n, parent) {
    if (!n || typeof n.type !== 'string') return;
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && isNs(n.init, new Set())) aliases.add(n.id.name);
    if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression' && isNs(n.left.object, aliases) && isFn(n.right)) {
      const line = src.slice(0, n.start).split('\n').length;
      if (n.left.computed) assert(false, `${rel}:${line} assigns a function to a computed ALandEditor member — use an extension point`);
      else {
        const name = n.left.property.name;
        if (!definedIn.has(name)) definedIn.set(name, new Set());
        definedIn.get(name).add(rel);
      }
    }
    for (const k in n) {
      if (k === 'start' || k === 'end' || k === 'type') continue;
      const v = n[k];
      if (Array.isArray(v)) v.forEach(c => walk(c, n)); else if (v && typeof v === 'object') walk(v, n);
    }
  })(ast, null);
}
for (const [name, where] of definedIn) {
  assert(where.size === 1, `B.${name} is defined in ${where.size} files (${[...where].join(', ')}) — one file owns it; others extend it through an extension point`);
}
console.log(`${fail ? '✗' : '✓'} check-no-overrides: ${pass} passed, ${fail} failed (${files.length} files, ${definedIn.size} B functions)`);
process.exit(fail ? 1 : 0);
