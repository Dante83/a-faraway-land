//check-link-lights — lights ATTACHED to objects travel with them, through the REAL bridge code
//(layer-bridge instances / sound-light-selection / objects / route-filing, bridge/selection's
//clipboard) over the real layer store, with a real objects layer AND a real lighting layer.
//
//What must hold: a light hung on an object (Light ▸ Attach) is part of it.
//  · Objects Copy/Paste and Duplicate bring its lights, re-hung on the copies, same relative spot.
//  · Light-mode Copy of an attached light brings the whole (linked) object and all its lights.
//  · Delete / Cut of the object takes its lights, and ONE Ctrl+Z brings both back.
//  · Save to Library keeps the lights; placing the saved object hangs copies on the new parts.
const fs = require('fs');
//The REAL saved-linked-object store, lifted out of bridge/libraries.js (it sits in a big IIFE
//with the other libraries, so it is evaluated on its own against the given B).
function realLinkedSets(B){
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../editor/src/bridge/libraries.js'), 'utf8');
  const m = /\n  B\.linkedSets = (\{[\s\S]*?\n  \});\n/.exec(src);
  if(!m) throw new Error('B.linkedSets not found in libraries.js');
  return new Function('B', 'return ' + m[1] + ';')(B);
}
const path = require('path');
const vm = require('vm');
const ROOT = path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
function ok(c, m){ if(c) pass++; else { fail++; console.error('  ✗ ' + m); } }
function eq(a, b, m){ ok(JSON.stringify(a) === JSON.stringify(b), m + ' (got ' + JSON.stringify(a) + ')'); }
function near(a, b, t, m){ ok(Math.abs(a - b) <= t, m + ' (got ' + a + ', want ' + b + ')'); }

function world(){
  const ALand = { VERSION: '0.1.0', core: {}, runtime: { tools: { SelectionMask: { isActive: () => false } },
    ObjectLibrary: { shapeOf: () => null } } };   //no test asset declares a ground shape
  const B = { projectSession: () => null };
  const win = { ALand, ALandEditor: B, localStorage: { getItem: () => null, setItem(){} }, requestAnimationFrame: () => 0 };
  const sb = { ALand, console, window: win, Date, Math, JSON, setInterval: () => 0, clearInterval(){}, setTimeout: () => 0 };
  vm.createContext(sb);
  const load = (f) => vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sb, { filename: f });
  ['src/js/core/lights.js', 'src/js/runtime/layers/Operation.js', 'src/js/runtime/layers/OpLog.js',
   'src/js/runtime/layers/LayerMask.js', 'src/js/runtime/layers/Layer.js', 'src/js/runtime/layers/LayerStack.js',
   'src/js/runtime/layers/ObjectCompositor.js', 'editor/src/layer-store.js'].forEach(load);
  B.layers.init();
  const objL = B.layers._stack.layers.find(l => l.kind === 'objects');
  const lgtL = B.layers._stack.layers.find(l => l.kind === 'lighting');
  B.director = { _ready: false, getHeightAt: () => 0 };
  B.getWorldSize = () => [4096, 4096];
  B.objects = { getAsset: (id) => ({ id, size: { x: 1, y: 1, z: 1 } }) };
  B.ui = { mode: 'objects', toolId: 'select', toolValues: {} };
  //The few core.js seams the parts reach for; everything they file goes through the real store.
  B._layerBridge = { _targetLayerId: () => B.layers.getActiveLayer() && B.layers.getActiveLayer().id,
    _ancestorsVisible: () => true, _flushObjectShaping(){}, _scheduleObjectShaping(){} };
  //The brush footprint (Erase): the REAL shapeNd, lifted out of BrushEngine.js (the rest of that
  //file wants a renderer).
  const be = fs.readFileSync(path.join(ROOT, 'src/js/runtime/tools/BrushEngine.js'), 'utf8');
  const m = be.match(/ALand\.runtime\.tools\.shapeNd = function[\s\S]*?\n\};/);
  vm.runInContext(m[0], sb);
  ['editor/src/layer-bridge/instances.js', 'editor/src/layer-bridge/sound-light-selection.js',
   'editor/src/layer-bridge/objects.js', 'editor/src/layer-bridge/route-filing.js'].forEach(load);
  //Ground SHAPING (mounds under placed objects) is terrain work, not under test here.
  B._layerBridge._flushObjectShaping = function(){}; B._layerBridge._scheduleObjectShaping = function(){};
  //A structural change (layer delete) recomposes every chunk; terrain/texture belong to core.js.
  B._layerBridge._scheduleRecompute = B._layerBridge._scheduleTextureRecompute = function(){};
  //Bridge selection state the clipboard reads.
  const P = B._bridge = B._bridge || {};
  B.objSelection = { ids: [] };
  B.lightSelection = { items: [] };
  P._lightItems = () => B.lightSelection.items;
  P._setLightSelection = (items) => { B.lightSelection.items = items.slice(); };
  P._setObjSelection = (ids) => { B.objSelection.ids = ids.slice(); };
  B._setObjSelection = P._setObjSelection;
  B._clearObjSelection = () => { B.objSelection.ids = []; };
  B._clearLightSelection = () => { B.lightSelection.items = []; };
  B._targetObjectLayer = () => objL.id;
  //The real saved-linked-object store (bridge/libraries.js B.linkedSets).
  B.linkedSets = realLinkedSets(B);
  load('editor/src/bridge/selection.js');
  //Selection state only (the real setter also draws 3D overlays, which need three.js).
  B._setObjSelection = P._setObjSelection = (ids) => { B.objSelection.ids = ids.slice(); };
  B._clearObjSelection = () => { B.objSelection.ids = []; };
  const LC = ALand.runtime.layers.ObjectCompositor;
  const objs = () => LC.fold(objL), lights = () => LC.fold(lgtL);
  return { B, P, ALand, objL, lgtL, objs, lights, LT: ALand.core.lights };
}

