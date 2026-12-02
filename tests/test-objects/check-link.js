//check-link — Objects ▸ Link / Unlink (compound objects), driven through the REAL bridge code
//(editor/src/layer-bridge/objects.js) over the real layer runtime + editor layer store.
//
//A linked object is ordinary instances sharing a `linkId`, filed as one 'place' edit. What must
//hold: Link and Unlink are each one undo step; a part picks/marquees the whole; linking two
//linked objects merges them; run pieces never join; a copy is a NEW linked object; a rigid turn
//keeps the parts' layout; Unlink leaves every part exactly where it was.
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
  const ALand = { VERSION: '0.1.0', runtime: { tools: { SelectionMask: {
    //a desc here is just {minX,maxX,minZ,maxZ}
    weightAt: (d, x, z) => (x >= d.minX && x <= d.maxX && z >= d.minZ && z <= d.maxZ) ? 1 : 0 } } }, core: {} };
  const B = { projectSession: () => null };
  const sandbox = { ALand, console, window: { ALand, ALandEditor: B }, Date, Math };
  vm.createContext(sandbox);
  for(const f of ['src/js/runtime/layers/Operation.js', 'src/js/runtime/layers/OpLog.js',
                  'src/js/runtime/layers/LayerMask.js', 'src/js/runtime/layers/Layer.js',
                  'src/js/runtime/layers/LayerStack.js', 'src/js/runtime/layers/ObjectCompositor.js',
                  'editor/src/layer-store.js'])
    vm.runInContext(fs.readFileSync(path.resolve(ROOT, f), 'utf8'), sandbox);
  B.layers.init();
  const L = ALand.runtime.layers;
  const layer = B.layers._stack.layers.find(x => x.opLog);
  layer.kind = 'objects'; layer.objects = layer.objects || { instances: [], paths: {} };
  B.layers.select(layer.id);
  B.director = { getHeightAt: () => 0 };
  const LBP = B._layerBridge = {
    _targetObjectLayerId: () => layer.id, _targetLayerId: () => layer.id, _targetPathsLayerId: () => null,
    _flushObjectShaping(){}, _scheduleObjectRecompute(){}, _scheduleObjectShaping(){},
    _buildObjectPlan: () => [], _objectReplayCtx: () => ({}), _runObjectRecompute(){}, _ancestorsVisible: () => true
  };
  B._placeObjects = function(instances, toolId){
    B.layers.recordStroke(layer.id, L.Operation({ layerId: layer.id, kind: 'place', toolId: toolId || 'place', payload: { instances } }));
    L.ObjectCompositor.fold(layer); return true;
  };
  B._placePath = function(){};
  B._objectPaths = () => ({});
  vm.runInContext(fs.readFileSync(path.resolve(ROOT, 'editor/src/layer-bridge/objects.js'), 'utf8'), sandbox);
  const insts = () => L.ObjectCompositor.fold(layer);
  const byId = (id) => insts().find(i => i.id === id);
  return { B, L, layer, insts, byId };
}

const W = world(), B = W.B;
//A table (centre) with two chairs either side, a loose rock far off, and a fence run piece.
B._placeObjects([
  { id: 'table', assetId: 'tbl', x: 0, z: 0, rotationY: 0, scale: 1 },
  { id: 'chairA', assetId: 'chr', x: 2, z: 0, rotationY: 0, scale: 1 },
  { id: 'chairB', assetId: 'chr', x: -2, z: 0, rotationY: Math.PI, scale: 1 },
  { id: 'rock', assetId: 'rck', x: 50, z: 50, rotationY: 0, scale: 1 },
  { id: 'fence:0', assetId: 'fnc', x: 10, z: 10, pathId: 'fence', scale: 1 }
]);
const opsBefore = W.layer.opLog.ops.length;

