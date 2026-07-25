//check-runtime-primitives — the P1 avatar-contract reads on the director:
//  1. getNormalAt: real central-difference normal over a known ramp (stub is dead)
//  2. getMovementAt: splat mask → per-material resolve → weighted blend, null degrade
//  3. WaterReader scalar decoders == WaterTileExport.encode inverses (contract oracle)
//  4. WaterReader full pipeline: WaterSolve-shaped fields → buildTile → PNG bytes →
//     decodePngRGBA → sampleTile ≈ the solve's own values (premultiply-safe path)
//  5. getWaterAt null-safety: no export → null; wetTiles-indexed dry tile → null
//     without any fetch; wet tile answers after the async warm.
const { loadALand, assert, near, finish } = require('./common');
const zlib = require('zlib');

//THREE proxy stub so TerrainDirector's top-level `new THREE.*()` no-ops (the sound
//tests' idiom — we only call pure prototype methods).
global.THREE = new Proxy({}, { get: () => function(){ return { set(){ return this; } }; } });

const ALand = loadALand([
  'src/js/core/version.js',
  'src/js/core/movement.js',
  'src/js/core/schema.js',
  'src/js/core/tile-math.js',
  'src/js/runtime/terrain/WaterSolve.js',
  'src/js/runtime/terrain/WaterTileExport.js',
  'src/js/runtime/streaming/PngDecode.js',
  'src/js/runtime/streaming/WaterReader.js',
  'src/js/runtime/director/TerrainDirector.js'
]);
const D = ALand.runtime.director.TerrainDirector.prototype;
const WaterReader = ALand.runtime.streaming.WaterReader;
const X = ALand.runtime.terrain.WaterTileExport;

