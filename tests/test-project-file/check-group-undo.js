//check-group-undo — one Ctrl+Z reverts BOTH halves of a cross-layer action.
//
//Some user actions edit two layers at once. Placing a tree that declares a ground shape files a
//'place' op on the objects layer AND a derived 'bake' op on the auto-managed 'Object shaping'
//terrain layer; a geometry cut carries the coverage it cut on its texture layers the same way.
//The two are tied by a GROUP: the derived half stores `group = primary.action`.
//
//THE BUG THIS PINS (2026-08-07): the tie was one-directional. The primary op carried no `group`
//of its own, so `undoActive` saw `op.group == null`, skipped `_popGroup` entirely, and popped
//only its own half. Undoing a tree took the tree away and left its mound standing in the
//terrain — and since the mound is real height data, the navmesh, the water solve and the export
//all kept it too. Redo had the mirror hole: it looked for members under `op.group` (null) and
//re-appended nothing, so the group could never come back either.
//
//The fix is that a group is NAMED by its primary's action number: an op with no `group` of its
//own IS the group, so the id to sweep is `op.group != null ? op.group : op.action`.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const C = require('./common');

//Same loader as check-undo-cursor: the real layer runtime + the editor's layer store, no DOM.
function loadStore(){
  const ALand = { VERSION: '0.1.0', runtime: {}, core: {} };
  const files = [
    'src/js/runtime/layers/Operation.js',
    'src/js/runtime/layers/OpLog.js',
    'src/js/runtime/layers/LayerMask.js',
    'src/js/runtime/layers/Layer.js',
    'src/js/runtime/layers/LayerStack.js'
  ];
  const sandbox = { ALand, console, window: { ALand, ALandEditor: { projectSession: () => null } } };
  vm.createContext(sandbox);
  for(const f of files) vm.runInContext(fs.readFileSync(path.resolve(C.ROOT, f), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.resolve(C.ROOT, 'editor/src/layer-store.js'), 'utf8'), sandbox);
  const store = sandbox.window.ALandEditor.layers;
  store.init();
  return { ALand, store };
}

//A world with two content layers: the one the user is working on, and the derived one the
//action also writes to (stand-in for 'Object shaping').
function twoLayers(){
  const { ALand, store } = loadStore();
  const content = store._stack.layers.filter(x => x.opLog);
  const primary = content[0], derived = content[content.length - 1];
  const recomposed = [];
  store.onRecompose = (layer, op) => recomposed.push(layer.id + ':' + (op && op.action));
  store.select(primary.id);
  return { ALand, store, primary, derived, recomposed };
}

//File a primary op + the derived half it carries, exactly as layer-bridge does.
function fileAction(w, kind){
  const L = w.ALand.runtime.layers;
  const prim = L.Operation({ layerId: w.primary.id, kind: kind || 'place', payload: {} });
  w.primary.opLog.append(prim);
  const half = L.Operation({ layerId: w.derived.id, kind: 'bake', toolId: 'objshape',
                             group: prim.action, payload: { shapeLayerId: w.primary.id } });
  w.derived.opLog.append(half);
  return { prim, half };
}

//--- 1. undo from the PRIMARY end sweeps the derived half ---------------------------------
{
  const w = twoLayers();
  const a = fileAction(w);
  C.eq(w.derived.opLog.ops.length, 1, 'the derived half is on its own layer to start with');

  C.eq(w.store.undoActive(), true, 'undo pops the primary op');
  C.eq(w.primary.opLog.ops.length, 0, 'the placement is off the objects layer');
  C.eq(w.derived.opLog.ops.length, 0,
    'THE INVARIANT: the ground it shaped came off with it (the mound does not survive the tree)');
  C.eq((w.store._redo[w.derived.id] || []).length, 1, 'and the derived half is banked for redo, not dropped');
  C.check(w.recomposed.some(r => r === w.derived.id + ':' + a.half.action),
    'the derived layer recomposed, so the terrain actually re-folds without the mound');
}

//--- 2. redo brings both back ---------------------------------------------------------------
{
  const w = twoLayers();
  const a = fileAction(w);
  w.store.undoActive();
  C.eq(w.store.redoActive(), true, 'redo pops the primary back off the redo stack');
  C.eq(w.primary.opLog.ops.length, 1, 'the placement is back');
  C.eq(w.derived.opLog.ops.length, 1, 'and so is its ground shaping');
  C.eq(w.derived.opLog.ops[0].action, a.half.action, 'the very same op, not a re-derived one');
  C.eq((w.store._redo[w.derived.id] || []).length, 0, 'the derived redo stack is spent');
}

//--- 3. deleting the primary from the History panel deletes the whole action -----------------
{
  const w = twoLayers();
  const a = fileAction(w);
  w.store.deleteOp(a.prim.action);
  C.eq(w.primary.opLog.ops.length, 0, 'history-delete removes the primary');
  C.eq(w.derived.opLog.ops.length, 0, '…and its derived half, so rewriting the past is consistent too');
}

//--- 4. a chain of actions undoes one at a time ----------------------------------------------
//The whole reason the shaping debounce flushes on a new action: if two placements shared one
//derived op, undoing the second would strip the first one's ground as well.
{
  const w = twoLayers();
  const first = fileAction(w);
  const second = fileAction(w);
  C.eq(w.derived.opLog.ops.length, 2, 'each action filed its own derived half');

  w.store.undoActive();
  C.eq(w.primary.opLog.ops.length, 1, 'one undo removes exactly one placement');
  C.eq(w.derived.opLog.ops.length, 1, '…and exactly one shaping grid');
  C.eq(w.derived.opLog.ops[0].action, first.half.action,
    "the FIRST action's ground survives — undoing a second tree does not flatten the first's mound");
  C.check(second.half.action !== first.half.action, '(the two halves really were distinct ops)');
}

//--- 5. the fast byte-revert path is untouched for standalone ops -----------------------------
//undoActive skips the full recompose when the popped op is the freshest live stroke. That
//shortcut must still fire for an ordinary brush stroke — and must NOT fire when the undo moved
//another layer, because then a fold is the only thing that can bring that layer back.
{
  const w = twoLayers();
  const L = w.ALand.runtime.layers;
  const seen = [];
  w.store.onFastRevert = (dir, layer, op) => { seen.push(op.action); return true; };

  const lone = L.Operation({ layerId: w.primary.id, kind: 'stroke', payload: {} });
  w.primary.opLog.append(lone);
  w.store.undoActive();
  C.eq(seen.length, 1, 'a standalone stroke still offers itself to the fast byte-revert');
  C.eq(seen[0], lone.action, '…and it is the popped op that is offered');

  const a = fileAction(w);
  w.store.undoActive();
  C.eq(seen.length, 1, 'an op whose undo moved another layer never takes the fast path');
  C.eq(w.derived.opLog.ops.length, 0, '…and the other layer really did come back');
  C.check(a.half.action > a.prim.action, '(the derived half is filed after its primary)');
}

C.finish();
