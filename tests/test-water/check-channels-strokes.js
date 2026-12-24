//check-channels-strokes — Solve Water replaces the Channels CARVE, never what the user painted there.
//
//_commitChannels (editor/src/layer-bridge/water.js) used to delete the whole Channels layer, and every
//stroke painted on it went with it. This runs the real function, cut out of its file, on the real layer
//store: the old carve goes (redo stack included), painted strokes stay, one new carve lands on top.
//
//Run: node tests/test-water/check-channels-strokes.js
const fs = require('fs'), path = require('path');
const H = require('../test-masks/common.js');
const ROOT = path.resolve(__dirname, '../..');
const ALand = H.loadALand();
const L = ALand.runtime.layers;

const win = { ALandEditor: {}, ALand };
new Function('window', 'ALand', fs.readFileSync(path.join(ROOT, 'editor/src/layer-store.js'), 'utf8'))(win, ALand);
const B = win.ALandEditor;
B._bakeAssets = {};
if(!B.layers._stack) B.layers.init();

const src = fs.readFileSync(path.join(ROOT, 'editor/src/layer-bridge/water.js'), 'utf8');
const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); if(a < 0 || b < 0) throw new Error('not found: ' + from); return src.slice(a, b); };
new Function('B', cut('  B.channelLayers = function(){', '  B.generateWaterSolve ='))(B);
let bakes = 0;
const LBP = { _storeBakeAsset(){ const id = 'bake-' + (++bakes); B._bakeAssets[id] = {}; return id; }, _afterDeltaCommit(){} };
const commit = new Function('B', 'L', 'LBP', 'ALand', 'n', 'size',
  cut('    function _commitChannels(', '\n  };\n') + '\nreturn _commitChannels;')(B, L, LBP, ALand, 8, [100, 100]);
const solve = () => commit(new Float32Array(64), null, [], []);
const stroke = (id) => { const op = L.Operation({ layerId: id, kind: 'stroke', toolId: 'raise', payload: {} }); B.layers.recordStroke(id, op); return op; };
const has = (op) => B.layers.list().some((l) => l.opLog && l.opLog.ops.indexOf(op) >= 0);
const count = () => B.layers.list().length;

const before = count();
solve();
const first = B.channelLayers()[0];
H.ok(B.channelLayers().length === 1 && count() === before + 1, 'the first solve adds one Channels layer');
solve();
H.ok(B.channelLayers().length === 1 && count() === before + 1 && !B.layers.find(first.layer.id), 'an untouched one is replaced whole, as before');

const ch = B.channelLayers()[0].layer;
const a = stroke(ch.id), b = stroke(ch.id);
B.layers.select(ch.id);
solve();
H.ok(has(a) && has(b), 'strokes painted on the Channels layer survive the next solve');
H.ok(B.channelLayers().length === 1 && B.channelLayers()[0].layer.id !== ch.id, '...with exactly one carve, in its own layer');
const ls = B.layers.list();
H.ok(ls.indexOf(B.channelLayers()[0].layer) < ls.indexOf(ch), '...above the strokes (it composes last)');
H.ok(ch.name === 'Channels (painted)' && B.layers.activeId() === ch.id, '...and the painted layer says so and stays selected');
const n1 = count();
solve(); solve();
H.ok(count() === n1 && has(a) && has(b) && B.channelLayers().length === 1, 'solving again adds no layers and loses nothing');

//undo then redo on the painted layer must not bring an old carve back
const c2 = B.channelLayers()[0].layer, s = stroke(c2.id);
B.layers.select(c2.id);
B.layers.undoActive(); B.layers.undoActive();      //the stroke, then the carve itself
const keep = stroke(c2.id); B.layers._redo[c2.id] = [L.Operation({ layerId: c2.id, kind: 'bake', toolId: 'channels', payload: { bakeId: 'old' } })];
c2.opLog.append(L.Operation({ layerId: c2.id, kind: 'bake', toolId: 'channels', payload: { bakeId: 'x' } }));
solve();
H.ok(has(keep) && !has(s), 'an undone stroke stays undone, a painted one stays');
B.layers.select(c2.id); B.layers.redoActive();
H.ok(B.channelLayers().length === 1, 'redo cannot bring the old carve back beside the new one');
H.done('check-channels-strokes');
