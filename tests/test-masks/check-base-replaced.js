//check-base-replaced — a tile's pre-edit bytes swapped under the fold's cache must not double the stack.
//
//The editor fetches a height tile from tiles/height (the BAKED pyramid: every edit already in it)
//when it streams in before the project file says a pristine copy exists in tiles/height-src. The
//late re-source sweep (ground.js _repristineHeightTiles) puts the pristine bytes back. But the
//compositor caches each layer as ABSOLUTE tiles (base + layer) and folds by `entry − base`, so a
//fold that ran while the tile still held the baked bytes left entries with the bake inside them:
//after the swap the fold read `layer + (baked − pristine)` and applied every edit TWICE, on a tile
//stamped pristine. Dante's starry-desert, 2026-12-15, Firefox only (timing): the lod-2 root tile
//at 54.8 m against its children's 32.1 m — a ring of risen ground at the morph distance.
//
//§1 The hazard, for the record: refolding after the swap with the old cache doubles the layer.
//§2 LBP._baseReplaced (no fold in flight) drops the stale entries, re-bases the tile and the
//   scheduled refold lands on pristine + stack exactly.
//§3 The swap landing WHILE a fold is in flight: the fold commits on the old base, then its
//   completion re-bases, drops what it cached and the rerun lands exactly.
//§4 The boot sweep (nothing cached yet) schedules nothing.
//
//Run: node tests/test-masks/check-base-replaced.js

const fs = require('fs');
const path = require('path');
const H = require('./common.js');
const ALand = H.loadALand(['src/js/runtime/layers/LayerReplay.js', 'src/js/runtime/layers/LayerReplayJob.js',
                           'src/js/runtime/layers/TerrainCompositor.js']);
const L = ALand.runtime.layers, T = ALand.runtime.tools, tm = ALand.core.tileMath;
const TS = 32, ID = tm.tileId(0, 0, 0);

const whole = (fn) => Object.assign(H.gridAsset(TS, TS, TS, TS, fn), { worldX: TS, worldZ: TS });
const assets = { hill: whole((i) => 0.10 + 0.004 * i) };      //a whole-world Add bake, ~10–22 m
const pristine = new Float32Array(TS * TS).fill(0.05);         //the pre-bake ground

function makeDirector(startBytes){
  const map = new Map();
  const d = {
    _ready: true, heightSource: { tileSize: TS, maxLod: 0 }, _seaLevelN: null,
    mapJson: { bounds: { size: [TS, TS], verticalRange: [0, 100], heightEncoding: [0, 100] } },
    heightCache: { map, get(id){ const e = map.get(id); return e ? e.tile : null; }, has(id){ return map.has(id); } },
    worldAuthority: { invalidateTile(){} }, _modifiedHeightTiles: new Set(), _heightJournal: new Map(), _compBase: {},
    _onTilePreEdit(id, lod, t){ if(d._compBase[id] === undefined && t && t.data) d._compBase[id] = t.data.slice(); },
    _applyHeightJournalToTile(){},
    addHeightJournalDelta(id, x, y, texel, w, h, delta){ ALand.core.heightJournal.add(this._heightJournal, id, x, y, texel, w, h, delta); }
  };
  map.set(ID, { tile: { data: startBytes.slice(), width: TS, height: TS, x: 0, y: 0, lod: 0, _pristineSrc: false }, lastUsed: 0 });
  const eng = new T.BrushEngine(d); d.getBrushEngine = () => eng; d.paintStroke = o => eng.applyStroke(o);
  return d;
}

//--- the editor around terrain.js ---------------------------------------------------------------
const hillLayer = { id: 'hill', kind: 'terrain', name: 'Hill', visible: true, parentId: null, blend: 'add', opacity: 1,
                    opLog: { ops: [L.Operation({ layerId: 'hill', kind: 'bake', toolId: 'test', payload: { bakeId: 'hill' } })] } };
