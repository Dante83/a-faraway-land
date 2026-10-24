//check-replace-over-below — absolute layers (replace/raise/lower) sculpt the ground BELOW them.
//
//§1 Raise on a Replace layer over land from another layer raises THAT land (it used to replace
//   the land with pristine + a bump: a pit on a floor-pristine world). Same as Raise on Add.
//§2 Smooth on a Replace layer smooths the real land (it used to stamp smoothed pristine).
//§3 Caching: a repeat fold is a hit; a new stroke on the layer is a tail-append (not FULL); an
//   edit to the layer BELOW re-replays it and the result follows the new ground.
//§4 Lower blend: a Raise stroke there changes nothing (it can only cut).
//
//Run: node tests/test-masks/check-replace-over-below.js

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
function foldOn(d, plan){ L.TerrainCompositor.recompute(d, plan, ctx(d)); return d.heightCache.get(ID).data.slice(); }
const fold = (plan) => foldOn(world(), plan);

function stroke(layerId, toolId, x, opts){
  opts = opts || {};
  return L.Operation({ layerId, kind: 'stroke', toolId, params: opts.params || {},
    payload: { radius: opts.radius || 8, hardness: opts.hardness != null ? opts.hardness : 0.5, strength: opts.strength || 1,
               invert: false, dabs: Array(opts.n || 1).fill({ worldX: x, worldZ: 16 }) } });
}
//A ridge of land ~30 m (encoding 0..100 m, floor 0): a wide hard raise.
const landOp = stroke('land', 'raise', 16, { radius: 30, hardness: 1, n: 2 });
const land = { layerId: 'land', blend: 'add', opacity: 1, mask: null, ops: [{ op: landOp }] };
const ground = fold([land]);
H.ok(ground[C] > 0.2, '§0 sanity: land stands off the floor (' + (ground[C] * 100).toFixed(1) + ' m)');

//--- §1 raise on replace ----------------------------------------------------------------------------
{
  const bump = stroke('r', 'raise', 16);
  const onAdd = fold([land, { layerId: 'r', blend: 'add', opacity: 1, mask: null, ops: [{ op: bump }] }]);
  const onRep = fold([land, { layerId: 'r', blend: 'replace', opacity: 1, mask: null, ops: [{ op: bump }] }]);
  H.ok(onRep[C] > ground[C] + 0.005, '§1 raise on a Replace layer raises the land (' + (ground[C] * 100).toFixed(1) + ' → ' + (onRep[C] * 100).toFixed(1) + ' m)');
  let worst = 0;
  for(let i = 0; i < onRep.length; i++) worst = Math.max(worst, Math.abs(onRep[i] - onAdd[i]));
  H.ok(worst < 0.02, '§1 …about as Raise on an Add layer does (worst ' + (worst * 100).toFixed(2) + ' m: coverage feathers the edge)');
  H.near(onRep[C], onAdd[C], 1e-5, '§1 identical where the brush fully covers');
}

//--- §2 smooth on replace ---------------------------------------------------------------------------
{
  //Rough land: a narrow spike on the ridge, then a Replace layer that smooths it.
  const spike = stroke('land', 'raise', 16, { radius: 3, hardness: 1, n: 2 });
  const rough = { layerId: 'land', blend: 'add', opacity: 1, mask: null, ops: [{ op: landOp }, { op: spike }] };
  const before = fold([rough]);
  const sm = stroke('s', 'smooth', 16, { radius: 10, n: 8 });
  const after = fold([rough, { layerId: 's', blend: 'replace', opacity: 1, mask: null, ops: [{ op: sm }] }]);
  H.ok(after[C] < before[C] - 0.005 && after[C] > ground[C] * 0.8,
       '§2 smooth on Replace softens the spike on the real land (' + (before[C] * 100).toFixed(1) + ' → ' + (after[C] * 100).toFixed(1) + ' m), not toward the floor');
}

