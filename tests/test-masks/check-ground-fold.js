//check-ground-fold — the authoring ground under a NON-ADDITIVE stack is what the fold makes.
//
//The road carve solves against B.ground0At minus every filed route carve. ground0At composes
//LOD-0 tiles off pristine, away from the render cache, and used to do it with the stream-in
//recipe `pristine + journal + grids`: purely additive. A Replace layer does not add, it wins
//(and a Raise/Lower clamps, a mask gates, a fade scales), so on a world built up from a flat
//seabed by Add AND Replace layers — Dante's Sunken Shores — the "ground" the road was solved on
//stood metres away from the real hill: the road flew over it and the carve dug the hill out.
//
//§1 Under Add + Replace(import) + Replace(stroke) + a "Route carves" Add layer on top, the
//   composed LOD-0 tile equals a real TerrainCompositor fold of the same plan.
//§2 …and ground − Σcarves (the road's pre-carve ground) equals the fold WITHOUT the carve layer.
//§3 The old additive recipe is wrong on this stack (so §1 is not passing by accident).
//§4 Re-carving a road does not re-fold the ground beneath it (cached), and stays exact.
//§5 An additive stack still takes the plain recipe (no fold at all).
//
//Run: node tests/test-masks/check-ground-fold.js

const fs = require('fs');
const path = require('path');
const H = require('./common.js');
const ALand = H.loadALand(['src/js/runtime/layers/LayerReplay.js', 'src/js/runtime/layers/LayerReplayJob.js',
                           'src/js/runtime/layers/TerrainCompositor.js']);
const L = ALand.runtime.layers, T = ALand.runtime.tools, tm = ALand.core.tileMath;
const TS = 32, ID = tm.tileId(0, 0, 0), CARVES = 'Route carves';

//--- the live session the editor part sees ----------------------------------------------------------
const pristine = new Float32Array(TS * TS);              //a flat seabed on the encoding floor
const assets = {};
const director = {
  _ready: true, heightSource: { tileSize: TS, maxLod: 0 }, _seaLevelN: null,
  heightCache: { map: new Map(), get(id){ const e = this.map.get(id); return e ? e.tile : null; }, has(id){ return this.map.has(id); } },
  mapJson: { bounds: { size: [TS, TS], verticalRange: [0, 100], heightEncoding: [0, 100] } },
  _compBase: { [ID]: pristine },                         //_ground0Fetch's first pristine source
  _heightJournal: new Map(),
  _applyHeightJournalToTile(){},                         //strokes live in the journal; none needed for §3/§5
};
let stackLayers = [];
let foldCalls = 0;
const B = {
  layers: { _stack: { layers: [], find(id){ return this.layers.find(l => l.id === id) || null; } } },
  director, _bakeAssets: assets, masks: null,
  _groundGaps: () => 0,
  getWorldSize: () => [TS, TS],
};
const LBP = B._layerBridge = {
  ROUTE_CARVE_LAYER: CARVES,
  //The editor's own plan builder walks the layer store; this one takes the list straight (bottom-to-top).
  _buildFoldPlan(){
    const plan = stackLayers.map(l => ({ layerId: l.id, blend: l.blend, opacity: 1, mask: null, maskRef: null,
                                         gpath: [], aboveWater: 1, belowWater: 1, ops: l.ops.map(op => ({ op })) }));
    plan.groups = null;
    return plan;
  },
  _replayCtx: () => ({ field: () => new T.HeightField(director), resolveTip: () => null,
                       resolveBake: (id) => assets[id] || null, resolveNoise: () => null, maskTile: () => null }),
  _visibleBakeEntries(){
    const out = [];
    for(const l of stackLayers) for(const op of l.ops){
      const a = op.kind === 'bake' && op.payload && assets[op.payload.bakeId];
      if(a) out.push({ asset: a, opacity: 1 });
    }
    return out;
  }
};
B._needsFold = () => stackLayers.some(l => l.blend !== 'add');
function setStack(list){
  stackLayers = list;
  B.layers._stack.layers = list.slice().reverse().map(l => ({ id: l.id, kind: 'terrain', name: l.name || l.id }));
  B._invalidateGround0();
}

