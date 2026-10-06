//common.js — shared harness for the LOD-coherence guard checks.
//
//THE INVARIANT UNDER TEST: every producer of coarse-tile edits (live brush loop,
//journal stream-in, bake/transform delta grids) derives a coarse texel from the
//LOD-0 edit through ONE shared band-limited (box-filter) derivation — so a
//re-streamed tile is byte-identical to its live-painted twin at every lod (any
//divergence = hard edges between regions), and coarse relief carries no
//texel-scale aliasing (decimated sharp deltas + the CDLOD morph sliding vertices
//= the distant triangle flicker). Pristine tiles are decimated by the disk bake
//convention, so with zero edits coarse == LOD-0 at coincident positions exactly
//(coincidentDiff); with edits, coarse == pristine + box(LOD-0 deltas)
//(refBoxExpectation, an independent reimplementation of the filter).
//
//Pure compute over Float32 tile buffers: loads the runtime under a bare ALand
//namespace with a stub THREE (TerrainDirector allocates raycast scratch at module
//scope) and borrows the real TerrainDirector prototype methods onto a hand-rolled
//director stub.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const FILES = [
  'src/js/core/schema.js',
  'src/js/core/tile-math.js',
  'src/js/runtime/tools/SelectionMask.js',
  'src/js/runtime/tools/HeightField.js',
  'src/js/runtime/streaming/TileCache.js',   //owns streaming.tileTouched (every height write)
  'src/js/runtime/tools/BrushEngine.js',
  'src/js/runtime/tools/registry.js',
  'src/js/runtime/tools/raise.js',
  'src/js/runtime/tools/smooth.js',
  'src/js/runtime/tools/flatten.js',
  'src/js/runtime/layers/LayerReplay.js',
  'src/js/runtime/director/TerrainDirector.js'
];

//Minimal THREE stub: TerrainDirector's module scope news up raycast scratch objects;
//none of the borrowed methods below touch them.
const THREE_STUB = {
  Raycaster: function(){ this.ray = { origin: {}, direction: {} }; },
  Vector2: function(){ this.set = function(){}; },
  Vector3: function(){ this.set = function(){}; this.copy = function(){ return this; }; }
};

function loadRuntime(overrides){
  const ALand = {};
  for(const f of FILES){
    const src = (overrides && overrides[f]) || fs.readFileSync(path.resolve(ROOT, f), 'utf8');
    new Function('ALand', 'THREE', src)(ALand, THREE_STUB);
  }
  return ALand;
}

//Stub director over synthetic tiles. World 256×256, tileSize 128, maxLod 2:
//LOD-0 2×2, one LOD-1 tile (spans the world), one LOD-2 tile (spans 512 — the
//out-of-world quadrants still hold pristineFn values, matching a real over-hanging
//root tile). Real TerrainDirector methods are borrowed onto the stub so the journal
//entry shape, stream-in apply, and getHeightAt are the production code paths.
function makeWorld(ALand, pristineFn){
  const tileSize = 128, maxLod = 2;
  const tm = ALand.core.tileMath;
  const TD = ALand.runtime.director.TerrainDirector.prototype;
  //`version` is part of the TileCache contract, not decoration: getHeightAt memoises the last
  //tile it resolved (every caller samples tight clusters) and watches this number to know the
  //memo still points at a live buffer. A double without it would silently get the cold path,
  //which would make any test of residency-dependent behaviour pass for the wrong reason.
  //Tests that reach past `set`/`del` into `map` directly must bump it themselves.
  const map = new Map();
  const cache = {
    map, version: 0,
    get(id){ const e = map.get(id); return e ? e.tile : null; },
    set(id, e){ map.set(id, e); cache.version++; },
    del(id){ map.delete(id); cache.version++; }
  };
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
    },
    //Production code paths under test.
    addHeightJournalDelta: TD.addHeightJournalDelta,
    _applyHeightJournalToTile: TD._applyHeightJournalToTile,
    getHeightAt: TD.getHeightAt
  };
  function buildTile(lod, tx, ty){
    const lws = tileSize * (1 << lod), wpp = lws / (tileSize - 1);
    const data = new Float32Array(tileSize * tileSize);
    for(let py = 0; py < tileSize; py++){
      const wz = ty * lws + py * wpp;
      for(let px = 0; px < tileSize; px++) data[py * tileSize + px] = pristineFn(tx * lws + px * wpp, wz);
    }
    return { data, width: tileSize, height: tileSize, x: tx, y: ty, lod, texture: {} };
  }
  function addTile(lod, tx, ty){
    cache.set(tm.tileId(lod, tx, ty), { tile: buildTile(lod, tx, ty), lastUsed: 0 });
  }
  addTile(0, 0, 0); addTile(0, 1, 0); addTile(0, 0, 1); addTile(0, 1, 1);
  addTile(1, 0, 0);
  addTile(2, 0, 0);
  const engine = new ALand.runtime.tools.BrushEngine(director);
  director.getBrushEngine = () => engine;
  const field = new ALand.runtime.tools.HeightField(director);
  return { ALand, director, engine, field, tileSize, maxLod, map, cache, tm, buildTile, worldSize: 256 };
}