//World position of a light record (what the marker, the live light and the bake all use).
const lightPos = (W, li) => W.B._lightWorldPos(li);

//--- set-up: a post, a table linked to a chair, a lantern on the post, a lamp on the table ----
const W = world(), B = W.B;
B.layers.select(W.objL.id);
B._placeObjects([
  { id: 'post', assetId: 'post', x: 10, z: 10, rotationY: 0.3, scale: 1 },
  { id: 'table', assetId: 'tbl', x: 20, z: 0, rotationY: 0, scale: 1 },
  { id: 'chair', assetId: 'chr', x: 21.5, z: 0, rotationY: 0, scale: 1 }
], 'place');
B._linkObjects(['table', 'chair']);
const hang = (id, onId, at) => {
  const li = W.LT.normalizeLight({ id, x: at.x, z: at.z, yOffset: at.y });
  const parent = B._resolveLightAttach(W.objL.id, onId);
  li.attach = W.LT.attachRecord(W.objL.id, onId, parent, li, at.y);
  B._placeLightsOn(W.lgtL.id, [li], 'place');
};
hang('lantern', 'post', { x: 10.5, z: 10, y: 2.5 });
hang('lamp', 'table', { x: 20, z: 0.3, y: 1.1 });
eq(W.lights().length, 2, 'set-up: two attached lights');
eq(B._lightsAttachedTo(['post']).map(p => p.inst.id), ['lantern'], '_lightsAttachedTo finds the lantern');

//--- 1. Objects: Copy + Paste brings the lamp, hung on the pasted TABLE ----------------------
B.ui.mode = 'objects';
B.objSelection.ids = B._expandLinks(['chair']);   //a pick on the chair selects table + chair
ok(B.copySelection(), 'copy (objects)');
eq(B._clipboard.lights.map(s => s.inst.id), ['lamp'], 'the clip carries the lamp');
const nOps = W.lgtL.opLog.ops.length;
ok(B.pasteClipboard(120, 0), 'paste (objects)');
const newTable = W.objs().find(o => o.assetId === 'tbl' && o.id !== 'table');
const lamps = W.lights().filter(l => l.id !== 'lamp' && l.id !== 'lantern');
eq(lamps.length, 1, 'paste: one new lamp');
eq(lamps[0].attach.instanceId, newTable.id, 'paste: the new lamp hangs on the NEW table');
const p0 = lightPos(W, W.lights().find(l => l.id === 'lamp')), p1 = lightPos(W, lamps[0]);
near(p1.x - newTable.x, p0.x - 20, 1e-9, 'paste: lamp sits on the copy as on the original (x)');
near(p1.z - newTable.z, p0.z - 0, 1e-9, '…(z)');
near(p1.y, p0.y, 1e-9, '…(height)');
eq(W.lgtL.opLog.ops[W.lgtL.opLog.ops.length - 1].group, B._lastObjectOp.action, 'paste: the lamp is in the objects op\'s undo group');
//One Ctrl+Z (objects layer active) takes the pasted table/chair AND their lamp.
B.layers.select(W.objL.id);
B.layers.undoActive();
eq(W.lgtL.opLog.ops.length, nOps, 'one Ctrl+Z removes the pasted lamp with its table');
ok(!W.objs().some(o => o.id === newTable.id), '…and the pasted table');

//--- 2. Duplicate tool on the post brings the lantern -----------------------------------------
const dupIds = B._duplicateObjects(['post'], 0, 5);
const lan2 = W.lights().find(l => l.attach && l.attach.instanceId === dupIds[0]);
ok(!!lan2, 'duplicate: the copy of the post gets a lantern');
near(lightPos(W, lan2).z - lightPos(W, W.lights().find(l => l.id === 'lantern')).z, 5, 1e-9, 'duplicate: lantern offset with its post');