//Minimal PNG encoder matching save.js _encodePngRGBA's layout (8-bit RGBA, filter 0),
//stored-deflate via zlib so WaterReader's DecompressionStream can inflate it. The
//decoder ignores chunk CRCs, but write real ones anyway (cheap, honest).
function crc32(buf){
  let c = 0xFFFFFFFF;
  for(let i = 0; i < buf.length; i++){
    c ^= buf[i];
    for(let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function chunk(type, data){
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy ? data.copy(out, 8) : Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function encodePng(rgba, w, h){
  const raw = Buffer.alloc(h * (1 + w * 4));
  for(let y = 0; y < h; y++){
    raw[y * (1 + w * 4)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (1 + w * 4) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

(async () => {

//--- 1: getNormalAt over a known ramp -------------------------------------------------
{
  const n = 257, tileSize = 256, slope = 0.2;      //h = 0.2·x (≈11.3°), vr [0,100]
  const data = new Float32Array(n * n);
  for(let y = 0; y < n; y++)
    for(let x = 0; x < n; x++)
      data[y * n + x] = (x / (n - 1)) * tileSize * slope / 100;
  const tile = { width: n, height: n, data };
  const id = ALand.core.tileMath.tileId(0, 0, 0);
  const fake = {
    _ready: true,
    heightSource: { tileSize, maxLod: 0 },
    heightCache: new Map([[id, tile]]),
    mapJson: { bounds: { verticalRange: [0, 100] } },
    getHeightAt: D.getHeightAt, getNormalAt: D.getNormalAt
  };
  near(fake.getHeightAt(100, 100), 20, 1e-6, 'ramp height reads back');
  const nm = fake.getNormalAt(100, 100);
  const exp = 1 / Math.sqrt(1 + slope * slope);
  near(nm.x, -slope * exp, 1e-6, 'normal tilts against the +x rise');
  near(nm.y, exp, 1e-6, 'normal y = cos(slope)');
  near(nm.z, 0, 1e-6, 'no z tilt on an x-ramp');
  const flatN = D.getNormalAt.call({ _ready: false });
  near(flatN.y, 1, 0, 'not-ready degrades to up');
}

//--- 2: getMovementAt ------------------------------------------------------------------
{
  const n = 64, tileSize = 256;
  //Splat tile: channel r full mud on the left half, channel g full rock on the right.
  const rgba = new Uint8ClampedArray(n * n * 4);
  for(let y = 0; y < n; y++)
    for(let x = 0; x < n; x++){
      const o = (y * n + x) * 4;
      if(x < n / 2) rgba[o] = 255; else rgba[o + 1] = 255;
    }
  const id = ALand.core.tileMath.tileId(0, 0, 0);
  const fake = {
    _ready: true,
    splatSource: { tileSize, maxLod: 0 },
    splatCache: new Map([[id, { width: n, height: n, data: rgba }]]),
    splat2Source: null,
    //Legacy (pre-index-tile) map: one slot→material mapping for the whole world.
    _legacyIds: new Uint8Array([0, 1, 255, 255, 255, 255, 255, 255]),
    mapJson: { materials: [
      { name: 'bog', surfaceType: 'mud' },
      { name: 'cliff', surfaceType: 'rock', movement: { restitution: 0.9 } }
    ] },
    getMaterialMaskAt: D.getMaterialMaskAt, getMovementAt: D.getMovementAt,
    _ensureSplatCpu: (t) => !!t.data
  };
  const MV = ALand.core.movement;
  const mudSide = fake.getMovementAt(40, 128);
  near(mudSide.staticFriction, MV.TABLE.mud.staticFriction, 1e-6, 'left half feels like mud');
  assert(mudSide.animTag === 'mud', 'mud side tags mud');
  const rockSide = fake.getMovementAt(220, 128);
  near(rockSide.restitution, 0.9, 1e-6, 'per-material movement override reaches the query');
  assert(rockSide.animTag === 'rock', 'rock side tags rock');
  assert(D.getMovementAt.call({ _ready: true, getMaterialMaskAt: () => null }, 0, 0) === null,
    'no splat → null degrade');
}

//--- 3: scalar decoders match the exporter (oracle) ------------------------------------
{
  for(const d of [0, 0.005, 0.3, 7.7, 59.9]){
    const b = X.encode.depthByte(d, 60);
    near(WaterReader.decode.depthFromByte(b, 60), X.encode.depthFromByte(b, 60), 0,
      'depthFromByte matches exporter for ' + d + ' m');
  }
  for(const v of [-15.5, -0.001, 0, 0.001, 15.5]){
    const raw = X.encode.vel16(v, 16);
    near(WaterReader.decode.velFrom16(raw, 16), X.encode.velFrom16(raw, 16), 0,
      'velFrom16 matches exporter for ' + v + ' m/s');
  }
  near(WaterReader.decode.velFrom16(32768, 16), 0, 0, 'raw 32768 is EXACTLY zero');
}

//--- 4 + 5: full pipeline through PNG bytes -------------------------------------------
{
  //Synthetic solve fields: 64×64 world 256 m, a square pond in the middle, 2 m deep,
  //surface at normalized 0.5 (world Y 50 over vr [0,100]), gentle +x flow.
  const w = 64, worldX = 256, worldZ = 256, vr = [0, 100];
  const F = { w, h: w,
    level: new Float32Array(w * w), depth: new Float32Array(w * w),
    velX: new Float32Array(w * w), velZ: new Float32Array(w * w),
    energy: new Float32Array(w * w), type: new Uint8Array(w * w) };
  for(let y = 20; y < 44; y++)
    for(let x = 20; x < 44; x++){
      const i = y * w + x;
      F.depth[i] = 2; F.level[i] = 0.5; F.velX[i] = 1.25; F.energy[i] = 0.4; F.type[i] = 1;
    }
  const texels = 256, maxDepth = 10, velocityRange = 4;
  const tile = X.buildTile(F, { texels, tileMinX: 0, tileMinZ: 0, tileSpan: 256,
                                worldX, worldZ, maxDepth, velocityRange });
  assert(!!tile, 'pond tile is wet');

  //Serve the three PNGs through a stubbed fetch (Response/Blob exist in Node ≥18).
  const files = {
    'tiles/water-level/0/0_0.png': encodePng(tile.level, texels, texels),
    'tiles/water-flow/0/0_0.png': encodePng(tile.flow, texels, texels),
    'tiles/water-class/0/0_0.png': encodePng(tile.cls, texels, texels)
  };
  let fetches = 0;
  global.fetch = (url) => {
    fetches++;
    const key = Object.keys(files).find(k => String(url).includes(k));
    return Promise.resolve(key
      ? { ok: true, arrayBuffer: () => Promise.resolve(files[key].buffer.slice(files[key].byteOffset, files[key].byteOffset + files[key].byteLength)) }
      : { ok: false });
  };

  const fakeDir = {
    mapJson: {
      bounds: { size: [worldX, worldZ], verticalRange: vr },
      sources: { waterLevel: { tileSize: 256, maxLod: 0, url: 'tiles/water-level/{lod}/{x}_{y}.png' } },
      simulation: { maxDepth, velocityRange, wetTiles: { 0: [[0, 0]] } }
    },
    _urlForTile: (s, lod, x, y) => ({ waterLevel: 'tiles/water-level/', waterFlow: 'tiles/water-flow/', waterClass: 'tiles/water-class/' }[s]) + lod + '/' + x + '_' + y + '.png'
  };
  const reader = new WaterReader(fakeDir);
  assert(reader.available, 'reader available with sources + simulation');

  //Pond centre = world (128,128). First query kicks the fetch and answers null.
  assert(reader.getWaterAt(128, 128) === null, 'cold query answers null while warming');
  await new Promise(r => setTimeout(r, 50));
  const s = reader.getWaterAt(128, 128);
  assert(!!s, 'warmed query answers');
  if(s){
    near(s.depth, 2, 0.05, 'depth survives sqrt-companded byte + PNG round trip');
    near(s.level, 50, 0.01, '24-bit surface height survives (premultiply-safe path)');
    near(s.vx, 1.25, 0.01, 'velocity survives 16-bit split-channel');
    near(s.energy, 0.4, 0.01, 'turbulence energy survives');
    assert(s.type === 1, 'water type survives');
  }
  assert(reader.getWaterAt(30, 30) === null, 'dry shore of the wet tile answers null');

  //wetTiles-indexed dry tile: no fetch at all.
  const before = fetches;
  const fakeDir2 = { ...fakeDir, mapJson: { ...fakeDir.mapJson,
    bounds: { size: [512, 512], verticalRange: vr } } };
  const reader2 = new WaterReader(fakeDir2);
  assert(reader2.getWaterAt(400, 400) === null, 'un-indexed tile answers dry');
  assert(fetches === before, 'wetTiles index prevented any fetch');

  //No export at all → available false, always null.
  const bare = new WaterReader({ mapJson: { sources: {}, bounds: {} } });
  assert(!bare.available && bare.getWaterAt(1, 1) === null, 'no water export → null forever');

  //Director-level wiring: getWaterAt lazily builds the reader.
  const dirLike = { _ready: true, mapJson: fakeDir.mapJson, _urlForTile: fakeDir._urlForTile,
                    getWaterAt: D.getWaterAt };
  dirLike.getWaterAt(128, 128);
  await new Promise(r => setTimeout(r, 50));
  const s2 = dirLike.getWaterAt(128, 128);
  assert(!!s2 && Math.abs(s2.depth - 2) < 0.05, 'director getWaterAt wires the reader');
}

finish('check-runtime-primitives');
})().catch(e => { console.error(e); process.exit(1); });
