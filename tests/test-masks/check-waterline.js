//check-waterline — taming tall terrain without moving the coast.
//
//§1 L.waterlineSplit: a change split at sea level, each side scaled; continuous; the coastline
//   a full-strength layer reaches is pinned whatever the strengths; equal strengths = opacity.
//§2 Terrain fold: an 'add' layer at aboveWater 0.5 lands exactly waterlineSplit(ground, full)
//   per texel; ground the full layer left under water is untouched; 1/1 is byte-identical to a
//   plan that never heard of the fields.
//§3 Layer: the strengths round-trip through serializeLayer, and an untouched layer saves
//   without them (old projects stay byte-identical).
//§4 Height Curve (editor bridge B.heightCurveFn): identity by default, sea level fixed,
//   ceiling lands the peak exactly, nothing under the knee moves, monotone, no crease at the knee.
//
//Run: node tests/test-masks/check-waterline.js

const fs = require('fs');
const path = require('path');
const H = require('./common.js');
const ALand = H.loadALand(['src/js/runtime/layers/LayerReplay.js', 'src/js/runtime/layers/TerrainCompositor.js']);
const L = ALand.runtime.layers, T = ALand.runtime.tools;
const tm = ALand.core.tileMath;

//--- §1 split ------------------------------------------------------------------------------------
{
  const S = L.waterlineSplit;
  H.near(S(0.1, 0.5, 0.2, 0.5, 1), 0.35, 1e-12, '§1 raise across the waterline: below part whole, above part halved');
  H.near(S(0.1, 0.2, 0.2, 0.3, 1), 0.2, 1e-12, '§1 a lift that ends AT sea level stays there');
  H.near(S(0.3, 0.5, 0.2, 0.5, 0.1), 0.4, 1e-12, '§1 all-above change: scaled by kAbove only');
  H.near(S(0.0, 0.1, 0.2, 0.5, 0.25), 0.025, 1e-12, '§1 all-below change: scaled by kBelow only');
  H.near(S(0.5, 0.1, 0.2, 0.5, 0.25), 0.5 - (0.3 * 0.5 + 0.1 * 0.25), 1e-12, '§1 lowering across the waterline splits too');
  H.near(S(0.1, 0.5, 0.2, 0.6, 0.6), 0.1 + 0.4 * 0.6, 1e-12, '§1 equal strengths = plain opacity');
  H.ok(S(0.1, 0.5, 0.2, 1, 1) === 0.5 && S(0.4, 0.4, 0.2, 0, 0) === 0.4, '§1 1/1 is identity; no change stays no change');
  let mono = true, prev = -1;
  for(let i = 0; i <= 100; i++){ const v = S(0.1, i / 100, 0.2, 0.3, 0.8); if(i > 0 && v < prev - 1e-12) mono = false; prev = v; }
  H.ok(mono, '§1 monotone in the target height (no fold-over at the waterline)');
}

