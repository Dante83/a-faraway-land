//common.js — shared harness for the selection-transform Node checks: runtime loader,
//stub director with synthetic tiles, and the assert helpers. The transform path
//(BrushEngine.applySelectionTransform + LayerReplay.applyBakeAssetToTile) is pure
//compute over tile Float32 buffers, so it loads under a bare ALand namespace with a
//hand-rolled director stub — no DOM/Three needed.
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
  'src/js/runtime/tools/stamp.js',           //Clone kernel (check-clone)
  'src/js/runtime/layers/LayerReplay.js'
];

//Load the runtime files into a fresh ALand namespace. `overrides` maps a repo-relative
//path to replacement source text (check-aliasing loads the pre-fix BrushEngine from
//`git show` next to the current one).
function loadRuntime(overrides){
  const ALand = {};
  for(const f of FILES){
    const src = (overrides && overrides[f]) || fs.readFileSync(path.resolve(ROOT, f), 'utf8');
    new Function('ALand', src)(ALand);
  }
  return ALand;
}

//Stub director: 2×2 LOD-0 tiles + one LOD-1 tile (tileSize texels each, world
//256×256), pristine heights from `pristineFn(wx,wz)`, then an optional in-session
//"paint" pass adding `paintFn(wx,wz)` (with the _onTilePreEdit pristine snapshot
//fired first, exactly like a real stroke) so the transform has a layer contribution
//to cut against a distinct base.
function makeWorld(ALand, pristineFn, paintFn){
  const tileSize = 128, maxLod = 1;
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
    },
    addHeightJournalDelta(id, x, y, texel, w, h, delta){
      ALand.core.heightJournal.add(director._heightJournal, id, x, y, texel, w, h, delta);
    }
  };
  function addTile(lod, tx, ty){
    const lws = tileSize * (1 << lod), wpp = lws / (tileSize - 1);
    const data = new Float32Array(tileSize * tileSize);
    for(let py = 0; py < tileSize; py++){
      const wz = ty * lws + py * wpp;
      for(let px = 0; px < tileSize; px++) data[py * tileSize + px] = pristineFn(tx * lws + px * wpp, wz);
    }
    map.set(tm.tileId(lod, tx, ty), { tile: { data, width: tileSize, height: tileSize, x: tx, y: ty, lod, texture: {} }, lastUsed: 0 });
  }
  addTile(0, 0, 0); addTile(0, 1, 0); addTile(0, 0, 1); addTile(0, 1, 1);
  addTile(1, 0, 0);
  if(paintFn){
    map.forEach((e, id) => {
      const t = e.tile, lws = tileSize * (1 << t.lod), wpp = lws / (tileSize - 1);
      director._onTilePreEdit(id, t.lod, t);
      for(let py = 0; py < tileSize; py++){
        const wz = t.y * lws + py * wpp;
        for(let px = 0; px < tileSize; px++) t.data[py * tileSize + px] += paintFn(t.x * lws + px * wpp, wz);
      }
    });
  }
  const engine = new ALand.runtime.tools.BrushEngine(director);
  director.getBrushEngine = () => engine;
  const field = new ALand.runtime.tools.HeightField(director);
  return { ALand, director, engine, field, tileSize, maxLod, map, tm };
}

//Deep-copy / restore every tile buffer (simulating "reload onto replayed pre-state").
function snapshotTiles(world){
  const out = new Map();
  world.map.forEach((e, id) => out.set(id, e.tile.data.slice()));
  return out;
}
function restoreTiles(world, snap){
  world.map.forEach((e, id) => { e.tile.data.set(snap.get(id)); });
}

//Read the composited LOD-0 value at a world point (nearest texel).
function readLod0(world, wx, wz){
  const ts = world.tileSize, tm = world.tm;
  let tp = tm.worldToTile(wx, wz, 0, ts);
  let tile = world.director.heightCache.get(tm.tileId(0, tp.x, tp.y));
  //The world's last texel row/column sits on x = worldW: worldToTile points one tile past the
  //end, but the texel is the previous tile's border texel.
  if(!tile){
    const bx = (wx === tp.x * ts) ? tp.x - 1 : tp.x, bz = (wz === tp.y * ts) ? tp.y - 1 : tp.y;
    tile = world.director.heightCache.get(tm.tileId(0, bx, bz));
    tp = { x: bx, y: bz };
  }
  if(!tile) return -1;
  const wpp = ts / (ts - 1);
  const px = Math.min(ts - 1, Math.max(0, Math.round((wx - tp.x * ts) / wpp)));
  const py = Math.min(ts - 1, Math.max(0, Math.round((wz - tp.y * ts) / wpp)));
  return tile.data[py * ts + px];
}

//Max/mean absolute per-texel difference between two tile snapshots over LOD `lod`.
function diffTiles(world, snapA, snapB, lod){
  let maxD = 0, sum = 0, n = 0;
  world.map.forEach((e, id) => {
    if(e.tile.lod !== lod) return;
    const a = snapA.get(id), b = snapB.get(id);
    for(let i = 0; i < a.length; i++){
      const d = Math.abs(a[i] - b[i]);
      if(d > maxD) maxD = d;
      sum += d; n++;
    }
  });
  return { max: maxD, mean: n ? sum / n : 0 };
}

//Tiny assert that keeps going (reports every failure, exits nonzero at the end).
let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}
function finish(){
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

module.exports = { ROOT, loadRuntime, makeWorld, snapshotTiles, restoreTiles, readLod0, diffTiles, check, finish };