//--- §3 caching ------------------------------------------------------------------------------------
{
  const d = world();
  d._texProfile = false;
  const bump = stroke('r', 'raise', 16);
  const rep = (ops) => ({ layerId: 'r', blend: 'replace', opacity: 1, mask: null, ops: ops.map(op => ({ op })) });
  const paths = () => d._compProf ? d._compProf.paths.slice() : [];
  const PROF = { now: () => 0 };
  function foldProf(plan){
    d._texProfile = true; global.performance = global.performance || PROF;
    const log = console.info; console.info = () => {};
    let got;
    const orig = L.TerrainCompositor.recompute;
    //recompute clears _compProf at the end; capture it from the console line instead.
    console.info = (m) => { got = m; };
    foldOn(d, plan);
    console.info = log; d._texProfile = false;
    return got || '';
  }
  foldProf([land, rep([bump])]);
  const hit = foldProf([land, rep([bump])]);
  H.ok(/layers=\[hit, hit\]/.test(hit), '§3 a repeat fold is a cache hit for both layers (' + hit.replace(/.*layers=/, '') + ')');
  const bump2 = stroke('r', 'raise', 20);
  const app = foldProf([land, rep([bump, bump2])]);
  H.ok(/append:1ops/.test(app), '§3 a new stroke on the Replace layer is a tail-append (' + app.replace(/.*layers=/, '') + ')');
  //Edit BELOW: a second land stroke. The replace layer must re-replay over the new ground.
  const more = stroke('land', 'raise', 16, { radius: 30, hardness: 1 });
  const land2 = { layerId: 'land', blend: 'add', opacity: 1, mask: null, ops: [{ op: landOp }, { op: more }] };
  const re = foldProf([land2, rep([bump, bump2])]);
  H.ok(/FULL/.test(re.replace(/.*layers=\[[^,]*,/, '')), '§3 an edit below re-replays the Replace layer (' + re.replace(/.*layers=/, '') + ')');
  const now = d.heightCache.get(ID).data.slice();
  const fresh = fold([land2, rep([bump, bump2])]);
  H.sameBytes(now, fresh, '§3 …and the cached path matches a cold fold byte for byte');
}

//--- §4 lower blend ---------------------------------------------------------------------------------
{
  const bump = stroke('r', 'raise', 16);
  const r = fold([land, { layerId: 'r', blend: 'lower', opacity: 1, mask: null, ops: [{ op: bump }] }]);
  H.sameBytes(r, ground, '§4 Raise on a Lower layer changes nothing');
  const dig = stroke('r', 'lower', 16);
  const r2 = fold([land, { layerId: 'r', blend: 'lower', opacity: 1, mask: null, ops: [{ op: dig }] }]);
  H.ok(r2[C] < ground[C] - 0.005, '§4 Lower on a Lower layer digs into the land');
}

//--- §5 imports keep their absolute heights ---------------------------------------------------------
{
  //Two overlapping "imports" (region bakes, delta = imported − pristine) on Replace layers over land:
  //the TOP one wins inside its region, exactly at its imported height.
  const pristine = 0;
  const mk = (h) => Object.assign(H.gridAsset(4, 4, 16, 16, () => h - pristine), { originX: 8, originZ: 8 });
  const assets = { lo: mk(0.12), hi: mk(0.45) };
  const imp = (layerId, id) => ({ layerId, blend: 'replace', opacity: 1, mask: null, ops: [{ op: L.Operation({ layerId, kind: 'bake', toolId: 'import',
    payload: { bakeId: id, region: { originX: 8, originZ: 8, spanX: 16, spanZ: 16 } } }) }] });
  const d = world();
  const c = Object.assign(ctx(d), { resolveBake: (id) => assets[id] || null });
  L.TerrainCompositor.recompute(d, [land, imp('i1', 'lo'), imp('i2', 'hi')], c);
  const r = d.heightCache.get(ID).data;
  H.near(r[C], 0.45, 1e-6, '§5 overlapping imports on Replace layers: the top one lands at its imported height');
}

H.done('check-replace-over-below');
