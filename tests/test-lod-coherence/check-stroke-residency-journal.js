//check-stroke-residency-journal.js — guards the z=2048 tear fix (2026-07-26).
//
//A cached layer result is a function of the tile set it replayed over: state-dependent
//stroke tools (smooth) journal a NON-resident tile through the residency-independent
//fallback, which computes against a different surface (the coarse pyramid) than the
//resident path. The cached journal then mis-describes the tile it later stream-composes:
//on mountainpeak the rim smooth journalled 9.93 m for tile (8,7) where a full-residency
//replay records 6.06 m, and the seam between the stream-in vintage and the fold vintage
//rendered as a wall down the world middle. The editor's stream-in hook now triggers a
//recompute via TerrainCompositor.entryStaleForTile the moment such a tile lands.
//
//Checks:
//  1. entryStaleForTile flags a footprint-overlapping tile that missed the replay,
//     and does NOT flag tiles that were resident (or are outside a stroke footprint).
//  2. The fallback divergence is real: the partial-residency replay's journal deltas
//     for the missing tile differ from the full-residency replay's (informational if
//     they ever converge, but the recompute convergence below must hold regardless).
//  3. After the tile "streams in" and the triggered recompute runs, the stream-in
//     reconstruction (base + composite journal) equals the fold's live tiles at every
//     texel — including the duplicated shared border row (the tear's home).
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const FILES = [
  'src/js/core/schema.js',
  'src/js/core/tile-math.js',
  'src/js/runtime/tools/registry.js',
  'src/js/runtime/tools/raise.js',
  'src/js/runtime/tools/smooth.js',
  'src/js/runtime/tools/SelectionMask.js',
  'src/js/runtime/streaming/TileCache.js',   //owns streaming.tileTouched (every height write)
  'src/js/runtime/tools/HeightField.js',
  'src/js/runtime/tools/BrushEngine.js',
  'src/js/runtime/tools/BrushTip.js',
  'src/js/runtime/layers/Operation.js',
  'src/js/runtime/layers/OpLog.js',
  'src/js/runtime/layers/LayerReplay.js',
  'src/js/runtime/layers/LayerReplayJob.js',
  'src/js/runtime/layers/TerrainCompositor.js'
];

function loadALand(){
  const ALand = {};
  for(const f of FILES) new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand);
  const L = ALand.runtime.layers;
  if(!L.normalizeBlend) L.normalizeBlend = b => b || 'add';
  if(!L.normalizeMask)  L.normalizeMask  = m => m || null;
  if(!L.maskActive)     L.maskActive     = () => false;
  return ALand;
}

const tileSize = 256, TILES = 2, maxLod = 1;

function makeWorld(ALand, skipTiles){
  const tm = ALand.core.tileMath;
  const map = new Map();
  const cache = { map, get(id){ const e = map.get(id); return e ? e.tile : null; } };
  const director = {
    _ready: true,
    heightSource: { tileSize, maxLod },
    heightCache: cache,
    mapJson: { bounds: { verticalRange: [0, 100] } },
    worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(),
    _heightJournal: new Map(),
    _compBase: {},
    _onTilePreEdit(id, lod, tile){
      if(director._compBase[id] === undefined && tile && tile.data) director._compBase[id] = tile.data.slice();
    }
  };
  director.addHeightJournalDelta = function(id, x, y, texel, w, h, delta){
    if(!delta) return;
    let e = this._heightJournal.get(id);
    if(!e){ e = { x, y, w, h, vals: new Map() }; this._heightJournal.set(id, e); }
    const s = (e.vals.get(texel) || 0) + delta;
    if(s > -1e-7 && s < 1e-7){
      e.vals.delete(texel);
      if(e.vals.size === 0) this._heightJournal.delete(id);
    } else e.vals.set(texel, s);
  };
  function addTile(lod, tx, ty){
    if(skipTiles && skipTiles.has(lod + ':' + tx + ':' + ty)) return;
    //Sloped base so smooth has real work to do near the seam.
    const data = new Float32Array(tileSize * tileSize);
    const lws = tileSize * Math.pow(2, lod);
    for(let py = 0; py < tileSize; py++){
      for(let px = 0; px < tileSize; px++){
        const wz = ty * lws + py * (lws / (tileSize - 1));
        const wx = tx * lws + px * (lws / (tileSize - 1));
        data[py * tileSize + px] = 0.3 + 0.25 * Math.sin(wz * 0.021) * Math.cos(wx * 0.013);
      }
    }
    map.set(tm.tileId(lod, tx, ty), { tile: { data, width: tileSize, height: tileSize, x: tx, y: ty, lod, texture: {} }, lastUsed: 0 });
  }
  for(let ty = 0; ty < TILES; ty++) for(let tx = 0; tx < TILES; tx++) addTile(0, tx, ty);
  addTile(1, 0, 0);
  const engine = new ALand.runtime.tools.BrushEngine(director);
  director.getBrushEngine = () => engine;
  director.paintStroke = o => engine.applyStroke(o);
  return { director, map, tm };
}