//--- state + link -------------------------------------------------------------------------
eq(B._linkState(['table']).canLink, false, 'one loose object: nothing to link');
let st = B._linkState(['table', 'chairA', 'fence:0']);
ok(st.canLink && !st.canUnlink && st.runPieces === 1, 'two loose + a run piece: can link, the piece is flagged');
const k1 = B._linkObjects(['table', 'chairA', 'chairB', 'fence:0']);
ok(!!k1, 'Link returns the new linkId');
eq(W.layer.opLog.ops.length, opsBefore + 1, 'Link is ONE op (one undo step)');
eq(['table', 'chairA', 'chairB'].map(id => W.byId(id).linkId === k1), [true, true, true], 'every part carries the linkId');
eq(W.byId('fence:0').linkId, undefined, 'a Line/Path run piece never joins');

//--- picking / marquee take the whole ------------------------------------------------------
eq(B._linkGroupIds('chairB').sort(), ['chairA', 'chairB', 'table'], 'a part names its whole linked object');
eq(B._linkGroupIds('rock'), null, 'an unlinked object has no group');
eq(B._objectIdsInSelection({ minX: 1, maxX: 3, minZ: -1, maxZ: 1 }).sort(), ['chairA', 'chairB', 'table'],
   'a marquee touching one chair takes the whole linked object');
st = B._linkState(B._expandLinks(['chairA']));
ok(!st.canLink && st.canUnlink && st.groups === 1, 'a single linked object: Unlink only');
ok(B._rigidSelection(['table', 'chairA', 'chairB']), 'a linked object turns rigidly');
ok(!B._rigidSelection(['table', 'rock']), 'a loose object in the mix → not rigid');
ok(B._allLinked(['table', 'chairA', 'chairB']) && !B._allLinked(['table', 'rock']), '_allLinked');

//--- a rigid 90° turn keeps the layout (the gizmo's rigid payload) ------------------------
const xp = { ids: ['table', 'chairA', 'chairB'], dAngle: Math.PI / 2, pivotX: 0, pivotZ: 0, rigid: true };
B.fileObjectTransform(xp);
const a = W.byId('chairA'), t = W.byId('table');
near(Math.hypot(a.x - t.x, a.z - t.z), 2, 1e-9, 'rigid turn: chair stays 2 m from the table');
near(a.rotationY, Math.PI / 2, 1e-9, 'rigid turn: chair turns with it');
//three.js yaw sense: +X turned +90° about Y lands on −Z — the chair must follow its OWN facing.
near(a.x, 0, 1e-9, 'rigid turn: offset turned with the yaw (x)'); near(a.z, -2, 1e-9, 'rigid turn: offset turned with the yaw (z)');
eq(W.byId('chairA').linkId, k1, 'a transform keeps the link');

//--- merge -------------------------------------------------------------------------------
B._placeObjects([{ id: 'lampP', assetId: 'lmp', x: 5, z: 5 }, { id: 'lampQ', assetId: 'lmp', x: 6, z: 5 }]);
const k2 = B._linkObjects(['lampP', 'lampQ']);
const k3 = B._linkObjects(['table', 'lampP']);   //one part of each → merge both whole objects
eq(['table', 'chairA', 'chairB', 'lampP', 'lampQ'].every(id => W.byId(id).linkId === k3), true,
   'linking two linked objects MERGES them (all five parts, not just the two clicked)');
ok(k2 !== k3 && k1 !== k3, 'the merged object gets a fresh linkId');

//--- duplicate makes a NEW linked object ---------------------------------------------------
const copies = B._duplicateObjects(B._linkGroupIds('table'), 100, 0);
eq(copies.length, 5, 'duplicate copies all five parts');
const ck = W.byId(copies[0]).linkId;
ok(ck && ck !== k3 && copies.every(id => W.byId(id).linkId === ck), 'the copy is its own linked object');
eq(B._linkGroupIds('table').length, 5, 'and the original group did not grow');