global.window = { ALandEditor: B, ALand };
global.ALand = ALand;
new Function('window', 'ALand', fs.readFileSync(path.resolve(__dirname, '../../editor/src/layer-bridge/ground.js'), 'utf8'))(global.window, ALand);
const TC = L.TerrainCompositor, realRecompute = TC.recompute;
TC.recompute = function(){ foldCalls++; return realRecompute.apply(this, arguments); };

//--- the stack -------------------------------------------------------------------------------------
const whole = (fn) => Object.assign(H.gridAsset(TS, TS, TS, TS, fn), { worldX: TS, worldZ: TS });
assets.hill = whole((i) => 0.10 + 0.004 * i);                    //an Add hill, 10 m rising to ~22 m
const reg = { originX: 4, originZ: 4, spanX: 20, spanZ: 20 };
assets.imp = Object.assign(H.gridAsset(20, 20, 20, 20, () => 0.30 - 0), reg, { worldX: TS, worldZ: TS });  //import: 30 m, absolute
assets.carve1 = Object.assign(H.gridAsset(8, 8, 8, 8, () => -0.03), { originX: 12, originZ: 12, spanX: 8, spanZ: 8, worldX: TS, worldZ: TS });
assets.carve2 = Object.assign(H.gridAsset(8, 8, 8, 8, () => -0.05), { originX: 12, originZ: 12, spanX: 8, spanZ: 8, worldX: TS, worldZ: TS });
const bake = (layerId, bakeId, extra) => L.Operation({ layerId, kind: 'bake', toolId: 'test', payload: Object.assign({ bakeId }, extra || {}) });
const stroke = (layerId, toolId, x, z, r) => L.Operation({ layerId, kind: 'stroke', toolId, params: {},
  payload: { radius: r, hardness: 1, strength: 1, invert: false, dabs: [{ worldX: x, worldZ: z }, { worldX: x, worldZ: z }] } });

const hill = { id: 'hill', blend: 'add', ops: [bake('hill', 'hill')] };
const imp = { id: 'imp', blend: 'replace', ops: [bake('imp', 'imp', { region: { originX: 4, originZ: 4, spanX: 20, spanZ: 20 } })] };
const sculpt = { id: 'sculpt', blend: 'replace', ops: [stroke('sculpt', 'raise', 24, 10, 6)] };
const carves = (id) => ({ id: 'rc', name: CARVES, blend: 'add', ops: [bake('rc', id, { routeId: 'r1' })] });

//The truth: the real fold, on its own world.
function truth(list){
  const map = new Map();
  const d = {
    _ready: true, heightSource: director.heightSource, _seaLevelN: null, mapJson: director.mapJson,
    heightCache: { map, get(id){ const e = map.get(id); return e ? e.tile : null; }, has(id){ return map.has(id); } },
    worldAuthority: { invalidateTile(){} }, _modifiedHeightTiles: new Set(), _heightJournal: new Map(), _compBase: {},
    _onTilePreEdit(id, lod, t){ if(d._compBase[id] === undefined && t && t.data) d._compBase[id] = t.data.slice(); },
    addHeightJournalDelta(id, x, y, texel, w, h, delta){ ALand.core.heightJournal.add(this._heightJournal, id, x, y, texel, w, h, delta); }
  };
  map.set(ID, { tile: { data: pristine.slice(), width: TS, height: TS, x: 0, y: 0, lod: 0 }, lastUsed: 0 });
  const eng = new T.BrushEngine(d); d.getBrushEngine = () => eng; d.paintStroke = o => eng.applyStroke(o);
  const plan = list.map(l => ({ layerId: l.id, blend: l.blend, opacity: 1, mask: null, ops: l.ops.map(op => ({ op })) }));
  realRecompute.call(TC, d, plan, { field: () => new T.HeightField(d), resolveTip: () => null, resolveBake: (id) => assets[id] || null });
  return map.get(ID).tile.data;
}
function worst(a, b){ let w = 0; for(let i = 0; i < a.length; i++) w = Math.max(w, Math.abs(a[i] - b[i])); return w; }
async function composed(){ const t = await LBP._composedLod0Tile(0, 0); return t.data; }
function minusCarves(data, ids){
  const t = { data: data.slice(), width: TS, height: TS, lod: 0, x: 0, y: 0 };
  for(const id of ids){ const a = assets[id], neg = Object.assign({}, a, { delta: a.delta.map(v => -v) });
    L.LayerReplay.applyBakeAssetToTile({ heightSource: director.heightSource }, t, ID, neg, 1, true); }
  return t.data;
}