//--- 3. Light mode: copying the LAMP copies the table + chair + lamp --------------------------
B.ui.mode = 'lighting';
B.lightSelection.items = [{ layerId: W.lgtL.id, id: 'lamp' }];
ok(B.copySelection(), 'copy (lighting)');
eq(B._clipboard.instances.map(i => i.id).sort(), ['chair', 'table'], 'light copy takes the whole linked object');
ok(B.pasteClipboard(60, 40), 'paste (lighting)');
const pastedTables = W.objs().filter(o => o.assetId === 'tbl');
eq(pastedTables.length, 2, 'light-mode paste placed a new table');
const t3 = pastedTables.find(o => o.id !== 'table');
const l3 = W.lights().find(l => l.attach && l.attach.instanceId === t3.id);
ok(!!l3, '…with the lamp hung on it');
eq(B._linkGroupIds(t3.id) && B._linkGroupIds(t3.id).length, 2, '…and the pasted table + chair are one linked object');
eq(B.lightSelection.items.map(i => i.id), [l3.id], 'light-mode paste selects the new light');

//--- 4. Delete the post: its lantern goes too, and ONE undo restores both -------------------
B.ui.mode = 'objects';
B.layers.select(W.objL.id);
B._deleteObjectsByIds(['post']);
ok(!W.lights().some(l => l.id === 'lantern'), 'deleting the post deletes its lantern');
B.layers.undoActive();
ok(W.objs().some(o => o.id === 'post') && W.lights().some(l => l.id === 'lantern'), 'one Ctrl+Z restores post AND lantern');

//--- 5. Save to Library keeps the lamp; placing it hangs a new lamp on the new table ---------
const sid = B._saveLinkedSet(['table'], 'Lit table');
const set = B.linkedSets ? B.linkedSets.getSet(sid) : null;
ok(!!set, 'saved');
eq(set.parts.length, 2, 'saved: table + chair');
eq((set.lights || []).length, 1, 'saved: the lamp comes along');
eq(set.lights[0].part, set.parts.findIndex(p => p.assetId === 'tbl'), 'saved: the lamp remembers it hangs on the table');
const JSONset = JSON.parse(JSON.stringify(set));   //what objects.json round-trips
B.linkedSets.list = [Object.assign({}, JSONset, { id: sid })];
const before = W.lights().length;
const placed = B._placeLinkedSet(sid, 300, 300, Math.PI / 2, 1, null);
eq(placed, 2, 'place: two parts');
const t5 = W.objs().find(o => o.assetId === 'tbl' && Math.abs(o.x - 300) < 3 && Math.abs(o.z - 300) < 3);
const l5 = W.lights().find(l => l.attach && l.attach.instanceId === t5.id);
eq(W.lights().length, before + 1, 'place: one new lamp');
ok(!!l5, 'place: the new lamp hangs on the new table');
//Turned 90°: the lamp's offset from the table turns with it (three.js yaw: +Z → +X).
const pt = lightPos(W, W.lights().find(l => l.id === 'lamp')), pn = lightPos(W, l5);
const t0 = W.objs().find(o => o.id === 'table');
const off0 = [pt.x - t0.x, pt.z - t0.z], off5 = [pn.x - t5.x, pn.z - t5.z];
near(off5[0], off0[1], 1e-9, 'place turned 90°: lamp offset turns with the table (x)');
near(off5[1], -off0[0], 1e-9, '…(z)');
near(pn.y, pt.y, 1e-9, 'place: lamp at the same height');
eq(W.lgtL.opLog.ops[W.lgtL.opLog.ops.length - 1].group, B._lastObjectOp.action, 'place: lamp in the parts\' undo group');

//--- 6. Cut in Objects mode takes the lights, paste restores them ---------------------------
B.ui.mode = 'objects';
B.objSelection.ids = ['post'];
ok(B.cutSelection(), 'cut the post');
ok(!W.lights().some(l => l.id === 'lantern'), 'cut: the lantern goes with the post');
ok(B.pasteClipboard(10, 10), 'paste after cut');
const p6 = W.objs().find(o => o.assetId === 'post' && Math.abs(o.x - 10) < 1e-6 && Math.abs(o.z - 10) < 1e-6);
ok(!!p6 && W.lights().some(l => l.attach && l.attach.instanceId === p6.id), 'paste after cut: post AND lantern are back (the parent was gone; the snapshot held it)');

