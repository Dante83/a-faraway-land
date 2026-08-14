//HorizonRuntime checks (Node, no DOM/THREE) — the client-side rebuild that replaced the
//55.6 MB horizon.png.
//
//  1. pickSourceLod: the height lod is DERIVED from the bake resolution, so the tiles read
//     have the same texel spacing as the grid the sweep runs on. This is the decision that
//     makes the rebuild cheap, and getting it wrong is silent — one lod too coarse just
//     softens ridges, one too fine quadruples the download to average it back down.
//  2. build(): end to end over synthetic tiles, through the REAL BakeInputAssembler and the
//     REAL HorizonBake, on the main-thread fallback path (no Worker in Node). Asserts the
//     resolved object is shaped exactly like the one LightReader.loadHorizon used to hand
//     back, since TerrainDirector.setHorizonShadow consumes it with no adapter.
//  3. The fallback's chunking is invisible: sweeping bin-at-a-time must land the same atlas
//     as one whole-compass bake, or a browser without workers renders different terrain.
//
//Run: node tests/test-lighting/horizon-runtime.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = { core: {}, runtime: { streaming: {} } };
['src/js/runtime/terrain/BakeInputAssembler.js',
 'src/js/runtime/terrain/HorizonBake.js',
 'src/js/runtime/terrain/HorizonShadow.js',
 'src/js/runtime/terrain/HorizonRuntime.js']
  .forEach(f => new Function('ALand', 'module', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand, {}));

const T = ALand.runtime.terrain;
const HR = T.HorizonRuntime;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('FAIL: ' + msg); } }

//--- 1. lod selection --------------------------------------------------------------
//greenfield: 4096 m over 256-texel tiles (1 m per lod-0 texel). A 1024 grid is 4 m per
//cell, which IS a lod-2 texel — 16 tiles and 2.5 MB, against 256 tiles and 34 MB at lod 0
//for a measured 0.28 deg of skyline angle.
ok(HR.pickSourceLod(4096, 256, 4, 1024) === 2, 'greenfield at 1024 reads lod 2');
ok(HR.pickSourceLod(4096, 256, 4, 2048) === 1, 'doubling the resolution drops one lod');
ok(HR.pickSourceLod(4096, 256, 4, 4096) === 0, 'a native-resolution sweep reads lod 0');
ok(HR.pickSourceLod(1024, 256, 4, 1024) === 0, 'a small world at 1024 is already native');
//A pyramid that does not go that coarse must not be asked for a lod it never exported —
//TileStreamer negative-caches a 404 permanently, so this would poison the tiles for good.
ok(HR.pickSourceLod(4096, 256, 1, 256) === 1, 'clamped to maxLod when the grid is coarser than the pyramid');
ok(HR.pickSourceLod(0, 256, 4, 1024) === 0, 'a degenerate world falls back to lod 0, not NaN');

//--- 2 & 3. the rebuild, end to end -------------------------------------------------
//A world whose height is a closed-form function, so a tile at ANY lod can be generated on
//demand and the assembler is exercised for real (its edge-aligned uv, its tile walk, its
//half-open footprint rule) rather than stubbed.
const WORLD = 2048, TILE = 256, N = 96, K = 8;
ALand.core.tileMath = { tileId: (l, x, y) => ((l & 255) << 24) | ((x & 4095) << 12) | (y & 4095) };
ALand.core.heightEncoding = () => [0, 300];

function synthTile(lod, tx, ty){
  const span = TILE * Math.pow(2, lod), d = new Float32Array(TILE * TILE);
  for(let y = 0; y < TILE; y++){
    for(let x = 0; x < TILE; x++){
      const wx = tx * span + x / (TILE - 1) * span, wz = ty * span + y / (TILE - 1) * span;
      d[y * TILE + x] = 0.3 + 0.12 * Math.sin(wx * 0.01) * Math.cos(wz * 0.008);
    }
  }
  return { data: d, width: TILE, height: TILE };
}

const director = {
  mapJson: { bounds: { size: [WORLD, WORLD], heightEncoding: [0, 300] } },
  heightSource: { tileSize: TILE, maxLod: 3 },
  heightCache: { get: () => null },
  _urlForTile: () => 'never-fetched'
};
//Inject the tile source at the assembler seam rather than faking `fetch`: what this test is
//for is the orchestration and the sweep, not PngDecode (which has its own coverage).
const LOD = HR.pickSourceLod(WORLD, TILE, 3, N);
HR.assembleGrid = (d, n, lod) => {
  ok(lod === LOD, `build() asks for the derived lod (${lod} === ${LOD})`);
  return T.BakeInputAssembler.assemble({
    n: n, worldX: WORLD, worldZ: WORLD, tileSize: TILE * Math.pow(2, lod),
    getTile: (tx, ty) => synthTile(lod, tx, ty)
  });
};

