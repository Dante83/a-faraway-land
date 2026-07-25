//check-legacy — a project written before per-texel material ids must still render, and must
//render IDENTICALLY, with no migration on disk.
//
//The mechanism: such a map declares no splatIdx source but does carry layers[0].channelMap,
//one slot→material mapping for the whole world. The director resolves that to eight ids and
//publishes them as a 1x1 constant index pair; because the shader derives index texel
//coordinates from each index texture's OWN size, a 1x1 tile answers every fragment with the
//same ids — which is exactly what "one mapping for the whole world" meant.
//
//Also covers getMaterialMaskAt, the single CPU gate every non-render consumer reads through
//(LightBake albedo, the acoustic probe bake, navmesh movement, soundscape export). If that
//regresses, four subsystems silently change behaviour with no visual tell.

const C = require('./common.js');
const {ok, near, eqArr, EMPTY} = C;

const ALand = C.loadALand([
  'src/js/core/version.js',
  'src/js/core/schema.js',
  'src/js/core/tile-math.js',
  'src/js/runtime/director/TerrainDirector.js'
]);
const proto = ALand.runtime.director.TerrainDirector.prototype;
const tm = ALand.core.tileMath;
ALand.VERSION = '0.1.0';   //normally set by ALand.js; schema compares map.version against it

//--- 1: channelMap → the eight legacy ids ---------------------------------------
{
  const dir = {
    materialLibrary: {getIndex: (n) => ({grass: 0, dirt: 1, rock: 2, sand: 3})[n]},
    splatIdxSource: null
  };
  proto._buildLegacyIds.call(dir, {
    layers: [{source: 'splat', channelMap: {r: 'grass', g: 'dirt', b: 'rock', a: 'sand'}}]
  });
  eqArr(Array.from(dir._legacyIds), [0, 1, 2, 3, EMPTY, EMPTY, EMPTY, EMPTY],
        'channelMap resolves to ids, unmapped slots are EMPTY');
}

//--- 2: all eight channels are honoured, not just r/g/b/a ------------------------
{
  //The old schema validated r/g/b/a only while the runtime read all eight, so a typo'd r2..a2
  //silently painted nothing. Both sides now cover the same keys.
  const dir = {
    materialLibrary: {getIndex: (n) => ({a: 0, b: 1, c: 2, d: 3, e: 4, f: 5, g: 6, h: 7})[n]},
    splatIdxSource: null
  };
  proto._buildLegacyIds.call(dir, {
    layers: [{source: 'splat', channelMap: {r: 'a', g: 'b', b: 'c', a: 'd', r2: 'e', g2: 'f', b2: 'g', a2: 'h'}}]
  });
  eqArr(Array.from(dir._legacyIds), [0, 1, 2, 3, 4, 5, 6, 7], 'all eight legacy channels resolve');
}

//--- 3: a material the library doesn't have leaves its slot EMPTY ----------------
{
  const dir = {
    materialLibrary: {getIndex: (n) => (n === 'grass' ? 0 : undefined)},
    splatIdxSource: null
  };
  proto._buildLegacyIds.call(dir, {
    layers: [{source: 'splat', channelMap: {r: 'grass', g: 'deleted-material'}}]
  });
  eqArr(Array.from(dir._legacyIds).slice(0, 2), [0, EMPTY],
        'a channelMap entry with no material leaves the slot EMPTY (never material 0)');
}