const frames = [];
const B = {
  layers: { _stack: { layers: [hillLayer], find(id){ return this.layers.find(l => l.id === id) || null; } } },
  director: null, _bakeAssets: assets, masks: null,
  _seaLevelM: () => null,
};
const LBP = B._layerBridge = { _sessInvalidate(){}, _textureDependsOnHeight: () => false };
global.window = { ALandEditor: B, ALand, requestAnimationFrame: (fn) => frames.push(fn) };
global.ALand = ALand;
new Function('window', 'ALand', fs.readFileSync(path.resolve(__dirname, '../../editor/src/layer-bridge/terrain.js'), 'utf8'))(global.window, ALand);
const TC = L.TerrainCompositor;
//pristine + the stack, once — by the real fold. It is also what a bake wrote to tiles/height.
function foldOf(bytes){
  const d = makeDirector(bytes);
  TC.recompute(d, LBP._buildFoldPlan(), { field: () => new T.HeightField(d), resolveTip: () => null, resolveBake: (id) => assets[id] || null });
  return d.heightCache.map.get(ID).tile.data.slice();
}
const truth = foldOf(pristine), baked = truth;

function worst(a, b){ let w = 0; for(let i = 0; i < a.length; i++) w = Math.max(w, Math.abs(a[i] - b[i])); return w; }
const tile = () => B.director.heightCache.map.get(ID).tile;
//What ground.js _repristineHeightTiles does to the tile before it calls LBP._baseReplaced.
function sweep(d){
  const t = d.heightCache.map.get(ID).tile;
  t.data.set(pristine); delete d._compBase[ID]; delete t._bakeSig; t._pristineSrc = true;
}
async function drain(){
  for(let guard = 0; guard < 20; guard++){
    await new Promise((ok) => setTimeout(ok, 0));
    if(!frames.length && !LBP._foldRunning && !LBP._pending) return;
    const f = frames.splice(0); f.forEach((fn) => fn());
  }
}
const M = (v) => (v * 100).toFixed(2) + ' m';

(async function(){
  //--- §1 the hazard ----------------------------------------------------------------------------
  {
    const d = B.director = makeDirector(baked);           //the tile streamed in from the bake
    LBP._scheduleRecompute(); await drain();               //a fold runs on it: entries carry the bake
    sweep(d);                                              //…then the pristine bytes come back
    TC.recompute(d, LBP._buildFoldPlan(), LBP._replayCtx());   //old behaviour: refold from the cache
    const e = worst(tile().data, truth);
    H.ok(e > 0.05, '§1 refolding over stale entries doubles the stack (off by ' + M(e) + ') — the bug this guards');
  }

  //--- §2 the fix, no fold in flight -----------------------------------------------------------
  {
    const d = B.director = makeDirector(baked);
    LBP._scheduleRecompute(); await drain();
    H.ok(d._layerCache && d._layerCache.hill, '§2 setup: a cached entry exists for the layer');
    sweep(d);
    LBP._baseReplaced({ [ID]: pristine.slice() });
    H.ok(!d._layerCache.hill, '§2 the stale entry is dropped');
    H.sameBytes(d._compBase[ID], pristine, '§2 the tile\'s pre-edit base is the pristine bytes');
    await drain();
    const e = worst(tile().data, truth);
    H.ok(e < 1e-6, '§2 the refold lands on pristine + stack exactly (worst ' + M(e) + ')');
  }

  //--- §3 the swap lands while a fold is in flight ---------------------------------------------
  {
    const d = B.director = makeDirector(baked);
    LBP._scheduleRecompute(); await drain();
    //A new op makes the next fold do real work, then start it and swap the base mid-flight.
    hillLayer.opLog.ops.push(L.Operation({ layerId: 'hill', kind: 'bake', toolId: 'test', payload: { bakeId: 'hill2' } }));
    assets.hill2 = whole(() => 0.01);
    LBP._scheduleRecompute(); frames.splice(0).forEach((fn) => fn());
    H.ok(LBP._foldRunning, '§3 setup: a fold is in flight');
    sweep(d);
    LBP._baseReplaced({ [ID]: pristine.slice() });
    await drain();
    const want = foldOf(pristine);
    const e = worst(tile().data, want);
    H.ok(e < 1e-6, '§3 after the in-flight fold lands and reruns: pristine + stack exactly (worst ' + M(e) + ')');
    H.sameBytes(d._compBase[ID], pristine, '§3 the base is the pristine bytes, not what the in-flight fold committed');
    hillLayer.opLog.ops.pop(); delete assets.hill2;
  }

  //--- §4 the boot sweep: nothing cached → nothing scheduled -----------------------------------
  {
    const d = B.director = makeDirector(pristine);
    d._layerCache = {};
    LBP._baseReplaced({ [ID]: pristine.slice() });
    H.ok(!frames.length && !LBP._pending, '§4 with no cached results the swap schedules no fold');
  }

  H.done('check-base-replaced');
})().catch((e) => { console.error(e); process.exit(1); });
