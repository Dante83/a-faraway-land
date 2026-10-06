//common.js — shared harness for the height-encoding checks.
//
//THE INVARIANT UNDER TEST: bounds.heightEncoding is the ONLY denominator that
//converts a stored [0,1] height to metres. bounds.verticalRange is an authoring
//clamp and nothing more — changing it must not move a single vertex.
//
//That split is the whole feature. Before it, one field did both jobs, so raising
//the ceiling from 220 m to 2000 m re-read every stored texel against a 9x larger
//span and small hills became mountains.
//
//Pure compute over Float32 tile buffers, same shape as the LOD-coherence harness:
//a bare ALand namespace, a stub THREE (TerrainDirector allocates raycast scratch at
//module scope), and the real TerrainDirector prototype methods borrowed onto a
//hand-rolled director stub so getHeightAt is the production code path.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const FILES = [
  //version.js supplies parseVersion, reached by validateMap's version check.
  //(ALand.VERSION itself is stubbed in loadRuntime — src/js/ALand.js can't load here,
  //it requires AFRAME and assigns to window.)
  'src/js/core/version.js',
  'src/js/core/schema.js',
  'src/js/core/tile-math.js',
  'src/js/runtime/tools/SelectionMask.js',
  'src/js/runtime/tools/HeightField.js',
  'src/js/runtime/streaming/TileCache.js',   //owns streaming.tileTouched (every height write)
  'src/js/runtime/tools/BrushEngine.js',
  'src/js/runtime/tools/registry.js',
  'src/js/runtime/tools/raise.js',
  'src/js/runtime/tools/lower.js',
  'src/js/runtime/tools/smooth.js',
  'src/js/runtime/tools/flatten.js',
  'src/js/runtime/tools/erode.js',
  'src/js/runtime/tools/ridge.js',
  'src/js/runtime/tools/noise.js',
  'src/js/runtime/layers/LayerReplay.js',
  'src/js/runtime/director/TerrainDirector.js'
];

const THREE_STUB = {
  Raycaster: function(){ this.ray = { origin: {}, direction: {} }; },
  Vector2: function(){ this.set = function(){}; },
  Vector3: function(){ this.set = function(){}; this.copy = function(){ return this; }; }
};

function loadRuntime(){
  //Mirrors src/js/ALand.js:9. Kept in sync by hand because that file is browser-only
  //(it throws without AFRAME); validateMap compares map.version against it.
  const ALand = { VERSION: '0.1.0' };
  for(const f of FILES){
    const src = fs.readFileSync(path.resolve(ROOT, f), 'utf8');
    new Function('ALand', 'THREE', src)(ALand, THREE_STUB);
  }
  return ALand;
}

//Stub director over synthetic tiles. World 256x256, tileSize 128, maxLod 1.
//`bounds` is supplied verbatim by the caller — that is the point of this harness:
//each check builds a world with a specific encoding/authoring combination.
function makeWorld(ALand, bounds, pristineFn){
  const tileSize = 128, maxLod = 1;
  const tm = ALand.core.tileMath;
  const TD = ALand.runtime.director.TerrainDirector.prototype;
  const map = new Map();
  const cache = { map, get(id){ const e = map.get(id); return e ? e.tile : null; } };
  const director = {
    _ready: true,
    heightSource: { tileSize, maxLod },
    heightCache: cache,
    mapJson: { bounds },
    worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(),
    _heightJournal: new Map(),
    _compBase: {},
    _onTilePreEdit(id, lod, tile){
      if(director._compBase[id] === undefined && tile && tile.data) director._compBase[id] = tile.data.slice();
    },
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
  function addTile(lod, tx, ty){ map.set(tm.tileId(lod, tx, ty), { tile: buildTile(lod, tx, ty), lastUsed: 0 }); }
  addTile(0, 0, 0); addTile(0, 1, 0); addTile(0, 0, 1); addTile(0, 1, 1);
  addTile(1, 0, 0);
  const engine = new ALand.runtime.tools.BrushEngine(director);
  director.getBrushEngine = () => engine;
  const field = new ALand.runtime.tools.HeightField(director);
  return { ALand, director, engine, field, tileSize, maxLod, map, tm, worldSize: 256 };
}

//A deterministic spread of sample points inside the world, avoiding the very edge
//so bilinear sampling always has four real neighbours.
function samplePoints(worldSize, n){
  const pts = [];
  let s = 12345;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for(let i = 0; i < n; i++) pts.push([4 + rnd() * (worldSize - 8), 4 + rnd() * (worldSize - 8)]);
  return pts;
}

let failures = 0;
function check(ok, msg){
  console.log((ok ? '[ ok ] ' : '[FAIL] ') + msg);
  if(!ok) failures++;
}
function finish(){
  if(failures){ console.log(`\n${failures} check(s) FAILED`); process.exit(1); }
  console.log('\nall checks passed');
}

module.exports = { ROOT, loadRuntime, makeWorld, samplePoints, check, finish };