HR.build(director, { resolution: N, azimuths: K }).then(atlas => {
  ok(!!atlas, 'build() resolves an atlas');
  if(atlas){
    //The shape LightReader.loadHorizon used to resolve, field for field — setHorizonShadow
    //reads every one of these and there is no adapter between them.
    const cols = Math.ceil(Math.sqrt(K)), rows = Math.ceil(K / cols);
    ok(atlas.K === K && atlas.w === N && atlas.h === N, `grid and bin count survive (${atlas.w}×${atlas.h}×${atlas.K})`);
    ok(atlas.cols === cols && atlas.rows === rows, `atlas is ${cols}×${rows} slices`);
    ok(atlas.texW === cols * N && atlas.texH === rows * N, `atlas texture is ${atlas.texW}×${atlas.texH}`);
    ok(atlas.data instanceof Float32Array && atlas.data.length === atlas.texW * atlas.texH,
       'data is a Float32Array sized to the texture');
    //The extent is what maps worldXZ -> uv in the shader. Without it every lookup lands on
    //the wrong texel and the shadows are simply somewhere else.
    ok(atlas.worldX === WORLD && atlas.worldZ === WORLD, 'world extent is stamped on');
    ok(atlas.sourceLod === LOD, 'the atlas records which lod it was built from');

    //3 — the main-thread fallback chunks the compass one bin at a time. That must be
    //invisible: same grid, same params, same numbers as a single unchunked bake.
    return T.BakeInputAssembler.assemble({
      n: N, worldX: WORLD, worldZ: WORLD, tileSize: TILE * Math.pow(2, LOD),
      getTile: (tx, ty) => synthTile(LOD, tx, ty)
    }).then(grid => {
      const ref = T.HorizonShadow.buildAtlas(T.HorizonBake.run({
        grid: grid, w: N, h: N, geom: { spacingWorld: WORLD / N, vScale: 300 },
        params: { azimuths: K }
      }));
      let diff = 0;
      for(let i = 0; i < ref.data.length; i++) if(ref.data[i] !== atlas.data[i]) diff++;
      ok(diff === 0, `the chunked sweep equals an unchunked one (${diff} texels differ)`);
    });
  }
}).then(() => {
  //--- 4. the coarse-first pass ---------------------------------------------------------
  //The full sweep is SECONDS, and until it lands the ground has no self-shadow — a window
  //long enough to go looking, find nothing, and conclude it is broken (observed: a probe
  //printed "THE SHADOW IS OFF" with the rebuild's own completion line underneath it). So a
  //quarter-resolution atlas is installed first. Asserted: onAtlas fires TWICE, coarse then
  //full, the coarse one is flagged, and both are usable atlases — a preview that arrives and
  //never gets replaced is worse than no preview.
  HR.assembleGrid = (d, n, lod) => T.BakeInputAssembler.assemble({
    n: n, worldX: WORLD, worldZ: WORLD, tileSize: TILE * Math.pow(2, lod),
    getTile: (tx, ty) => synthTile(lod, tx, ty)
  });
  const seen = [];
  return HR.build(director, { resolution: 256, azimuths: 4, onAtlas: a => seen.push(a) })
    .then(final => {
      ok(seen.length === 2, `onAtlas fires for both passes (got ${seen.length})`);
      if(seen.length === 2){
        ok(seen[0].coarse === true && seen[0].w === 64, `the first is a 64² COARSE preview (w ${seen[0].w})`);
        ok(!seen[1].coarse && seen[1].w === 256, `the second is the full 256² (w ${seen[1].w})`);
        ok(seen[0] !== seen[1], 'they are distinct atlases, so the preview is really replaced');
        ok(seen[0].K === seen[1].K && seen[0].worldX === seen[1].worldX,
           'both carry the same bin count and world extent — the shader reads them identically');
      }
      ok(final === seen[seen.length - 1], 'build() resolves the LAST atlas it installed');
      //A coarse pass that fails must not sink the real one: it is a nicety, not the product.
      let calls = 0;
      const good = HR.assembleGrid;
      HR.assembleGrid = (d, n, lod) => (calls++ === 0)
        ? Promise.reject(new Error('coarse tiles unavailable'))
        : good(d, n, lod);
      return HR.build(director, { resolution: 256, azimuths: 4, onAtlas: () => {} })
        .then(a => {
          ok(!!a && a.w === 256, 'a failed coarse pass still yields the full atlas');
          HR.assembleGrid = good;
        });
    });
}).then(() => {
  //--- 5. a dead grid is REFUSED, not swept -------------------------------------------
  //Found in a browser: HorizonRuntime unpacks 24-bit heights with HEIGHT_INV_24BIT, which
  //lives in HeightmapDecoder.js. A page that does not load that file gets `undefined`, every
  //height becomes NaN, and the sweep returns NO_HORIZON for every texel — an atlas of exactly
  //the right size and shape that shadows NOTHING, at any hour, with no error raised anywhere.
  //A 404 storm over the tile pyramid produces the same thing by a different route (every
  //cell diffused from nothing = a perfectly level field). Both must be loud.
  const dead = [
    { name: 'an all-NaN grid', fill: NaN },
    { name: 'a perfectly level grid', fill: 0.5 }
  ];
  const quiet = console.error;
  return dead.reduce((chain, c) => chain.then(() => {
    HR.assembleGrid = (d, n) => {
      const g = new Float32Array(n * n);
      g.fill(c.fill);
      return Promise.resolve(g);
    };
    let shouted = 0;
    console.error = () => { shouted++; };
    return HR.build(director, { resolution: 64, azimuths: 8 }).then(atlas => {
      console.error = quiet;
      ok(atlas === null, `${c.name} yields null, not an atlas that shadows nothing`);
      ok(shouted > 0, `...and says so on console.error`);
    }, e => { console.error = quiet; throw e; });
  }), Promise.resolve());
}).then(() => {
  console.log(`horizon-runtime: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}, e => {
  console.error('horizon-runtime: threw', e);
  process.exit(1);
});
