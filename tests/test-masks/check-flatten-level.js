//check-flatten-level — Flatten to a Height on a Replace / Raise / Lower layer SETS the level.
//
//§1 Replace layer over floor-pristine ground with land from another layer: the centre lands ON
//   the level (it used to pull from the floor and plunge), whatever the Strength.
//§2 Raise layer: only fills up to the level; Lower layer: only cuts down to it.
//§3 Add layers are untouched: same bytes as before, and their signature stays blend-free.
//§4 The worker job (LayerReplayJob.run, spec.absolute) gives the sync replay's bytes.
//
//Run: node tests/test-masks/check-flatten-level.js

const H = require('./common.js');
const ALand = H.loadALand(['src/js/runtime/layers/LayerReplay.js', 'src/js/runtime/layers/LayerReplayJob.js',
                           'src/js/runtime/layers/TerrainCompositor.js']);
const L = ALand.runtime.layers, T = ALand.runtime.tools;
const tm = ALand.core.tileMath;
const TS = 32, C = 16 * TS + 16;

function world(){
  const map = new Map();
  const d = {
    _ready: true, heightSource: { tileSize: TS, maxLod: 0 }, _seaLevelN: null,
    heightCache: { map, get(id){ const e = map.get(id); return e ? e.tile : null; } },
    mapJson: { bounds: { verticalRange: [0, 100], heightEncoding: [0, 100] } },
    worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(), _heightJournal: new Map(), _compBase: {},
    _onTilePreEdit(id, lod, tile){ if(d._compBase[id] === undefined && tile && tile.data) d._compBase[id] = tile.data.slice(); },
    addHeightJournalDelta(id, x, y, texel, w, h, delta){ ALand.core.heightJournal.add(this._heightJournal, id, x, y, texel, w, h, delta); }
  };
  map.set(tm.tileId(0, 0, 0), { tile: { data: new Float32Array(TS * TS), width: TS, height: TS, x: 0, y: 0, lod: 0, texture: {} }, lastUsed: 0 });
  const eng = new T.BrushEngine(d);
  d.getBrushEngine = () => eng; d.paintStroke = o => eng.applyStroke(o);
  return d;
}
const ctx = (d) => ({ field: () => new T.HeightField(d), resolveTip: () => null, resolveBake: () => null });
function fold(plan){
  const d = world();
  L.TerrainCompositor.recompute(d, plan, ctx(d));
  return d.heightCache.get(tm.tileId(0, 0, 0)).data;
}
//Land: a wide raise on its own add layer, ~30 m in the middle (encoding 0..100 m, floor = 0).
const landOp = L.Operation({ layerId: 'land', kind: 'stroke', toolId: 'raise',
  payload: { radius: 30, strength: 1, hardness: 1, invert: false, dabs: Array(2).fill({ worldX: 16, worldZ: 16 }) } });
const land = { layerId: 'land', blend: 'add', opacity: 1, mask: null, ops: [{ op: landOp }] };
function flat(levelM, strength, direction){
  return L.Operation({ layerId: 'f', kind: 'stroke', toolId: 'flatten',
    params: { mode: 'height', levelM: levelM, direction: direction || 'both' },
    payload: { radius: 8, hardness: 0.5, strength: strength, invert: false, dabs: [{ worldX: 16, worldZ: 16 }] } });
}
const ground = fold([land]);
H.ok(ground[C] > 0.15, '§0 sanity: the land stands well off the floor (' + (ground[C] * 100).toFixed(1) + ' m)');
const g = ground[C];

//--- §1 replace -----------------------------------------------------------------------------------
{
  const lvl = Math.round(g * 100 * 0.5);                    //a level halfway down into the land
  for(const s of [0.2, 0.5, 1]){
    const r = fold([land, { layerId: 'f', blend: 'replace', opacity: 1, mask: null, ops: [{ op: flat(lvl, s) }] }]);
    H.near(r[C] * 100, lvl, 0.01, '§1 replace, strength ' + s + ': the centre is ON the level');
  }
  const hi = Math.round(g * 100) + 15;
  const up = fold([land, { layerId: 'f', blend: 'replace', opacity: 1, mask: null, ops: [{ op: flat(hi, 0.3) }] }]);
  H.near(up[C] * 100, hi, 0.01, '§1 replace above the land: built up to the level, not toward it');
  const r = fold([land, { layerId: 'f', blend: 'replace', opacity: 1, mask: null, ops: [{ op: flat(lvl, 0.5) }] }]);
  let below = 0;
  for(let i = 0; i < r.length; i++) if(r[i] < Math.min(ground[i], lvl / 100) - 1e-6) below++;
  H.ok(below === 0, '§1 nowhere goes below both the ground and the level (no plunge; ' + below + ' texels)');
  const edge = 16 * TS + 16 + 7;                            //inside the radius, soft falloff
  H.ok(r[edge] < ground[edge] - 1e-4 && r[edge] > lvl / 100 + 1e-4, '§1 the brush edge feathers between ground and level');
}

