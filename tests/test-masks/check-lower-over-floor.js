//check-lower-over-floor — a Lower stroke on an Add layer digs into OTHER layers' land even when the
//pristine ground sits on the encoding floor (sunken-shores: a −50 m seabed, all land from layers).
//
//Every layer replays ISOLATED (pristine + its own ops). Over a floor pristine that surface is 0, so
//clamping the replay to [0,1] pinned every lowering dab there: the canyon cut showed while painting,
//then the refold (forced by a Replace layer in the stack) erased it.
//
//§1 Lower on a top Add layer, over land from a layer below, with a Replace layer between: it digs.
//§2 …by the same depth as over an all-Add stack (the replay doesn't care what forced the refold).
//§3 The composite still never goes below the floor (the fold clamps it, not the replay).
//§4 Raise/Lower on one layer over the floor still cancel (the replay keeps the dip it made).
//
//Run: node tests/test-masks/check-lower-over-floor.js

const H = require('./common.js');
const ALand = H.loadALand(['src/js/runtime/layers/LayerReplay.js', 'src/js/runtime/layers/LayerReplayJob.js',
                           'src/js/runtime/layers/TerrainCompositor.js']);
const L = ALand.runtime.layers, T = ALand.runtime.tools;
const tm = ALand.core.tileMath;
const TS = 32, C = 16 * TS + 16, ID = tm.tileId(0, 0, 0);

function world(){
  const map = new Map();
  const d = {
    _ready: true, heightSource: { tileSize: TS, maxLod: 0 }, _seaLevelN: null,
    heightCache: { map, get(id){ const e = map.get(id); return e ? e.tile : null; }, has(id){ return map.has(id); } },
    mapJson: { bounds: { verticalRange: [0, 100], heightEncoding: [0, 100] } },
    worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(), _heightJournal: new Map(), _compBase: {},
    _onTilePreEdit(id, lod, tile){ if(d._compBase[id] === undefined && tile && tile.data) d._compBase[id] = tile.data.slice(); },
    addHeightJournalDelta(id, x, y, texel, w, h, delta){ ALand.core.heightJournal.add(this._heightJournal, id, x, y, texel, w, h, delta); }
  };
  map.set(ID, { tile: { data: new Float32Array(TS * TS), width: TS, height: TS, x: 0, y: 0, lod: 0, texture: {} }, lastUsed: 0 });
  const eng = new T.BrushEngine(d);
  d.getBrushEngine = () => eng; d.paintStroke = o => eng.applyStroke(o);
  return d;
}
const ctx = (d) => ({ field: () => new T.HeightField(d), resolveTip: () => null, resolveBake: () => null });
function fold(plan){ const d = world(); L.TerrainCompositor.recompute(d, plan, ctx(d)); return d.heightCache.get(ID).data.slice(); }

function stroke(layerId, toolId, x, opts){
  opts = opts || {};
  return L.Operation({ layerId, kind: 'stroke', toolId, params: opts.params || {},
    payload: { radius: opts.radius || 8, hardness: opts.hardness != null ? opts.hardness : 0.5, strength: opts.strength || 1,
               invert: false, dabs: Array(opts.n || 1).fill({ worldX: x, worldZ: 16 }) } });
}
const layer = (layerId, blend, ops) => ({ layerId, blend, opacity: 1, mask: null, ops: ops.map(op => ({ op })) });

const land = layer('land', 'add', [stroke('land', 'raise', 16, { radius: 30, hardness: 1, n: 3 })]);
//A Replace layer elsewhere in the stack (smooths far from the cut) — what forces a full refold.
const rep = layer('rep', 'replace', [stroke('rep', 'smooth', 4, { radius: 3 })]);
const ground = fold([land, rep]);
H.ok(ground[C] > 0.2, '§0 sanity: land stands off the floor (' + (ground[C] * 100).toFixed(1) + ' m)');

//--- §1/§2 --------------------------------------------------------------------------------------
const dig = layer('top', 'add', [stroke('top', 'lower', 16, { radius: 8, hardness: 1 })]);
const cut = fold([land, rep, dig]);
H.ok(cut[C] < ground[C] - 0.005, '§1 Lower on the top Add layer digs into the land below (' +
     (ground[C] * 100).toFixed(1) + ' → ' + (cut[C] * 100).toFixed(1) + ' m)');
const allAdd = fold([land, dig]), groundAdd = fold([land]);
H.near(ground[C] - cut[C], groundAdd[C] - allAdd[C], 1e-6, '§2 …the same depth as over an all-Add stack');

//--- §3 -----------------------------------------------------------------------------------------
{
  const deep = layer('top', 'add', [stroke('top', 'lower', 16, { radius: 8, hardness: 1, n: 40 })]);
  const r = fold([land, rep, deep]);
  let lo = Infinity; for(let i = 0; i < r.length; i++) lo = Math.min(lo, r[i]);
  H.ok(lo >= 0, '§3 a cut deeper than the land stops at the floor (min ' + lo.toFixed(4) + ')');
  H.near(r[C], 0, 1e-6, '§3 …and reaches it');
}

//--- §4 -----------------------------------------------------------------------------------------
{
  const both = layer('top', 'add', [stroke('top', 'lower', 16, { radius: 8, hardness: 1 }), stroke('top', 'raise', 16, { radius: 8, hardness: 1 })]);
  const r = fold([land, rep, both]);
  H.near(r[C], ground[C], 1e-5, '§4 Lower then Raise on one layer over the floor cancels');
}

H.done('check-lower-over-floor');
