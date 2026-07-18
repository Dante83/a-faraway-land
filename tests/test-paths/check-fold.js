//check-fold — the route op lifecycle through ObjectCompositor.fold on a paths-kind layer:
//path ops supersede by pathId, `removed` tombstones a whole route, and the fold caches
//instances + vector defs on the layer's kind-named placement payload (layer.paths).
const { loadLayers, assert } = require('./common');

const L = loadLayers();

function pathOp(layerId, def){ return L.Operation({ layerId, kind: 'path', toolId: 'road', payload: def }); }
function inst(id, x){ return { id, assetId: 'brick', x, z: 0, scale: 1, rotationY: 0, pathId: 'route-1' }; }

const layer = L.Layer({ kind: 'paths', name: 'Routes' });

//1. Commit a route with two instances.
layer.opLog.append(pathOp(layer.id, {
  pathId: 'route-1', points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 50 }], curve: 'curve',
  seed: 9, params: { widthM: 3 }, spans: [{ s0: 0, s1: 50, state: 'surface' }],
  instances: [inst('route-1:0', 0), inst('route-1:1', 2)]
}));
let out = L.ObjectCompositor.fold(layer);
assert(out.length === 2, 'first commit folds 2 instances');
assert(layer.paths.instances.length === 2, 'fold caches instances on layer.paths (kind-named payload)');
assert(layer.paths.paths['route-1'] && layer.paths.paths['route-1'].points.length === 2, 'fold caches the vector def');
assert(layer.paths.paths['route-1'].spans && layer.paths.paths['route-1'].spans.length === 1, 'spans ride the cached def');

//2. Edit (same pathId, new instances) supersedes — never stacks. Joins (endpoint snap
//records) ride the def through the fold cache.
layer.opLog.append(pathOp(layer.id, {
  pathId: 'route-1', points: [{ x: 0, y: 0, z: 0 }, { x: 10, y: 0, z: 60 }], curve: 'curve',
  seed: 9, params: { widthM: 3 }, joins: [{ node: 0, toPath: 'route-9', toNode: 2 }],
  instances: [inst('route-1:0', 1), inst('route-1:1', 3), inst('route-1:2', 5)]
}));
out = L.ObjectCompositor.fold(layer);
assert(out.length === 3, `edit supersedes (3 instances, got ${out.length})`);
assert(out[0].x === 1, 'superseding op\'s instances win');
assert(layer.paths.paths['route-1'].points[1].x === 10, 'def reflects the edit');
assert(layer.paths.paths['route-1'].joins && layer.paths.paths['route-1'].joins[0].toPath === 'route-9',
       'joins (endpoint snap records) ride the cached def');

//3. removed tombstones the route (and an undo of that op — dropping it — restores it).
layer.opLog.append(pathOp(layer.id, { pathId: 'route-1', removed: true }));
out = L.ObjectCompositor.fold(layer);
assert(out.length === 0, 'removed: instances fold away');
assert(!layer.paths.paths['route-1'], 'removed: def is gone');
layer.opLog.pop();
out = L.ObjectCompositor.fold(layer);
assert(out.length === 3 && !!layer.paths.paths['route-1'], 'popping the remove op restores the route');

//4. Objects layers keep their own cache untouched (payload precedence: layer.objects first).
const objLayer = L.Layer({ kind: 'objects', name: 'Props' });
objLayer.opLog.append(L.Operation({ layerId: objLayer.id, kind: 'place',
  payload: { instances: [{ id: 'i1', assetId: 'rock', x: 0, z: 0 }] } }));
L.ObjectCompositor.fold(objLayer);
assert(objLayer.objects.instances.length === 1, 'objects layers still cache on layer.objects');

console.log(process.exitCode ? 'check-fold: FAILURES' : 'check-fold: all ok');