//--- unlink ------------------------------------------------------------------------------
const before = ['table', 'chairA', 'lampQ'].map(id => { const i = W.byId(id); return [i.x, i.z, i.rotationY]; });
const nOps = W.layer.opLog.ops.length;
eq(B._unlinkObjects(['chairA']), 5, 'Unlink from any part frees every part');
eq(W.layer.opLog.ops.length, nOps + 1, 'Unlink is ONE op (one undo step)');
ok(['table', 'chairA', 'chairB', 'lampP', 'lampQ'].every(id => W.byId(id).linkId === undefined), 'no part keeps a linkId');
eq(['table', 'chairA', 'lampQ'].map(id => { const i = W.byId(id); return [i.x, i.z, i.rotationY]; }), before,
   'every part stays exactly where it was');
eq(B._linkGroupIds('chairA'), null, 'a freed part picks alone again');
eq(B._linkGroupIds(copies[0]).length, 5, 'the copy is untouched by unlinking the original');

//--- undo ---------------------------------------------------------------------------------
B.layers.undoActive();
eq(B._linkGroupIds('chairA') && B._linkGroupIds('chairA').length, 5, 'Ctrl+Z after Unlink brings the linked object back');

//--- saved linked objects: save + stamp (library STAMPS) ----------------------------------
{
  const W2 = world(), B2 = W2.B;
  //The real store (bridge/libraries.js B.linkedSets).
  B2.linkedSets = realLinkedSets(B2);
  const lib = { tbl: 1, chr: 1, lan: 1 };
  B2.objects = { getAsset: (id) => lib[id] ? { id } : null };
  B2.director = { getHeightAt: (x, z) => x * 0.1 };   //a slope, so dyAbs is measured, not assumed
  B2._placeObjects([
    { id: 'T', assetId: 'tbl', x: 10, z: 10, rotationY: 0, scale: 1 },
    { id: 'C', assetId: 'chr', x: 12, z: 10, rotationY: 0.5, scale: 2, yOffset: 0.1 },
    { id: 'H', assetId: 'lan', x: 10, z: 12, rotationY: 0, scale: 1, yMode: 'absolute', yAbs: 5 }
  ]);
  const lk = B2._linkObjects(['T', 'C', 'H']);
  //Link files the library entry itself (Dante saw nothing in the picker after linking).
  eq(B2.linkedSets.list.length, 1, 'link: the new linked object is in the library straight away');
  const auto = B2.linkedSets.list[0];
  eq(auto && auto.srcLinkId, lk, 'link: the entry remembers which linked object it came from');
  eq(auto && auto.parts.length, 3, 'link: the entry holds every part');
  eq(B2.linkedSetFor(['H']) && B2.linkedSetFor(['H']).id, auto.id, 'linkedSetFor: any part finds the entry');
  const sid = B2._saveLinkedSet(['C'], 'Picnic');   //one part names the whole
  eq(sid, auto.id, 'save again: updates the same entry, no duplicate');
  eq(B2.linkedSets.list.length, 1, 'save again: still one entry');
  eq(B2.linkedSets.getSet(sid).name, 'Picnic', 'save again: renamed');
  B2._saveLinkedSet(['C'], null);
  eq(B2.linkedSets.getSet(sid).name, 'Picnic', 'save with no name keeps the name');
  const set = B2.linkedSets.getSet(sid);
  eq(set && set.parts.length, 3, 'save: every part of the linked object is recorded');
  ok(set.parts.every(p => p.id === undefined && p.x === undefined && p.linkId === undefined && p.yAbs === undefined),
     'save: no placement-only fields (id, x, z, linkId, yAbs) in a part');
  const cx = 32 / 3, cz = 32 / 3;
  const pc = set.parts.find(p => p.assetId === 'chr');
  near(pc.dx, 12 - cx, 1e-9, 'save: offsets are from the centre'); near(pc.dz, 10 - cz, 1e-9, 'save: offsets (z)');
  near(set.parts.find(p => p.assetId === 'lan').dyAbs, 5 - cx * 0.1, 1e-9, 'save: absolute part keeps height over the ground at the centre');

  //Stamp at the same centre, no turn, scale 1 → reproduces the original exactly.
  const same = B2._stampLinkedSet(sid, cx, cz, 0, 1);
  const byA = (arr, a) => arr.find(i => i.assetId === a);
  near(byA(same, 'chr').x, 12, 1e-9, 'stamp in place: x'); near(byA(same, 'chr').z, 10, 1e-9, 'stamp in place: z');
  near(byA(same, 'chr').rotationY, 0.5, 1e-12, 'stamp in place: part keeps its own turn');
  eq(byA(same, 'chr').scale, 2, 'stamp in place: part keeps its own scale');
  near(byA(same, 'lan').yAbs, 5, 1e-9, 'stamp in place: absolute part at its height');

  //Stamp elsewhere, turned 90°, at 2×: one fresh linkId, fresh ids, rigid layout.
  const st2 = B2._stampLinkedSet(sid, 100, 0, Math.PI / 2, 2);
  eq(st2.length, 3, 'stamp: three parts');
  ok(new Set(st2.map(i => i.linkId)).size === 1 && st2[0].linkId && !['T', 'C', 'H'].includes(st2[0].id),
     'stamp: one fresh linkId, fresh ids');
  const t2 = byA(st2, 'tbl'), c2 = byA(st2, 'chr');
  near(Math.hypot(c2.x - t2.x, c2.z - t2.z), 4, 1e-9, 'stamp at 2×: chair now 4 m from the table');
  near(c2.rotationY, 0.5 + Math.PI / 2, 1e-12, 'stamp turned: part turns with it');
  near(c2.scale, 4, 1e-12, 'stamp at 2×: part scale doubles');
  near(c2.yOffset, 0.2, 1e-12, 'stamp at 2×: ground lift doubles');
  //Same turn sense as a rigid gizmo turn: +X offset → −Z.
  near(c2.x - t2.x, 0, 1e-9, 'stamp turned: offset turns in the gizmo sense (x)');
  near(c2.z - t2.z, -4, 1e-9, 'stamp turned: offset turns in the gizmo sense (z)');

  //Placing it files ordinary instances that select as one linked object, independent of the
  //original.
  B2._placeObjects(st2);
  eq(B2._linkGroupIds(t2.id).length, 3, 'a placed stamp selects as one linked object');
  eq(B2._linkGroupIds('T').length, 3, 'the original is a separate linked object');

  //A part whose asset left the library is skipped, not filed as an invisible instance.
  delete lib.lan;
  eq(B2._stampLinkedSet(sid, 0, 0, 0, 1).length, 2, 'a part with a deleted asset is left out');
  eq(B2._stampLinkedSet('lset_nope', 0, 0, 0, 1), [], 'an unknown entry stamps nothing');
}

