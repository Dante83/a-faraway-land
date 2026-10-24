//check-water-selection-ops — the ops Water ▸ Selection files fold the way the water layer reads.
//
//The selection tools (editor/src/layer-bridge/water.js: fileWaterTransformItems, patchWaterItems,
//deleteWaterItems, _duplicateWaterItems) file ordinary ObjectCompositor ops on a water layer.
//This replays those exact op shapes through the real compositor:
//§1 'xform' moves ONLY the named intents, by (dx,dz), and keeps their water fields.
//§2 a 'place' retune with the SAME id replaces the intent (level edit), not a twin.
//§3 'erase' with several removedIds drops them all; 'place' clones with fresh ids add copies.
//
//Run: node tests/test-water/check-water-selection-ops.js

const H = require('../test-masks/common.js');
const ALand = H.loadALand(['src/js/runtime/layers/ObjectCompositor.js']);
const L = ALand.runtime.layers;

const lake = { id: 'wtr-1', waterKind: 'lake', x: 100, z: 200, levelM: 12 };
const src  = { id: 'wtr-2', waterKind: 'source', x: 300, z: 50, flowVolume: 40 };
const sink = { id: 'wtr-3', waterKind: 'sink', x: 10, z: 10, absorbRate: 70, radiusM: 4 };
function layerWith(ops){
  const l = L.Layer({ kind: 'water', name: 'Water' });
  l.opLog.append(L.Operation({ layerId: l.id, kind: 'place', toolId: 'place', payload: { instances: [lake, src, sink] } }));
  for(const o of ops) l.opLog.append(L.Operation(Object.assign({ layerId: l.id }, o)));
  return L.ObjectCompositor.fold(l);
}
const byId = (list) => { const m = {}; for(const i of list) m[i.id] = i; return m; };

//§1
{
  const f = byId(layerWith([{ kind: 'xform', toolId: 'transform',
    payload: { ids: ['wtr-1', 'wtr-2'], dx: 5, dz: -7, dy: 0, dAngle: 0, dScale: 1, pivotX: 200, pivotZ: 125, pivotY: 0 } }]));
  H.ok(f['wtr-1'].x === 105 && f['wtr-1'].z === 193, '§1 lake moved by (5,-7)');
  H.ok(f['wtr-2'].x === 305 && f['wtr-2'].z === 43, '§1 source moved by (5,-7)');
  H.ok(f['wtr-3'].x === 10 && f['wtr-3'].z === 10, '§1 the unselected sink stayed');
  H.ok(f['wtr-1'].waterKind === 'lake' && f['wtr-1'].levelM === 12 && f['wtr-2'].flowVolume === 40, '§1 water fields survive the move');
}
//§2
{
  const list = layerWith([{ kind: 'place', toolId: 'retune', payload: { instances: [Object.assign({}, lake, { levelM: 30 })] } }]);
  H.ok(list.length === 3 && byId(list)['wtr-1'].levelM === 30, '§2 a same-id retune replaces the lake (3 intents, level 30)');
}
//§3
{
  const gone = layerWith([{ kind: 'erase', toolId: 'delete', payload: { removedIds: ['wtr-1', 'wtr-3'] } }]);
  H.ok(gone.length === 1 && gone[0].id === 'wtr-2', '§3 erase with two ids removes both');
  const dup = layerWith([{ kind: 'place', toolId: 'duplicate', payload: { instances: [Object.assign({}, src, { id: 'wtr-9', x: 320 })] } }]);
  H.ok(dup.length === 4 && byId(dup)['wtr-9'].waterKind === 'source' && byId(dup)['wtr-2'].x === 300, '§3 duplicate adds a copy, the original stays');
}
H.done('check-water-selection-ops');
