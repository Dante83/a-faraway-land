//common.js — shared harness for the PathSolve Node checks. The solver is pure compute
//(callbacks + typed arrays), so it loads under a bare ALand namespace like the water
//checks; it needs core/curve (the THREE-free Catmull-Rom) loaded into the same namespace.
//Ground here is ANALYTIC (sampleHeight callbacks), not grids — the solver never sees a
//tile, so tests shape terrain with plain functions.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../src/js');

function loadALand(files){
  const ALand = {};
  (files || []).forEach(function(rel){
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    new Function('ALand', src)(ALand);
  });
  return ALand;
}

//The solver + its densifier.
function loadSolver(){
  return loadALand(['core/curve.js', 'runtime/terrain/PathSolve.js']).runtime.terrain.PathSolve;
}

//⚠ ONE NAMESPACE FOR THE WHOLE PATHS CHUNK, because the modules READ EACH OTHER through it.
//These used to be three independent `loadALand` calls, so the PathJunction a test drove was a
//different copy from the one the mesh builder saw — and PathJunction asks
//ALand.runtime.RouteMeshBuilder for the ribbon's cross-section when it lays a mouth. In separate
//namespaces that lookup came back undefined and silently took the fallback path, which happens
//to equal the right answer for a RECESSED road: the test passed, for months, having exercised
//none of the code that ships. Load them together, exactly as a page does.
let _paths = null;
function loadPaths(){
  if(_paths) return _paths;
  //Enough THREE to let the geometry builders actually RUN and hand back their buffers: a
  //scratch Matrix4 at load time, plus the BufferGeometry/BufferAttribute pair the strip and cap
  //builders fill. Nothing here computes anything — the arrays under test are the real
  //production ones, this just gives them somewhere to land. Installed and LEFT installed: the
  //exported builders are called long after the module loads.
  global.THREE = {
    Matrix4: function(){},
    BufferAttribute: function(array, itemSize){ this.array = array; this.itemSize = itemSize; },
    BufferGeometry: function(){
      this.attributes = {}; this.index = null;
      this.setAttribute = function(n, a){ this.attributes[n] = a; return this; };
      this.setIndex = function(a){ this.index = a; return this; };
      this.computeVertexNormals = function(){};
      this.dispose = function(){};
    }
  };
  //core/movement too: RouteMeshBuilder.footTagsFor resolves a road's footing through it, as a page does.
  _paths = loadALand(['core/curve.js', 'core/movement.js', 'runtime/terrain/PathSolve.js',
                      'runtime/terrain/PathJunction.js',
                      'runtime/objects/RouteMeshBuilder.js']);
  return _paths;
}

//RouteMeshBuilder's PURE halves (the compiled-build base sampler, the index packing, the strip
//and cap array builders).

function loadMeshBuilder(){ return loadPaths().runtime.RouteMeshBuilder; }

//⚠ THE SOLVER AND THE TILE STORE IN ONE NAMESPACE. Everything above shapes terrain with plain
//functions, which is right for the profile and the kit walk and useless for the question
//check-lod-ground asks: which LOD did the ground come off? That needs the real TerrainDirector
//(getHeightAt's finest-resident walk, its memo, its bilinear), the real LayerReplay (the delta
//write and its inverse), and the real PathSolve, all reading each other through one ALand —
//the same trap documented above for PathJunction/RouteMeshBuilder.
//TerrainDirector news up raycast scratch at module scope, so the THREE stub needs more than the
//geometry one; it is installed globally and left, exactly as loadPaths does.
let _carve = null;
function loadCarveStack(){
  if(_carve) return _carve;
  const prev = global.THREE || {};
  global.THREE = Object.assign({}, prev, {
    Raycaster: function(){ this.ray = { origin: {}, direction: {} }; },
    Vector2: function(){ this.set = function(){}; },
    Vector3: function(){ this.set = function(){}; this.copy = function(){ return this; }; }
  });
  _carve = loadALand(['core/schema.js', 'core/tile-math.js', 'core/curve.js',
                      //TileCache owns streaming.tileTouched, which every height write calls now.
                      'runtime/streaming/TileCache.js',
                      'runtime/layers/LayerReplay.js',
                      'runtime/terrain/PathSolve.js',
                      'runtime/director/TerrainDirector.js']);
  return _carve;
}