//--- Line / Path runs stamp saved linked objects ---------------------------------------------
{
  const W3 = world(), B3 = W3.B;
  const lib = { tbl: { id: 'tbl', size: { x: 2, y: 1, z: 1 } }, chr: { id: 'chr', size: { x: 0.5, y: 1, z: 0.5 } } };
  B3.objects = { getAsset: (id) => lib[id] || null };
  B3.linkedSets = realLinkedSets(B3);
  //A table with a chair 1.5 m off its +X side: footprint is wider along X than Z.
  const sid = B3.linkedSets.add('Seat', [
    { assetId: 'tbl', dx: -0.5, dz: 0, rotationY: 0, scale: 1 },
    { assetId: 'chr', dx: 1.0, dz: 0, rotationY: 0, scale: 1 }
  ]);
  //Load the real run builder (bridge/sel-providers.js) over this bridge, with the few bridge
  //helpers it calls stubbed to their trivial forms.
  const P = B3._bridge = {
    _activeAssetId: () => null, _objectMaskSampler: () => null,
    _pickScatterEntry: () => ({ setId: sid, weight: 1 }), _resolveEntryAsset: (e) => (e && e.assetId) ? e : null,
    _newInstance: (a, x, z, sc, yaw) => ({ id: 'live-' + Math.random(), assetId: a, x, z, scale: sc, rotationY: yaw }),
    _sampleTilt: () => [0, 0], _scatterScale: () => 1
  };
  B3._activeObjectPalette = () => [{ setId: sid, weight: 1 }];
  B3.ui = { toolValues: {}, toolId: 'line' };
  const ctx = vm.createContext({ ALand: {}, console, window: { ALandEditor: B3, ALand: {} }, Math, JSON, Date });
  vm.runInContext(fs.readFileSync(path.resolve(ROOT, 'editor/src/bridge/sel-providers.js'), 'utf8'), ctx);

  //Spaced run, 0→20 m along +Z, spacing 10, aligned to the path, no jitter.
  const def = { pathId: 'run1', curve: 'line', seed: 7, points: [{ x: 0, z: 0 }, { x: 0, z: 20 }],
    params: { spacing: 10, jitter: 0, alignPath: 'Path', rotVar: 0, rotation: 0, objScale: 100, scaleVar: 0 },
    palette: [{ set: { id: sid, name: 'Seat', parts: JSON.parse(JSON.stringify(B3.linkedSets.getSet(sid).parts)) }, weight: 1 }] };
  const a1 = B3._rebakePath(def);
  eq(a1.length, 6, 'spaced run: three spots × two parts each');
  const L0 = a1.filter(i => i.linkId === 'run1:L0');
  eq(L0.map(i => i.id).sort(), ['run1:0.0', 'run1:0.1'], 'stamp parts have stable run ids');
  ok(a1.every(i => i.pathId === 'run1'), 'every part belongs to the run (picks select the run)');
  eq(new Set(a1.map(i => i.linkId)).size, 3, 'each spot is its own linked object');
  //Path along +Z → yaw 0, so the chair stays 1.5 m off the table's +X side.
  const tb = L0.find(i => i.assetId === 'tbl'), ch = L0.find(i => i.assetId === 'chr');
  near(ch.x - tb.x, 1.5, 1e-9, 'stamp along the run keeps its layout (x)'); near(ch.z - tb.z, 0, 1e-9, '…(z)');

  //Re-bake is deterministic (same ids, same places) and does not read the library.
  B3.linkedSets.list.length = 0;   //saved entry deleted after the run was drawn
  const a2 = B3._rebakePath(def);
  eq(a2.map(i => [i.id, +i.x.toFixed(9), +i.z.toFixed(9)]), a1.map(i => [i.id, +i.x.toFixed(9), +i.z.toFixed(9)]),
     'a re-bake reproduces the same stamps, even with the library entry gone');

  //A mixed palette (an asset and a saved linked object) still re-bakes identically from its seed.
  const mix = Object.assign({}, def, { palette: [{ assetIds: ['chr'], weight: 1 }, def.palette[0]] });
  eq(JSON.stringify(B3._rebakePath(mix)), JSON.stringify(B3._rebakePath(mix)), 'mixed palette: deterministic');

  //End to end: the footprint's long side is X (−1.5…+1.25 = 2.75 m), so each stamp is turned a
  //quarter and they sit end to end along the run.
  const e2e = Object.assign({}, def, { params: Object.assign({}, def.params, { endToEnd: true }) });
  const w = B3._rebakePath(e2e);
  const tables = w.filter(i => i.assetId === 'tbl').sort((p, q) => p.z - q.z);
  ok(tables.length >= 6, 'end to end: about 20 / 2.75 stamps (' + tables.length + ')');
  near(tables[1].z - tables[0].z, 2.75, 1e-3, 'end to end: one footprint length apart');
  near(tables[0].x, tables[1].x, 1e-9, 'end to end: in a straight line');
  //Footprint centred on the run: table centre −0.5, footprint middle −0.125 → table sits
  //0.375 m behind the chord midpoint along the run (the long side now points along +Z).
  const firstChair = w.find(i => i.linkId === tables[0].linkId && i.assetId === 'chr');
  near(Math.abs(firstChair.z - tables[0].z), 1.5, 1e-9, 'end to end: the stamp stays rigid');
  near(tables[0].x, 0, 1e-9, 'end to end: footprint centred across the run');

  //Unlink leaves run-stamped parts alone (the run owns them; Detach from run first).
  B3._placePath = function(){};
  B3._placeObjects(a1);
  eq(B3._unlinkObjects([a1[0].id]), 0, 'Unlink skips a run\'s stamps');
}