//Ops: raises building relief over the z=256 seam, then smooths straddling it.
function buildOps(L){
  const ops = [];
  const mk = (toolId, dabs) => L.Operation({ layerId: 'L1', kind: 'stroke', toolId,
    payload: { radius: 44, strength: 0.45, invert: false, dabs } });
  for(let s = 0; s < 3; s++){
    const dabs = [];
    for(let i = 0; i < 10; i++) dabs.push({ worldX: 60 + i * 36, worldZ: 210 + s * 22 + i * 6 });
    ops.push(mk('raise', dabs));
  }
  for(let s = 0; s < 2; s++){
    const dabs = [];
    for(let i = 0; i < 10; i++) dabs.push({ worldX: 66 + i * 38, worldZ: 248 + s * 6 });
    ops.push(mk('smooth', dabs));
  }
  return ops;
}

let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}

const AL = loadALand();
const tm = AL.core.tileMath;
const L = AL.runtime.layers;
const TC = L.TerrainCompositor;
const VS = 100;
const missingKey = '0:0:0';                    //tile (0,0) north of the seam: not resident at first replay
const missingId = tm.tileId(0, 0, 0);
const ops = buildOps(L);
const plan = [{ layerId: 'L1', blend: 'add', opacity: 1, mask: null, ops: ops.map(op => ({ op })) }];
const ctxFor = (W) => ({
  field: () => new AL.runtime.tools.HeightField(W.director),
  resolveTip: () => null, resolveBake: () => null, resolveNoise: () => null
});

//--- partial-residency world: replay with (0,0) missing --------------------------
const Wp = makeWorld(AL, new Set([missingKey]));
TC.recompute(Wp.director, plan, ctxFor(Wp));
const entry = Wp.director._layerCache['L1'];
check(!!entry, 'partial-residency replay cached an entry');

//1. entryStaleForTile semantics.
const lateTile = { lod: 0, x: 0, y: 0 };
check(TC.entryStaleForTile && TC.entryStaleForTile(entry, lateTile, tileSize) === true,
      'entryStaleForTile flags the footprint tile that missed the replay');
check(TC.entryStaleForTile(entry, { lod: 0, x: 1, y: 1 }, tileSize) === false,
      'entryStaleForTile does not flag a tile that was resident at replay');

//2. Fallback divergence (informational unless zero AND convergence fails).
const Wf = makeWorld(AL, null);
TC.recompute(Wf.director, plan, ctxFor(Wf));
const jP = entry.journal.get(missingId), jF = Wf.director._layerCache['L1'].journal.get(missingId);
let jDiv = 0;
if(jP && jF){
  const keys = new Set([...jP.vals.keys(), ...jF.vals.keys()]);
  for(const k of keys){
    const d = Math.abs((jP.vals.get(k) || 0) - (jF.vals.get(k) || 0));
    if(d > jDiv) jDiv = d;
  }
}
console.log(`      (fallback journal divergence for the missing tile: ${(jDiv * VS).toFixed(2)} m — the tear's raw material)`);