//A world with a REAL multi-lod pyramid, where the coarse levels are BOX-FILTERED derivations of
//lod 0 rather than independent data — which is what the disk pyramid is (save.js
//_deriveHeightPyramid) and the whole reason a coarse read is smooth-wrong rather than
//randomly wrong.
//
//tileSize 128 over a 512 m world: lod 0 is 4x4 tiles at ~1.008 m/texel, lod 1 is 2x2 at
//~2.016, lod 2 is one tile at ~4.03 — the same 4 m coarse texel greenfield's route-1-618227
//was 52% resident at when carveAudit measured +3.97 m of drift.
//
//`setResident(lods)` is how a test chooses which LODs answer. It goes through cache.set/del and
//bumps `version`, because getHeightAt memoises the last tile it resolved: reaching into `map`
//directly leaves the memo serving an evicted lod-0 buffer and the test compares the fallback
//against itself.
function makeLodWorld(AL, groundFn, opts){
  opts = opts || {};
  const tileSize = opts.tileSize || 128, maxLod = opts.maxLod != null ? opts.maxLod : 2;
  const world = opts.worldSize || 512, VS = opts.verticalSpan || 200;
  const tm = AL.core.tileMath;
  const TD = AL.runtime.director.TerrainDirector.prototype;
  const wpp0 = tileSize / (tileSize - 1);

  const map = new Map();
  const cache = {
    map, version: 0,
    get(id){ const e = map.get(id); return e ? e.tile : null; },
    has(id){ return map.has(id); },
    set(id, e){ map.set(id, e); cache.version++; },
    del(id){ map.delete(id); cache.version++; }
  };
  const director = {
    _ready: true,
    heightSource: { tileSize, maxLod },
    heightCache: cache,
    mapJson: { bounds: { heightEncoding: [0, VS], verticalRange: [0, VS] } },
    _heightJournal: new Map(),
    _compBase: {},
    getHeightAt: TD.getHeightAt,
    residentLodAt: TD.residentLodAt,
    _invalidateHeightMemo: TD._invalidateHeightMemo
  };

  //A coarse texel is the BOX AVERAGE of the lod-0 texels under its footprint, evaluated on the
  //continuous ground. Decimating instead (one lod-0 sample per coarse texel) would also differ
  //from lod 0, but it would differ by ALIASING rather than by the missing sub-texel detail a
  //real box downsample loses — a different bug wearing this one's clothes.
  function tileData(lod, tx, ty){
    const step = 1 << lod, lws = tileSize * step, wpp = lws / (tileSize - 1);
    const r = lod === 0 ? 0 : step >> 1, denom = (2 * r + 1) * (2 * r + 1);
    const data = new Float32Array(tileSize * tileSize);
    for(let py = 0; py < tileSize; py++){
      const wz = ty * lws + py * wpp;
      for(let px = 0; px < tileSize; px++){
        const wx = tx * lws + px * wpp;
        let sum = 0;
        for(let j = -r; j <= r; j++) for(let i = -r; i <= r; i++) sum += groundFn(wx + i * wpp0, wz + j * wpp0);
        data[py * tileSize + px] = (sum / denom) / VS;
      }
    }
    return data;
  }
  //Every tile of every level, built once. `pristine` is the untouched copy a re-bake starts from.
  const pristine = new Map(), all = [];
  for(let lod = 0; lod <= maxLod; lod++){
    const n = Math.max(1, Math.round(world / (tileSize * (1 << lod))));
    for(let ty = 0; ty < n; ty++) for(let tx = 0; tx < n; tx++){
      const id = tm.tileId(lod, tx, ty);
      pristine.set(id, tileData(lod, tx, ty));
      all.push({ id, lod, tx, ty });
    }
  }
  function freshTile(rec){
    return { data: new Float32Array(pristine.get(rec.id)), width: tileSize, height: tileSize,
             x: rec.tx, y: rec.ty, lod: rec.lod, texture: {} };
  }
  //Live tiles, rebuilt from pristine. resetTiles() is a re-bake: pristine + whatever grids the
  //caller then applies.
  const live = new Map();
  function resetTiles(){
    all.forEach(rec => live.set(rec.id, freshTile(rec)));
    setResident(residentLods);
  }
  let residentLods = null;
  function setResident(lods){
    residentLods = lods;
    all.forEach(rec => {
      const want = !lods || lods.indexOf(rec.lod) >= 0;
      if(want) cache.set(rec.id, { tile: live.get(rec.id), lastUsed: 0 });
      else if(map.has(rec.id)) cache.del(rec.id);
    });
    director._invalidateHeightMemo();
  }
  //The LOD-0 tile whatever the cache holds — the test's stand-in for the editor's
  //B.ground0At, which composes it off disk rather than waiting for the camera.
  function lod0TileAt(x, z){
    const n = Math.max(1, Math.round(world / tileSize));
    const tx = Math.min(n - 1, Math.max(0, Math.floor(x / tileSize)));
    const ty = Math.min(n - 1, Math.max(0, Math.floor(z / tileSize)));
    return { tile: live.get(tm.tileId(0, tx, ty)), tx, ty };
  }
  function ground0At(x, z){
    const r = lod0TileAt(x, z);
    const b = tm.tileBounds(r.tx, r.ty, 0, tileSize);
    return AL.runtime.director.sampleHeightTile(r.tile, x, z, b.minX, b.minZ, b.maxX, b.maxZ, [0, VS]);
  }
  resetTiles();
  return { AL, director, tm, tileSize, maxLod, world, VS, wpp0, all, live, cache, map,
           freshTile, resetTiles, setResident, ground0At, lod0TileAt };
}
//The junction resolver, with the solver AND the mesh builder it reads (see loadPaths).
function loadJunction(){ return loadPaths().runtime.terrain.PathJunction; }