//--- RIGID TILT: a linked object tips as one body (gizmo X/Z and stamps) ------------------------
{
  const W4 = world(), B4 = W4.B, C = W4.L.ObjectCompositor;
  const mT = (m) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
  const close = (a, b, t) => a.every((v, i) => Math.abs(v - b[i]) <= t);
  //1. The Y-X-Z decomposition is exact: compose random orientations and read them back.
  let worst = 0;
  for(let k = 0; k < 200; k++){
    const inst = { rotationY: (Math.random() * 2 - 1) * 3, tiltX: (Math.random() * 2 - 1) * 1.4, tiltZ: (Math.random() * 2 - 1) * 3,
                   tiltSpace: Math.random() < 0.5 ? 'world' : undefined };
    const m = C.instanceMat3(inst), e = C.yxzFromMat3(m), m2 = C.instanceMat3(e);
    for(let i = 0; i < 9; i++) worst = Math.max(worst, Math.abs(m[i] - m2[i]));
  }
  ok(worst < 1e-9, 'yaw/tiltX/tiltZ round-trip any orientation (object or world space), worst ' + worst.toExponential(1));

  //World pose of a placed part (flat ground at 0 in this harness).
  const pose = (i) => ({ p: [i.x, i.yMode === 'absolute' ? i.yAbs : (i.yOffset || 0), i.z], R: C.instanceMat3(i) });
  const dist = (a, b) => Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1], a.p[2] - b.p[2]);
  const rel = (a, b) => C.mat3Mul(mT(a.R), b.R);   //b's orientation seen from a — constant for a rigid body
  const relPos = (a, b) => C.mat3Vec(mT(a.R), b.p[0] - a.p[0], b.p[1] - a.p[1], b.p[2] - a.p[2]);

  //2. Gizmo: tilt a linked table + lantern (one ground-relative, one Absolute, one already
  //turned) 30° about X through the pivot. Distances, relative orientation and the lantern's
  //position in the table's frame must all hold.
  B4._placeObjects([
    { id: 'tb', assetId: 'a', x: 0, z: 0, rotationY: 0.4, scale: 1, yOffset: 0.2 },
    { id: 'ln', assetId: 'b', x: 1, z: 0.5, rotationY: -0.3, tiltZ: 0.2, scale: 1, yMode: 'absolute', yAbs: 1.8 },
    { id: 'ch', assetId: 'c', x: -1, z: 0, rotationY: 2.0, scale: 1 }
  ]);
  B4._linkObjects(['tb', 'ln', 'ch']);
  const ids = ['tb', 'ln', 'ch'];
  const before = ids.map(id => pose(W4.byId(id)));
  B4.fileObjectTransform({ ids, dx: 0, dz: 0, dy: 0, dAngle: 0, dScale: 1, pivotX: 0, pivotY: 0.7, pivotZ: 0.2,
                           dTiltX: Math.PI / 6, rigid: true, partY: B4.objectWorldYs(ids) });
  const after = ids.map(id => pose(W4.byId(id)));
  for(const [i, j] of [[0, 1], [0, 2], [1, 2]]){
    near(dist(after[i], after[j]), dist(before[i], before[j]), 1e-9, 'gizmo rigid tilt keeps ' + ids[i] + '↔' + ids[j] + ' distance');
    ok(close(rel(after[i], after[j]), rel(before[i], before[j]), 1e-9), 'gizmo rigid tilt keeps ' + ids[i] + '↔' + ids[j] + ' relative orientation');
    ok(close(relPos(after[i], after[j]), relPos(before[i], before[j]), 1e-9), 'gizmo rigid tilt: ' + ids[j] + ' stays put in ' + ids[i] + '\'s frame');
  }
  ok(Math.abs(after[0].p[1] - before[0].p[1]) > 0.01, 'a ground-relative part really swings (its lift changed)');
  //Replay purity: the op re-folds to the same result (partY rides in the op).
  const again = ids.map(id => pose(W4.byId(id)));
  ok(after.every((a, k) => close(a.p, again[k].p, 1e-12)), 're-fold is identical');

  //3. Stamp: a ONE-part saved linked object tilted == a plain instance with that tilt.
  const one = B4._stampParts([{ assetId: 'a', dx: 0, dz: 0, rotationY: 0, scale: 1 }], 5, 5, 0.7, 1, null, [0.3, -0.2]);
  ok(close(C.instanceMat3(one[0]), C.instanceMat3({ rotationY: 0.7, tiltX: 0.3, tiltZ: -0.2 }), 1e-9),
     'one-part stamp tilts exactly like a single object');
  near(one[0].x, 5, 1e-9, 'one-part stamp stays on its spot');

  //4. Stamp: several parts, tilted, on FLAT ground → a rigid copy of the untilted stamp.
  const parts = [{ assetId: 'a', dx: -0.5, dz: 0, rotationY: 0, scale: 1 },
                 { assetId: 'b', dx: 1.0, dz: 0.3, rotationY: 0.5, scale: 1, yOffset: 0.4 },
                 { assetId: 'c', dx: 0, dz: -1, rotationY: 0, scale: 1, yMode: 'absolute', dyAbs: 2 }];
  const flat = B4._stampParts(parts, 3, 4, 1.1, 1, null, null).map(pose);
  const tip = B4._stampParts(parts, 3, 4, 1.1, 1, null, [0.25, 0.15]).map(pose);
  for(const [i, j] of [[0, 1], [0, 2], [1, 2]]){
    near(dist(tip[i], tip[j]), dist(flat[i], flat[j]), 1e-9, 'tilted stamp keeps part ' + i + '↔' + j + ' distance');
    ok(close(relPos(tip[i], tip[j]), relPos(flat[i], flat[j]), 1e-9), 'tilted stamp: part ' + j + ' stays put in part ' + i + '\'s frame');
  }

  //5. On a SLOPE (ground rises 0.3 m per m along +X), a stamp pitched to the slope keeps its
  //shape: world heights are measured against the base, then re-expressed per part.
  B4.director = { getHeightAt: (x, z) => 0.3 * x };
  const slopePose = (i) => ({ p: [i.x, i.yMode === 'absolute' ? i.yAbs : 0.3 * i.x + (i.yOffset || 0), i.z], R: C.instanceMat3(i) });
  const a5 = Math.atan(0.3);
  //yaw 0, tilt about Z by +alpha lifts the +X end (the same sign Line/Path's Follow uses).
  const sl = B4._stampParts(parts, 10, 0, 0, 1, null, [0, a5]).map(slopePose);
  for(const [i, j] of [[0, 1], [0, 2], [1, 2]]){
    near(dist(sl[i], sl[j]), dist(flat[i], flat[j]), 1e-9, 'slope stamp keeps part ' + i + '↔' + j + ' distance');
  }
  //The base part (lift 0) of a stamp pitched to match the slope sits on the ground.
  const sl0 = B4._stampParts([parts[0]], 10, 0, 0, 1, null, [0, a5])[0];
  near(sl0.yOffset, 0, 1e-9, 'slope stamp: the base part is still on the ground');
}

console.log('check-link: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