//--- §2 raise / lower layers --------------------------------------------------------------------
{
  const lo = Math.round(g * 100 * 0.5), hi = Math.round(g * 100) + 15;
  const raiseBelow = fold([land, { layerId: 'f', blend: 'raise', opacity: 1, mask: null, ops: [{ op: flat(lo, 1) }] }]);
  H.near(raiseBelow[C], g, 1e-6, '§2 raise layer, level below the ground: nothing cut');
  const raiseAbove = fold([land, { layerId: 'f', blend: 'raise', opacity: 1, mask: null, ops: [{ op: flat(hi, 0.2) }] }]);
  H.near(raiseAbove[C] * 100, hi, 0.01, '§2 raise layer, level above: filled up to it');
  const lowerAbove = fold([land, { layerId: 'f', blend: 'lower', opacity: 1, mask: null, ops: [{ op: flat(hi, 1) }] }]);
  H.near(lowerAbove[C], g, 1e-6, '§2 lower layer, level above the ground: nothing filled');
  const lowerBelow = fold([land, { layerId: 'f', blend: 'lower', opacity: 1, mask: null, ops: [{ op: flat(lo, 0.2) }] }]);
  H.near(lowerBelow[C] * 100, lo, 0.01, '§2 lower layer, level below: cut down to it');
}

//--- §3 add layers unchanged ---------------------------------------------------------------------
{
  const addL = { layerId: 'f', blend: 'add', opacity: 1, mask: null, ops: [{ op: flat(20, 0.5) }] };
  //By hand: an add layer's isolated replay pulls from the floor (0) by strength × falloff.
  const a = fold([addL]);
  H.near(a[C] * 100, 20 * 0.5, 0.01, '§3 add layer: still the old lerp (strength matters there)');
  H.ok(!L.TerrainCompositor._absFlat(addL) && L.TerrainCompositor._absFlat(Object.assign({}, addL, { blend: 'replace' })),
       '§3 only an absolute blend + a level flatten changes the signature');
  const meanOp = L.Operation({ layerId: 'f', kind: 'stroke', toolId: 'flatten', params: { mode: 'mean' },
    payload: { radius: 8, strength: 0.5, dabs: [{ worldX: 16, worldZ: 16 }] } });
  H.ok(!L.TerrainCompositor._absFlat({ blend: 'replace', ops: [{ op: meanOp }] }), '§3 a mean-flatten on replace keeps the old behaviour');
}

//--- §4 worker job parity ----------------------------------------------------------------------
{
  const op = flat(Math.round(g * 50), 0.4);
  const tiles = [{ id: tm.tileId(0, 0, 0), lod: 0, x: 0, y: 0, width: TS, height: TS, data: new Float32Array(TS * TS) }];
  const run = (abs) => L.LayerReplayJob.run({ tileSize: TS, maxLod: 0, verticalRange: [0, 100], tiles: tiles.map(t => Object.assign({}, t, { data: t.data.slice() })),
                                              ops: [op], tips: {}, bakes: {}, absolute: abs });
  const j = run(true).final.tiles[tm.tileId(0, 0, 0)];
  const d = world(); const c = Object.assign(ctx(d), { absolute: true });
  L.LayerReplay.replay(d, [{ op }], c);
  H.sameBytes(j, d.heightCache.get(tm.tileId(0, 0, 0)).data, '§4 worker job with spec.absolute = sync replay with ctx.absolute');
  const j0 = run(false).final.tiles[tm.tileId(0, 0, 0)];
  H.ok(Math.abs(j[C] - j0[C]) > 1e-3, '§4 …and the flag actually changes the replay');
}

H.done('check-flatten-level');