//The layer fold (path-op supersede / removed / payload cache checks).
function loadLayers(){
  return loadALand([
    'runtime/layers/Operation.js',
    'runtime/layers/OpLog.js',
    'runtime/layers/LayerMask.js',
    'runtime/layers/Layer.js',
    'runtime/layers/ObjectCompositor.js'
  ]).runtime.layers;
}

//Mulberry32 — deterministic rng for kit-walk checks (same family the editor uses).
function mulberry32(seed){
  let s = seed >>> 0;
  return function(){
    s |= 0; s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

//--- analytic grounds ---------------------------------------------------------
const flat = (h) => () => (h || 10);
//Ramp along +z: grade = rise per metre (0.3 = 30%).
const ramp = (grade, base) => (x, z) => (base || 0) + grade * z;
//A gully crossing the z-axis at z0: depth-deep V, `width` metres across, cut into a plain.
function gully(z0, width, depth, base){
  return (x, z) => {
    const d = Math.abs(z - z0);
    return (base || 20) - (d < width / 2 ? depth * (1 - d / (width / 2)) : 0);
  };
}

function assert(cond, msg){
  if(cond){ console.log('  ok —', msg); return true; }
  console.error('  FAIL —', msg);
  process.exitCode = 1;
  return false;
}
function approx(a, b, eps){ return Math.abs(a - b) <= (eps == null ? 1e-4 : eps); }

module.exports = {
  loadCarveStack, makeLodWorld, loadALand, loadSolver, loadPaths, loadMeshBuilder, loadJunction, loadLayers, mulberry32, flat, ramp, gully, assert, approx };