//--- 6b. ONE plain object with a light (a lantern) reaches the library too (2026-12-01) -------
//Link needs two objects, so a lone post + its lantern had no way into the library; Dante had to
//copy/paste them around. Save to Library now takes it; placing it is a plain post (no linkId)
//with its own lantern hung on it; saving the same post again updates its entry.
{
  const ls = B.librarySaveState([p6.id]);
  ok(!!ls && ls.kind === 'withLights' && ls.lights === 1, 'a lone post with a lantern can be saved');
  ok(B.librarySaveState(['rockless-nothing']) == null, '…nothing selected: nothing to save');
  const sid6 = B._saveLinkedSet([p6.id], 'Lantern post');
  const s6 = B.linkedSets.getSet(sid6);
  ok(!!s6 && s6.parts.length === 1 && (s6.lights || []).length === 1, 'saved: one part + its lantern');
  eq(B.linkedSetFor([p6.id]) && B.linkedSetFor([p6.id]).id, sid6, 'the post knows its library entry');
  eq(B._saveLinkedSet([p6.id], 'Renamed'), sid6, 'saving it again UPDATES the entry');
  eq(B.linkedSets.getSet(sid6).name, 'Renamed', '…and renames it');
  const n0 = W.lights().length;
  eq(B._placeLinkedSet(sid6, 500, 500, 0, 1, null), 1, 'place: one post');
  const np = W.objs().find(o => o.assetId === 'post' && Math.abs(o.x - 500) < 2 && Math.abs(o.z - 500) < 2);
  ok(!!np && np.linkId == null, 'place: a plain object, not a one-part linked object');
  ok(W.lights().length === n0 + 1 && W.lights().some(l => l.attach && l.attach.instanceId === np.id),
     'place: a new lantern hangs on the new post');
}

//--- 7. Erase brush: brushing the CHAIR erases the whole table+chair AND the lamp (one undo) --
{
  const W7 = world(), B7 = W7.B;
  B7.layers.select(W7.objL.id);
  B7._placeObjects([{ id: 'tb', assetId: 'tbl', x: 0, z: 0 }, { id: 'ch', assetId: 'chr', x: 3, z: 0 },
                    { id: 'rock', assetId: 'rck', x: 50, z: 50 }], 'place');
  B7._linkObjects(['tb', 'ch']);
  const li = W7.LT.normalizeLight({ id: 'lmp', x: 0, z: 0.2, yOffset: 1 });
  li.attach = W7.LT.attachRecord(W7.objL.id, 'tb', B7._resolveLightAttach(W7.objL.id, 'tb'), li, 1);
  B7._placeLightsOn(W7.lgtL.id, [li], 'place');
  //A small round brush over the chair only (the table's centre is 3 m away).
  const n = B7._eraseObjects([{ worldX: 3, worldZ: 0 }], 0.5, { squareness: 0 });
  eq(n, 2, 'erase brush on the chair erases the whole linked object');
  ok(!W7.lights().some(l => l.id === 'lmp'), 'erase brush takes the lamp attached to it');
  ok(W7.objs().some(o => o.id === 'rock'), 'and nothing else');
  B7.layers.select(W7.objL.id);
  B7.layers.undoActive();
  ok(W7.objs().some(o => o.id === 'tb') && W7.objs().some(o => o.id === 'ch') && W7.lights().some(l => l.id === 'lmp'),
     'one Ctrl+Z brings table, chair and lamp back');

  //--- 8. Hiding the objects layer hides its attached lights (plan = viewport/pick/bake) -------
  const planHas = (id) => B7._buildLightingPlan().some(p => p.instances.some(i => i.id === id));
  ok(planHas('lmp'), 'visible: the lamp is in the lighting plan');
  W7.objL.visible = false;
  ok(!planHas('lmp'), 'objects layer hidden: its attached lamp is hidden too');
  W7.objL.visible = true;

  //--- 9. Deleting the objects layer sets its lights DOWN where they are ----------------------
  //Move the table first, so its lamp's own stored spot is stale and only the resolve is right.
  B7.objSelection.ids = ['tb', 'ch'];
  B7.fileObjectTransform({ ids: ['tb', 'ch'], dx: 40, dz: -7, dy: 0, dAngle: 0, dScale: 1, pivotX: 0, pivotZ: 0, pivotY: 0 });
  const where = B7._lightWorldPos(W7.lights().find(l => l.id === 'lmp'));
  near(where.x, 40, 1e-9, 'before delete: the lamp rides the moved table (x)');
  B7.layers.deleteLayer(W7.objL.id);
  const lmp = W7.lights().find(l => l.id === 'lmp');
  ok(!!lmp && lmp.attach == null, 'layer deleted: the lamp stays, no longer attached');
  const after = B7._lightWorldPos(lmp);
  near(after.x, where.x, 1e-9, 'layer deleted: lamp stays exactly where it was (x)');
  near(after.z, where.z, 1e-9, '…(z)');
  near(after.y, where.y, 1e-9, '…(height)');
}

console.log('check-link-lights: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