(async function(){
  //--- §1 / §2 ---------------------------------------------------------------------------------
  setStack([hill, imp, sculpt, carves('carve1')]);
  const T1 = truth([hill, imp, sculpt, carves('carve1')]);
  const P1 = truth([hill, imp, sculpt]);
  const g1 = await composed();
  const e1 = worst(g1, T1);
  H.ok(e1 < 1e-5, '§1 composed LOD-0 ground equals the real fold under Add + Replace + carves (worst ' + (e1 * 100).toFixed(4) + ' m)');
  const e2 = worst(minusCarves(g1, ['carve1']), P1);
  H.ok(e2 < 1e-5, '§2 ground − Σcarves equals the fold without the carve layer: the road\'s pre-carve ground (worst ' + (e2 * 100).toFixed(4) + ' m)');

  //--- §3 the bug, for the record ------------------------------------------------------------------
  const old = LBP._composeHeightTileFromPristine;
  const keep = B._needsFold; B._needsFold = () => false;
  const add = old({ data: pristine.slice(), width: TS, height: TS, lod: 0, x: 0, y: 0 }, ID).data;
  B._needsFold = keep;
  const e3 = worst(add, T1);
  H.ok(e3 > 0.05, '§3 the additive recipe is metres off on this stack (worst ' + (e3 * 100).toFixed(1) + ' m) — §1 is not a tautology');

  //--- §4 a re-carve reuses the folded ground ------------------------------------------------------
  foldCalls = 0;
  setStack([hill, imp, sculpt, carves('carve2')]);
  const g2 = await composed();
  H.ok(foldCalls === 0, '§4 re-carving a road does not re-fold the ground beneath it (' + foldCalls + ' folds)');
  const e4 = worst(g2, truth([hill, imp, sculpt, carves('carve2')]));
  H.ok(e4 < 1e-5, '§4 …and the new carve lands exactly (worst ' + (e4 * 100).toFixed(4) + ' m)');
  foldCalls = 0;
  const sculpt2 = { id: 'sculpt', blend: 'replace', ops: sculpt.ops.concat([stroke('sculpt', 'raise', 8, 24, 5)]) };
  setStack([hill, imp, sculpt2, carves('carve2')]);
  const g3 = await composed();
  H.ok(foldCalls > 0, '§4 an edit UNDER the roads does re-fold (' + foldCalls + ' folds)');
  const e5 = worst(g3, truth([hill, imp, sculpt2, carves('carve2')]));
  H.ok(e5 < 1e-5, '§4 …and matches the fold (worst ' + (e5 * 100).toFixed(4) + ' m)');

  //--- §5 additive stacks keep the plain recipe ----------------------------------------------------
  foldCalls = 0;
  setStack([hill, carves('carve1')]);
  const g5 = await composed();
  H.ok(foldCalls === 0, '§5 an all-Add stack composes without folding');
  const e6 = worst(g5, truth([hill, carves('carve1')]));
  H.ok(e6 < 1e-5, '§5 …and is still exact (worst ' + (e6 * 100).toFixed(4) + ' m)');

  //--- §6 a corridor of tiles folds once, and brushes across tile edges still land ----------------
  {
    const W = 2 * TS;
    director.mapJson.bounds.size = [W, W];
    B.getWorldSize = () => [W, W];
    const ids = [];
    for(let ty = 0; ty < 2; ty++) for(let tx = 0; tx < 2; tx++){ const id = tm.tileId(0, tx, ty); ids.push([tx, ty, id]); director._compBase[id] = new Float32Array(TS * TS); }
    const ground = { id: 'g2', blend: 'add', ops: [stroke('g2', 'raise', 32, 32, 30), stroke('g2', 'raise', 20, 40, 12)] };
    const big = { id: 'big', blend: 'replace', ops: [stroke('big', 'raise', 31, 33, 18), stroke('big', 'smooth', 32, 30, 10), stroke('big', 'lower', 40, 24, 6)] };
    const list = [ground, big, carves('carve1')];
    //Truth: every tile resident at once.
    const map = new Map();
    const d = {
      _ready: true, heightSource: director.heightSource, _seaLevelN: null, mapJson: director.mapJson,
      heightCache: { map, get(id){ const e = map.get(id); return e ? e.tile : null; }, has(id){ return map.has(id); } },
      worldAuthority: { invalidateTile(){} }, _modifiedHeightTiles: new Set(), _heightJournal: new Map(), _compBase: {},
      _onTilePreEdit(id, lod, t){ if(d._compBase[id] === undefined && t && t.data) d._compBase[id] = t.data.slice(); },
      addHeightJournalDelta(id, x, y, texel, w, h, delta){ ALand.core.heightJournal.add(this._heightJournal, id, x, y, texel, w, h, delta); }
    };
    for(const [tx, ty, id] of ids) map.set(id, { tile: { data: new Float32Array(TS * TS), width: TS, height: TS, x: tx, y: ty, lod: 0 }, lastUsed: 0 });
    const eng = new T.BrushEngine(d); d.getBrushEngine = () => eng; d.paintStroke = o => eng.applyStroke(o);
    const plan = list.map(l => ({ layerId: l.id, blend: l.blend, opacity: 1, mask: null, ops: l.ops.map(op => ({ op })) }));
    realRecompute.call(TC, d, plan, { field: () => new T.HeightField(d), resolveTip: () => null, resolveBake: (id) => assets[id] || null });

    setStack(list);
    await B.ensureGround0(0, 0, W - 1, W - 1);              //what a road edit does first: warm its corridor
    foldCalls = 0;
    let w6 = 0;
    for(const [tx, ty, id] of ids){
      const t = await LBP._composedLod0Tile(tx, ty);
      w6 = Math.max(w6, worst(t.data, map.get(id).tile.data));
    }
    H.ok(foldCalls === 1, '§6 four warmed tiles compose in ONE fold (' + foldCalls + ')');
    H.ok(w6 < 1e-5, '§6 …and Raise/Smooth/Lower across the tile corner land as the all-resident fold has them (worst ' + (w6 * 100).toFixed(4) + ' m)');
  }

  //--- §7 a tile composed before its neighbour loaded is redone when it does (no seam) ------------
  //Smooth reads across the tile edge. Tile A composed alone smooths against nothing on the far
  //side; its neighbour B, composed later WITH A beside it, smooths properly — and the shared edge
  //no longer agrees: a step exactly on the tile boundary, which every road crossing it rode over
  //("it juts hard up or down" where the road crosses a region intersection).
  {
    const W = 4 * TS, Z0 = 2 * TS;
    director.mapJson.bounds.size = [W, W];
    B.getWorldSize = () => [W, W];
    const A = tm.tileId(0, 0, 2), Bt = tm.tileId(0, 1, 2);
    director._compBase[A] = new Float32Array(TS * TS); director._compBase[Bt] = new Float32Array(TS * TS);
    const hillOp = { id: 'h7', blend: 'add', ops: [stroke('h7', 'raise', 30, Z0 + 16, 14), stroke('h7', 'raise', 36, Z0 + 12, 5)] };
    const sm = { id: 's7', blend: 'replace', ops: [stroke('s7', 'smooth', TS, Z0 + 16, 9), stroke('s7', 'smooth', TS + 1, Z0 + 14, 9)] };
    const list7 = [hillOp, sm, carves('carve1')];
    setStack(list7);
    await B.ensureGround0(0, Z0, TS - 1, Z0 + TS - 1);      //only A is in hand
    const a1 = (await LBP._composedLod0Tile(0, 2)).data;
    await B.ensureGround0(TS, Z0, 2 * TS - 1, Z0 + TS - 1); //now B arrives
    const a2 = (await LBP._composedLod0Tile(0, 2)).data, b2 = (await LBP._composedLod0Tile(1, 2)).data;
    let seam = 0, before = 0;
    for(let r = 0; r < TS; r++){
      seam = Math.max(seam, Math.abs(a2[r * TS + TS - 1] - b2[r * TS]));
      before = Math.max(before, Math.abs(a1[r * TS + TS - 1] - b2[r * TS]));
    }
    H.ok(before > 1e-4, '§7 control: composed alone, A\'s edge disagrees with B\'s (' + (before * 100).toFixed(2) + ' cm) — the step this guards against');
    H.ok(seam < 1e-6, '§7 once B is in hand, A is redone and the shared edge agrees (' + (seam * 100).toFixed(4) + ' cm)');
  }

  H.done('check-ground-fold');
})().catch(e => { console.error(e); process.exit(1); });
