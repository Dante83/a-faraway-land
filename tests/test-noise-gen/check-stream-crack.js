//check-stream-crack — the "sharp cracks after erosion + shore bake" regression.
//
//THE BUG: a whole-world grid layer (bake/smooth/noise) has no dab footprint, so
//its compositor cache entry was "trivially covered" forever — but the cached
//result only holds tiles resident at replay time. A tile that streamed in later
//(correctly composed by the stream-in hook) got clobbered on the NEXT recompute:
//reset to base and re-authored without the cached layer's delta, while its
//neighbours kept it — a hard crack at the tile border, "fixed" by a visibility
//toggle only because toggling prunes the cache. The fix: entries carrying grid
//ops (entry.grid) fail _spatiallyCovered as soon as ANY new tile appears, forcing
//a cheap re-replay (one grid-apply pass).
//
//This drives the REAL TerrainCompositor.recompute twice over a stub director:
//tile A resident for the first fold, tile B "streams in" (stream-in composition
//applied) before the second. Pre-fix, B loses the bake delta on fold #2.
const fs = require('fs');
const path = require('path');
const { ROOT, check, finish } = require('./common.js');

const FILES = [
  'src/js/core/schema.js',
  'src/js/core/tile-math.js',
  'src/js/runtime/tools/registry.js',
  'src/js/runtime/tools/SelectionMask.js',
  'src/js/runtime/streaming/TileCache.js',   //owns streaming.tileTouched (every height write)
  'src/js/runtime/tools/HeightField.js',
  'src/js/runtime/tools/BrushEngine.js',
  'src/js/runtime/layers/Operation.js',
  'src/js/runtime/layers/Layer.js',
  'src/js/runtime/layers/LayerMask.js',
  'src/js/runtime/layers/LayerReplay.js',
  'src/js/runtime/layers/TerrainCompositor.js'
];
const ALand = {};
for(const f of FILES){
  new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand);
}
const L = ALand.runtime.layers;
const TC = L.TerrainCompositor;
const tm = ALand.core.tileMath;

const TILE = 64, VSCALE = 100;
const pristine = (wx, wz) => 0.3 + 0.001 * wx + 0.0005 * wz;

function buildTile(tx, ty){
  const lws = TILE, wpp = lws / (TILE - 1);
  const data = new Float32Array(TILE * TILE);
  for(let py = 0; py < TILE; py++){
    for(let px = 0; px < TILE; px++){
      data[py * TILE + px] = pristine(tx * lws + px * wpp, ty * lws + py * wpp);
    }
  }
  return { data, width: TILE, height: TILE, x: tx, y: ty, lod: 0, texture: {} };
}

const map = new Map();
const cache = { map, get(id){ const e = map.get(id); return e ? e.tile : null; } };
const director = {
  _ready: true,
  heightSource: { tileSize: TILE, maxLod: 1 },
  heightCache: cache,
  mapJson: { bounds: { verticalRange: [0, VSCALE] } },
  worldAuthority: { invalidateTile(){} },
  _modifiedHeightTiles: new Set(),
  _heightJournal: new Map(),
  _compBase: {},
  _onTilePreEdit(id, lod, tile){
    if(director._compBase[id] === undefined && tile && tile.data) director._compBase[id] = tile.data.slice();
  },
  addHeightJournalDelta(){ /* grid ops never journal */ }
};
const engine = new ALand.runtime.tools.BrushEngine(director);
director.getBrushEngine = () => engine;
director.paintStroke = (o) => engine.applyStroke(o);

//Whole-world bake asset: +5 m everywhere (world 128×128, two LOD-0 tiles side by side).
const GN = 64;
const grid = new Float32Array(GN * GN).fill(5 / VSCALE);
const asset = { delta: grid, w: GN, h: GN, worldX: 128, worldZ: 128 };
const bakeOp = L.Operation({ layerId: 'bake-layer', kind: 'bake', toolId: 'erode', payload: { bakeId: 'g1' } });
const plan = [{ layerId: 'bake-layer', blend: 'add', opacity: 1, mask: null, ops: [{ op: bakeOp }] }];
const ctx = {
  field: () => new ALand.runtime.tools.HeightField(director),
  resolveBake: (id) => (id === 'g1' ? asset : null)
};

//Fold #1: only tile A resident.
const idA = tm.tileId(0, 0, 0), idB = tm.tileId(0, 1, 0);
map.set(idA, { tile: buildTile(0, 0), lastUsed: 0 });
TC.recompute(director, plan, ctx);
const prisA = buildTile(0, 0), prisB = buildTile(1, 0);
{
  const a = cache.get(idA);
  const d = (a.data[0] - prisA.data[0]) * VSCALE;
  check(Math.abs(d - 5) < 1e-3, 'fold #1: resident tile carries the bake delta', `${d.toFixed(3)}m`);
}

//Tile B streams in: pristine decode + the stream-in coherence hook (journal none +
//visible bake grids re-applied) — exactly what layer-bridge does on onTileLoaded.
{
  const b = buildTile(1, 0);
  L.LayerReplay.applyBakeAssetToTile(director, b, idB, asset, 1);
  map.set(idB, { tile: b, lastUsed: 0 });
  const d = (b.data[0] - prisB.data[0]) * VSCALE;
  check(Math.abs(d - 5) < 1e-3, 'stream-in composed the bake onto tile B', `${d.toFixed(3)}m`);
}

//Fold #2, same plan: pre-fix the cached bake entry "covered" the world, so tile B was
//reset to base and re-authored WITHOUT the bake (crack vs tile A). Post-fix the grid
//entry fails spatial coverage → the layer re-replays over both tiles.
TC.recompute(director, plan, ctx);
{
  const a = cache.get(idA), b = cache.get(idB);
  const dA = (a.data[0] - prisA.data[0]) * VSCALE;
  const dB = (b.data[0] - prisB.data[0]) * VSCALE;
  check(Math.abs(dA - 5) < 1e-3, 'fold #2: tile A keeps the bake delta', `${dA.toFixed(3)}m`);
  check(Math.abs(dB - 5) < 1e-3, 'fold #2: STREAMED tile B keeps the bake delta (the crack)', `${dB.toFixed(3)}m`);
  //Border texels must agree between neighbours (edge-aligned shared border).
  const rowEndA = a.data[TILE - 1], rowStartB = b.data[0];
  check(Math.abs(rowEndA - rowStartB) < 1e-6, 'no crack at the shared tile border',
    `Δ ${(Math.abs(rowEndA - rowStartB) * VSCALE).toExponential(2)}m`);
}

finish();