//Assert the LOD-coherence invariant: every texel of every lod>=1 tile equals the
//LOD-0 value at its coincident world position (skipping positions with no LOD-0
//tile resident — the LOD-2 out-of-world quadrants). Returns {checked, maxDiff}.
function coincidentDiff(world){
  const ts = world.tileSize, tm = world.tm;
  const wpp0 = ts / (ts - 1);
  let checked = 0, maxDiff = 0;
  world.map.forEach((e) => {
    const t = e.tile;
    if(t.lod === 0) return;
    const lws = ts * (1 << t.lod), wpp = lws / (ts - 1);
    for(let py = 0; py < ts; py++){
      const wz = t.y * lws + py * wpp;
      for(let px = 0; px < ts; px++){
        const wx = t.x * lws + px * wpp;
        //Containing LOD-0 tile (border positions may resolve to either owner; the
        //shared border texel makes both read the same value).
        const tx0 = Math.min(1, Math.floor(wx / ts)), ty0 = Math.min(1, Math.floor(wz / ts));
        const l0 = world.director.heightCache.get(tm.tileId(0, tx0, ty0));
        if(!l0) continue;
        const fx = (wx - tx0 * ts) / wpp0, fy = (wz - ty0 * ts) / wpp0;
        const ix = Math.round(fx), iy = Math.round(fy);
        //Out-of-world quadrants of the over-hanging LOD-2 root tile: no LOD-0 truth exists.
        if(ix < 0 || ix > ts - 1 || iy < 0 || iy > ts - 1) continue;
        if(Math.abs(fx - ix) > 1e-6 * (1 << t.lod) || Math.abs(fy - iy) > 1e-6 * (1 << t.lod)){
          throw new Error(`coarse texel not on the LOD-0 lattice?! lod${t.lod} (${px},${py}) -> (${fx},${fy})`);
        }
        const d = Math.abs(t.data[py * ts + px] - l0.data[iy * ts + ix]);
        if(d > maxDiff) maxDiff = d;
        checked++;
      }
    }
  });
  return { checked, maxDiff };
}

//Rebuild one lod tile pristine (as if freshly decoded from disk) — the stream-in
//starting point.
function freshTile(world, lod, tx, ty){
  return world.buildTile(lod, tx, ty);
}

//Independent reference for the box-filter derivation: expected coarse tile =
//pristine + box(LOD-0 journal deltas), computed here from WORLD positions (not
//tileMath's index math) so kernel-placement/denominator bugs in the runtime can't
//self-confirm. Returns max abs diff vs the live cached tile at (lod, tx, ty).
function refBoxDiff(world, lod, tx, ty){
  const ts = world.tileSize, wpp0 = ts / (ts - 1);
  //World-indexed LOD-0 delta dict from the real journal (dedupes shared borders).
  const deltas = new Map();
  world.director._heightJournal.forEach((entry) => {
    world.ALand.core.heightJournal.forEachNonzero(entry, (delta, texel) => {
      const lpx = texel % entry.w, lpy = (texel - lpx) / entry.w;
      const gx = entry.x * (ts - 1) + lpx, gy = entry.y * (ts - 1) + lpy;
      deltas.set(gy * (1 << 21) + gx, delta);
    });
  });
  const live = world.director.heightCache.get(world.tm.tileId(lod, tx, ty));
  const pris = world.buildTile(lod, tx, ty);
  const step = 1 << lod, r = step >> 1;
  const denom = (2 * r + 1) * (2 * r + 1);
  let maxD = 0;
  for(let py = 0; py < ts; py++){
    for(let px = 0; px < ts; px++){
      //This coarse texel's coincident LOD-0 global index.
      const gx0 = (tx * (ts - 1) + px) * step, gy0 = (ty * (ts - 1) + py) * step;
      let sum = 0;
      for(let dy = -r; dy <= r; dy++){
        for(let dx = -r; dx <= r; dx++){
          const v = deltas.get((gy0 + dy) * (1 << 21) + gx0 + dx);
          if(v !== undefined) sum += v;
        }
      }
      let want = pris.data[py * ts + px] + sum / denom;
      if(want < 0) want = 0; else if(want > 1) want = 1;
      const d = Math.abs(live.data[py * ts + px] - want);
      if(d > maxD) maxD = d;
    }
  }
  return maxD;
}

//Max abs per-texel diff between a tile object and the cached live tile at the same id.
function tileDiff(world, tile){
  const live = world.director.heightCache.get(world.tm.tileId(tile.lod, tile.x, tile.y));
  let maxD = 0;
  for(let i = 0; i < tile.data.length; i++){
    const d = Math.abs(tile.data[i] - live.data[i]);
    if(d > maxD) maxD = d;
  }
  return maxD;
}

let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}
function finish(){
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

module.exports = { ROOT, loadRuntime, makeWorld, coincidentDiff, freshTile, tileDiff, refBoxDiff, check, finish };