//--- 4: getMaterialMaskAt through the legacy path --------------------------------
{
  //A 4x4 tile: left half pure slot 0, right half pure slot 1, mapping to materials 0 and 1.
  const W = 4, H = 4, tileSize = 4;
  const data = new Uint8ClampedArray(W * H * 4);
  for(let y = 0; y < H; y++) for(let x = 0; x < W; x++){
    const i = (y * W + x) * 4;
    if(x < 2) data[i] = 255; else data[i + 1] = 255;
  }
  const tile = {width: W, height: H, data, x: 0, y: 0, lod: 0, texture: {}};
  const dir = {
    _ready: true, splatSource: {tileSize, maxLod: 0}, splat2Source: null, splatIdxSource: null,
    splatCache: {get: (id) => (id === tm.tileId(0, 0, 0) ? tile : null)},
    _legacyIds: new Uint8Array([0, 1, EMPTY, EMPTY, EMPTY, EMPTY, EMPTY, EMPTY]),
    mapJson: {materials: [{name: 'grass'}, {name: 'rock'}]},
    _ensureSplatCpu: proto._ensureSplatCpu
  };
  const b = tm.tileBounds(0, 0, 0, tileSize);
  const left = proto.getMaterialMaskAt.call(dir, b.minX + 0.05, b.minZ + 0.05);
  eqArr(Object.keys(left), ['grass'], 'legacy mask: left half is grass');
  near(left.grass, 1, 1e-9, 'legacy mask: full coverage reports exactly 1');

  const mid = proto.getMaterialMaskAt.call(dir, (b.minX + b.maxX) / 2, b.minZ + 0.05);
  near(mid.grass, 0.5, 0.02, 'legacy mask: boundary blends 50/50 (grass)');
  near(mid.rock, 0.5, 0.02, 'legacy mask: boundary blends 50/50 (rock)');

  ok(proto.getMaterialMaskAt.call({_ready: true, splatSource: null}, 0, 0) === null,
     'legacy mask: null when the map has no splat at all');
  ok(proto.getMaterialMaskAt.call({_ready: true, splatSource: {}, mapJson: {}}, 0, 0) === null,
     'legacy mask: null when neither index tiles nor a channelMap can resolve materials');
}

//--- 5: getMaterialMaskAt through the per-texel path ------------------------------
{
  //Same geometry, but the ids come from real index tiles and DIFFER between the two halves
  //at the SAME slot — the case the old global mapping could not express at all.
  const W = 4, H = 4, tileSize = 4;
  const wData = new Uint8ClampedArray(W * H * 4);
  const iData = new Uint8ClampedArray(W * H * 4);
  iData.fill(EMPTY);
  for(let y = 0; y < H; y++) for(let x = 0; x < W; x++){
    const i = (y * W + x) * 4;
    wData[i] = 255;                    //slot 0 carries everything on both halves
    iData[i] = (x < 2) ? 0 : 1;        //…but names a different material on each
  }
  const mk = (data) => ({width: W, height: H, data, x: 0, y: 0, lod: 0, texture: {}});
  const wTile = mk(wData), iTile = mk(iData);
  const dir = {
    _ready: true,
    splatSource: {tileSize, maxLod: 0}, splat2Source: null,
    splatIdxSource: {tileSize, maxLod: 0}, splatIdx2Source: null,
    splatCache: {get: () => wTile},
    splatIdxCache: {get: () => iTile},
    _legacyIds: null,
    mapJson: {materials: [{name: 'grass'}, {name: 'rock'}]},
    _ensureSplatCpu: proto._ensureSplatCpu
  };
  const b = tm.tileBounds(0, 0, 0, tileSize);
  const left = proto.getMaterialMaskAt.call(dir, b.minX + 0.05, b.minZ + 0.05);
  eqArr(Object.keys(left), ['grass'], 'per-texel mask: slot 0 reads as grass on the left');
  const right = proto.getMaterialMaskAt.call(dir, b.maxX - 0.05, b.minZ + 0.05);
  eqArr(Object.keys(right), ['rock'], 'per-texel mask: the SAME slot reads as rock on the right');
  const mid = proto.getMaterialMaskAt.call(dir, (b.minX + b.maxX) / 2, b.minZ + 0.05);
  near(mid.grass, 0.5, 0.02, 'per-texel mask: boundary merges by id, 50/50 (grass)');
  near(mid.rock, 0.5, 0.02, 'per-texel mask: boundary merges by id, 50/50 (rock)');
  near((mid.grass || 0) + (mid.rock || 0), 1, 1e-9, 'per-texel mask: total coverage still 1');
}