//--- §2 fold ---------------------------------------------------------------------------------------
const TS = 32;
function terrainWorld(seaN){
  const map = new Map();
  const director = {
    _ready: true, heightSource: { tileSize: TS, maxLod: 0 }, _seaLevelN: seaN,
    heightCache: { map, get(id){ const e = map.get(id); return e ? e.tile : null; } },
    mapJson: { bounds: { verticalRange: [0, 100], heightEncoding: [0, 100] } },
    worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(), _heightJournal: new Map(), _compBase: {},
    _onTilePreEdit(id, lod, tile){ if(director._compBase[id] === undefined && tile && tile.data) director._compBase[id] = tile.data.slice(); },
    addHeightJournalDelta(lod0TileId, x, y, texel, w, h, delta){ ALand.core.heightJournal.add(this._heightJournal, lod0TileId, x, y, texel, w, h, delta); }
  };
  map.set(tm.tileId(0, 0, 0), { tile: { data: new Float32Array(TS * TS).fill(0.2), width: TS, height: TS, x: 0, y: 0, lod: 0, texture: {} }, lastUsed: 0 });
  const engine = new T.BrushEngine(director);
  director.getBrushEngine = () => engine; director.paintStroke = o => engine.applyStroke(o);
  return director;
}
const ctx0 = (dir) => ({ field: () => new T.HeightField(dir), resolveTip: () => null, resolveBake: () => null });
function fold(plan, seaN){
  const dir = terrainWorld(seaN);
  L.TerrainCompositor.recompute(dir, plan, ctx0(dir));
  return dir.heightCache.get(tm.tileId(0, 0, 0)).data;
}
{
  //A soft raise: big in the middle, a falloff tail that never reaches sea level near the edge.
  const raise = L.Operation({ layerId: 'r', kind: 'stroke', toolId: 'raise',
    payload: { radius: 14, strength: 1, invert: false, dabs: [{ worldX: 16, worldZ: 16 }, { worldX: 16, worldZ: 16 }, { worldX: 16, worldZ: 16 }] } });
  const base = { layerId: 'r', blend: 'add', opacity: 1, mask: null, ops: [{ op: raise }] };
  const sea = 0.25;
  const full = fold([base], sea);
  const C = 16 * TS + 16;
  H.ok(full[C] > sea + 0.02, '§2 sanity: the raise crosses the waterline in the middle (' + full[C].toFixed(3) + ')');
  let belowTexels = 0;
  for(let i = 0; i < full.length; i++) if(full[i] > 0.2 && full[i] < sea) belowTexels++;
  H.ok(belowTexels > 0, '§2 sanity: some of the lift ends under water (' + belowTexels + ' texels)');

  const half = fold([Object.assign({}, base, { aboveWater: 0.5, belowWater: 1 })], sea);
  let worst = 0, coastMoved = 0;
  for(let i = 0; i < full.length; i++){
    const want = L.waterlineSplit(0.2, full[i], sea, 0.5, 1);
    worst = Math.max(worst, Math.abs(half[i] - want));
    if(full[i] <= sea && half[i] !== full[i]) coastMoved++;
  }
  H.ok(worst < 1e-6, '§2 aboveWater 0.5 = waterlineSplit per texel (worst ' + worst + ')');
  H.ok(coastMoved === 0, '§2 nothing the full layer left at/under sea level moved (' + coastMoved + ')');
  H.near(half[C], sea + (full[C] - sea) * 0.5, 1e-6, '§2 the peak keeps its below-water part and half the rest');

  //Opacity 0.5 for contrast: the coast sinks — the bug this exists for.
  const op = fold([Object.assign({}, base, { opacity: 0.5 })], sea);
  let sunk = 0;
  for(let i = 0; i < full.length; i++) if(full[i] > sea + 1e-4 && op[i] < sea) sunk++;
  H.ok(sunk > 0, '§2 …where plain opacity 0.5 drowns ' + sunk + ' texels of coast');

  const ident = fold([Object.assign({}, base, { aboveWater: 1, belowWater: 1 })], sea);
  H.sameBytes(ident, full, '§2 1/1 is byte-identical to a plan without the fields');

  //Replace blend composes too: the change toward the layer's height is what gets split.
  const flat = L.Operation({ layerId: 'f', kind: 'stroke', toolId: 'flatten',
    params: { mode: 'height', levelM: 60, direction: 'both' },
    payload: { radius: 14, hardness: 1, strength: 1, invert: false, dabs: [{ worldX: 16, worldZ: 16 }] } });
  const rp = { layerId: 'f', blend: 'replace', opacity: 1, mask: null, ops: [{ op: flat }] };
  const rFull = fold([rp], sea), rHalf = fold([Object.assign({}, rp, { aboveWater: 0.5 })], sea);
  H.near(rHalf[C], sea + (rFull[C] - sea) * 0.5, 1e-6, '§2 replace blend: split applies to the blended change');

  //No sea level → the 0 m line (normalized 0 here), so everything is "above".
  const ns = fold([Object.assign({}, base, { aboveWater: 0.5 })], null);
  H.near(ns[C], 0.2 + (full[C] - 0.2) * 0.5, 1e-6, '§2 no sea level: splits at 0 m (here the whole lift is above it)');
}

//--- §3 layer ------------------------------------------------------------------------------------
{
  const a = L.Layer({ kind: 'terrain', name: 'a' });
  H.ok(a.aboveWater === 1 && a.belowWater === 1, '§3 defaults 1/1');
  const sa = L.serializeLayer(a);
  H.ok(!('aboveWater' in sa) && !('belowWater' in sa), '§3 an untouched layer saves without the fields');
  a.aboveWater = 0.4; a.belowWater = 0.9;
  const b = L.Layer(JSON.parse(JSON.stringify(L.serializeLayer(a))));
  H.ok(b.aboveWater === 0.4 && b.belowWater === 0.9, '§3 strengths round-trip');
  H.ok(L.normalizeWaterStrength(7) === 1 && L.normalizeWaterStrength(-1) === 0 && L.normalizeWaterStrength('x') === 1, '§3 normalize clamps 0..1');
  const t = L.Layer({ kind: 'texture', name: 't' });
  H.ok(t.aboveWater === undefined, '§3 only terrain layers carry them');
}