//3. The tile "streams in" pristine + journal-composed (the stream-in recipe), then the
//   triggered recompute runs; stream-in reconstruction must equal fold tiles everywhere.
(function streamIn(){
  const tm2 = Wp.tm;
  const data = new Float32Array(tileSize * tileSize);
  const lws = tileSize;
  for(let py = 0; py < tileSize; py++){
    for(let px = 0; px < tileSize; px++){
      const wz = py * (lws / (tileSize - 1)), wx = px * (lws / (tileSize - 1));
      data[py * tileSize + px] = 0.3 + 0.25 * Math.sin(wz * 0.021) * Math.cos(wx * 0.013);
    }
  }
  Wp.map.set(missingId, { tile: { data, width: tileSize, height: tileSize, x: 0, y: 0, lod: 0, texture: {} }, lastUsed: 0 });
  //the hook's journal apply on arrival (director._applyHeightJournalToTile equivalent)
  const tile = Wp.map.get(missingId).tile;
  const gmap = new Map();
  Wp.director._heightJournal.forEach((entry2) => {
    entry2.vals.forEach((delta, texel) => { tm2.deltaMapSet(gmap, entry2.x, entry2.y, texel, entry2.w, delta); });
  });
  const picks = tm2.boxFilterDeltasToTile(gmap, 0, 0, 0, tileSize);
  Wp.director._onTilePreEdit(missingId, 0, tile);
  picks.forEach((delta, i) => {
    const nv = tile.data[i] + delta;
    tile.data[i] = nv < 0 ? 0 : (nv > 1 ? 1 : nv);
  });
})();

//The fix: arrival triggers the recompute (bridge calls it via entryStaleForTile).
TC.recompute(Wp.director, plan, ctxFor(Wp));

//Now stream-in reconstruction must equal the fold's live tiles — every tile, every texel.
let worst = 0, worstTile = null, seamGap = 0;
Wp.map.forEach((e) => {
  const t = e.tile;
  const base = Wp.director._compBase[Wp.tm.tileId(t.lod, t.x, t.y)];
  if(!base) return;                            //never edited → trivially coherent
  const recon = { data: base.slice(), width: t.width, height: t.height, x: t.x, y: t.y, lod: t.lod };
  const gmap = new Map();
  Wp.director._heightJournal.forEach((entry2) => {
    entry2.vals.forEach((delta, texel) => { Wp.tm.deltaMapSet(gmap, entry2.x, entry2.y, texel, entry2.w, delta); });
  });
  const picks = Wp.tm.boxFilterDeltasToTile(gmap, t.lod, t.x, t.y, t.width);
  picks.forEach((delta, i) => {
    const nv = recon.data[i] + delta;
    recon.data[i] = nv < 0 ? 0 : (nv > 1 ? 1 : nv);
  });
  let m = 0;
  for(let i = 0; i < t.data.length; i++){
    const q = Math.abs(t.data[i] - recon.data[i]);
    if(q > m) m = q;
  }
  if(m > worst){ worst = m; worstTile = t.lod + '/' + t.x + '_' + t.y; }
});
//Shared border row between (0,0) and (0,1): duplicated world row, owners must agree.
{
  const north = Wp.map.get(Wp.tm.tileId(0, 0, 0)).tile.data;
  const south = Wp.map.get(Wp.tm.tileId(0, 0, 1)).tile.data;
  for(let i = 0; i < tileSize; i++){
    const d = Math.abs(north[255 * tileSize + i] - south[i]);
    if(d > seamGap) seamGap = d;
  }
}
check(worst * VS < 0.01, 'after arrival + triggered recompute, stream-in == fold everywhere',
      `worst ${(worst * VS).toFixed(3)} m at ${worstTile}`);
check(seamGap * VS < 0.01, 'shared border row: owners agree after the recompute',
      `gap ${(seamGap * VS).toFixed(3)} m`);

process.exit(failures ? 1 : 0);