//--- 6: a deleted material's id is ignored, not mistaken for another --------------
{
  const W = 2, H = 2, tileSize = 2;
  const wData = new Uint8ClampedArray(W * H * 4);
  const iData = new Uint8ClampedArray(W * H * 4);
  iData.fill(EMPTY);
  for(let i = 0; i < W * H; i++){
    wData[i * 4] = 128; iData[i * 4] = 0;        //slot 0 → material 0, half weight
    wData[i * 4 + 1] = 127; iData[i * 4 + 1] = 40;  //slot 1 → material 40, which doesn't exist
  }
  const mk = (data) => ({width: W, height: H, data, x: 0, y: 0, lod: 0, texture: {}});
  const dir = {
    _ready: true,
    splatSource: {tileSize, maxLod: 0}, splat2Source: null,
    splatIdxSource: {tileSize, maxLod: 0}, splatIdx2Source: null,
    splatCache: {get: () => mk(wData)}, splatIdxCache: {get: () => mk(iData)},
    _legacyIds: null,
    mapJson: {materials: [{name: 'grass'}]},
    _ensureSplatCpu: proto._ensureSplatCpu
  };
  const b = tm.tileBounds(0, 0, 0, tileSize);
  const m = proto.getMaterialMaskAt.call(dir, (b.minX + b.maxX) / 2, (b.minZ + b.maxZ) / 2);
  eqArr(Object.keys(m), ['grass'], 'out-of-range id is skipped, not folded into a real material');
}

//--- 7: schema accepts a map with no channelMap at all ---------------------------
{
  const base = {
    version: '0.1.0',
    bounds: {size: [256, 256], verticalRange: [0, 100]},
    sources: {
      height:    {type: 'heightmap-png', url: 'tiles/height/{lod}/{x}_{y}.png', tileSize: 256, maxLod: 0},
      splat:     {type: 'splatmap-rgba', url: 'tiles/splat/{lod}/{x}_{y}.png', tileSize: 256, maxLod: 0},
      splat2:    {type: 'splatmap-rgba', url: 'tiles/splat2/{lod}/{x}_{y}.png', tileSize: 256, maxLod: 0},
      splatIdx:  {type: 'splatmap-rgba', url: 'tiles/splat-idx/{lod}/{x}_{y}.png', tileSize: 256, maxLod: 0},
      splatIdx2: {type: 'splatmap-rgba', url: 'tiles/splat-idx2/{lod}/{x}_{y}.png', tileSize: 256, maxLod: 0}
    },
    materials: [{name: 'grass', albedo: 'a.png', normal: 'n.png', orm: 'o.png'}],
    layers: [{source: 'splat'}, {source: 'splat2'}]
  };
  const v = ALand.core.validateMap(JSON.parse(JSON.stringify(base)));
  ok(v.valid, 'schema: a map with index tiles and no channelMap validates — ' + v.errors.join('; '));

  //And the legacy shape still validates, including the r2..a2 keys the old loop skipped.
  const legacy = JSON.parse(JSON.stringify(base));
  delete legacy.sources.splatIdx; delete legacy.sources.splatIdx2;
  legacy.layers = [{source: 'splat', channelMap: {r: 'grass'}}, {source: 'splat2', channelMap: {}}];
  const v2 = ALand.core.validateMap(legacy);
  ok(v2.valid, 'schema: the legacy channelMap shape still validates — ' + v2.errors.join('; '));

  const bad = JSON.parse(JSON.stringify(legacy));
  bad.layers[0].channelMap.r2 = 'no-such-material';
  const v3 = ALand.core.validateMap(bad);
  ok(!v3.valid && v3.errors.some(e => e.indexOf('r2') >= 0),
     'schema: a bad r2 channel is now an error (it used to pass unchecked)');
}

C.done('check-legacy');