//--- §4 height curve -------------------------------------------------------------------------------
{
  //terrain-tools.js is an editor part; load it over the minimum it checks for.
  const B = { layers: {}, _layerBridge: {} };
  const win = { ALandEditor: B, ALand };
  const src = fs.readFileSync(path.join(__dirname, '../../editor/src/layer-bridge/terrain-tools.js'), 'utf8');
  new Function('window', 'ALand', 'console', src)(win, ALand, { warn(){}, info(){}, log(){} });
  const F = B.heightCurveFn;
  H.ok(typeof F === 'function', '§4 B.heightCurveFn is exported');
  const peak = 250;
  const id = F({ scaleAbove: 1, scaleBelow: 1, ceilingM: 250, kneeM: 100 }, peak);
  let idOk = true;
  for(let x = -40; x <= 300; x += 7) if(Math.abs(id(x) - x) > 1e-9) idOk = false;
  H.ok(idOk, '§4 ceiling at the peak + 100% = identity');
  const f = F({ scaleAbove: 1, scaleBelow: 0.5, ceilingM: 120, kneeM: 40 }, peak);
  H.ok(f(0) === 0, '§4 sea level stays at sea level');
  H.near(f(peak), 120, 1e-6, '§4 the peak lands on the ceiling');
  H.ok(f(30) === 30 && f(40) === 40, '§4 nothing under the knee moves');
  H.near(f(-20), -10, 1e-12, '§4 depth scales below water');
  let mono = true, prev = -Infinity;
  for(let x = 0; x <= 400; x += 0.5){ const v = f(x); if(v < prev - 1e-9) mono = false; prev = v; }
  H.ok(mono, '§4 monotone (no ridge flips into a valley)');
  const slope = (f(40.01) - f(40)) / 0.01;
  H.near(slope, 1, 1e-3, '§4 slope 1 just above the knee (no crease)');
  const g = F({ scaleAbove: 0.5, scaleBelow: 1, ceilingM: 250, kneeM: 0 }, peak);
  H.near(g(peak), 125, 1e-9, '§4 Height 50% with the ceiling above the scaled peak = plain scale');
  const clip = F({ scaleAbove: 1, scaleBelow: 1, ceilingM: 60, kneeM: 80 }, peak);
  H.ok(clip(200) === 60 && clip(50) === 50, '§4 knee above the ceiling = flat clip at the ceiling');
  const tight = F({ scaleAbove: 1, scaleBelow: 1, ceilingM: 41, kneeM: 40 }, peak);
  H.ok(tight(peak) <= 41 + 1e-6 && tight(peak) > 40.9, '§4 a ceiling just over the knee still lands the peak on it (' + tight(peak) + ')');
}

//--- §5 the encoding floor ------------------------------------------------------------------------
//sunken-shores: pristine ground IS the floor (−50 m = 0), all land comes from layers. A lowering
//grid op on a layer of its own (Height Curve, Raise/Lower down, an erosion cut) used to replay
//onto 0, clamp, and contribute nothing — while a raising one (Depth) worked.
{
  function floorWorld(){
    const d = terrainWorld(0.25);
    d.heightCache.get(tm.tileId(0, 0, 0)).data.fill(0);
    return d;
  }
  const raise = L.Operation({ layerId: 'r', kind: 'stroke', toolId: 'raise',
    payload: { radius: 14, strength: 1, invert: false, dabs: [{ worldX: 16, worldZ: 16 }, { worldX: 16, worldZ: 16 }, { worldX: 16, worldZ: 16 }] } });
  const land = { layerId: 'r', blend: 'add', opacity: 1, mask: null, ops: [{ op: raise }] };
  const down = H.gridAsset(8, 8, TS, TS, () => -0.05);
  const curve = L.Operation({ layerId: 'c', kind: 'bake', toolId: 'curve', payload: { bakeId: 'g1' } });
  const lay = { layerId: 'c', blend: 'add', opacity: 1, mask: null, ops: [{ op: curve }] };
  const ctx = (dir) => ({ field: () => new T.HeightField(dir), resolveTip: () => null, resolveBake: (id) => id === 'g1' ? down : null });
  const foldF = (plan) => { const dir = floorWorld(); L.TerrainCompositor.recompute(dir, plan, ctx(dir)); return dir.heightCache.get(tm.tileId(0, 0, 0)).data; };
  const C = 16 * TS + 16;
  const a = foldF([land]), b = foldF([land, lay]);
  H.ok(a[C] > 0.1, '§5 sanity: land built up off the floor (' + a[C].toFixed(3) + ')');
  H.near(b[C], a[C] - 0.05, 1e-6, '§5 a lowering grid layer over floor-pristine ground lowers the land');
  H.ok(b[0] === 0, '§5 …and the composite still clamps at the floor where there is no land');

  //Bake then a Lower stroke in the SAME layer: the stroke reads the unclamped (negative) replay
  //and must not turn into a raise.
  const lower = L.Operation({ layerId: 'c', kind: 'stroke', toolId: 'lower',
    payload: { radius: 6, strength: 1, invert: false, dabs: [{ worldX: 16, worldZ: 16 }] } });
  const lay2 = { layerId: 'c', blend: 'add', opacity: 1, mask: null, ops: [{ op: curve }, { op: lower }] };
  const c = foldF([land, lay2]);
  H.ok(c[C] <= b[C] + 1e-7, '§5 a Lower after the bake never raises (' + c[C].toFixed(4) + ' vs ' + b[C].toFixed(4) + ')');
}

H.done('check-waterline');
