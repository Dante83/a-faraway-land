//check-noise.js — NoiseField grids through the ONE grid-delta producer.
//
//A noise layer's resolved grid is applied by the same applyBakeAssetToTile as
//erosion bakes, so it inherits the invariant — but archetype content is the
//punishing case (terraces = hard steps, karst = spikes), so guard it directly:
//stream-in twins must land byte-identical at every lod, and coarse tiles must
//box-average (band-limit) the grid, not decimate it.
const C = require('./common');
const fs = require('fs');
const path = require('path');

const ALand = C.loadRuntime();
//NoiseField is pure compute — load it into the same namespace.
new Function('ALand', fs.readFileSync(path.resolve(C.ROOT, 'src/js/runtime/terrain/NoiseField.js'), 'utf8'))(ALand);
const NF = ALand.runtime.terrain.NoiseField;

const pristine = (wx, wz) => 0.3 + 0.1 * Math.sin(wx * 0.02) + 0.0005 * wz;
const world = C.makeWorld(ALand, pristine);
const apply = ALand.runtime.layers.LayerReplay.applyBakeAssetToTile;

//World is 256×256 with verticalRange [0,100]. Two hostile archetypes at a scale
//that puts several features per tile.
const n = 200;
const mkAsset = (type, params, seed) => ({
  delta: NF.generate({ type, seed, params, n, worldX: 256, worldZ: 256, vScale: 100 }),
  w: n, h: n, worldX: 256, worldZ: 256
});
const terr = mkAsset('terraces', { scale: 40, amplitude: 12, step: 2, edge: 0.1 }, 9);
const karst = mkAsset('karst', { scale: 12, amplitude: 8, density: 0.6, sinkDepth: 0.5 }, 21);

world.map.forEach((e, id) => apply(world.director, e.tile, id, terr, 0.8));
world.map.forEach((e, id) => apply(world.director, e.tile, id, karst, 1));

//Stream-in twin: fresh tiles receiving the same grids land byte-identical.
[[0, 0, 0], [0, 1, 1], [1, 0, 0], [2, 0, 0]].forEach(([lod, tx, ty]) => {
  const fresh = C.freshTile(world, lod, tx, ty);
  const id = world.tm.tileId(lod, tx, ty);
  apply(world.director, fresh, id, terr, 0.8);
  apply(world.director, fresh, id, karst, 1);
  const d = C.tileDiff(world, fresh);
  C.check(d < 1e-6, `stream-in noise apply reproduces live lod${lod} tile`, `maxDiff ${d}`);
});

//Band-limiting: single-octave noise on a 1 wu lattice is finer than the grid's
//own 1.28 wu cells, so neighbouring grid samples are quasi-independent — the
//harshest content a grid can carry. The lod2 texel's ~4×4-cell box average must
//attenuate that amplitude several-fold; a decimating tap keeps it at 100% and
//flickers under the CDLOD morph — the distant-flicker failure. Fresh world so
//the measured edit is this asset alone; mean |edit| is the field's amplitude
//(same construction as check-bake's ripple metric).
{
  const world2 = C.makeWorld(ALand, pristine);
  const hf = mkAsset('hills', { scale: 1, amplitude: 10, octaves: 1, persistence: 0.5 }, 33);
  world2.map.forEach((e, id) => apply(world2.director, e.tile, id, hf, 1));
  const ts = world2.tileSize;
  function editEnergy(lod, tx, ty){
    const live = world2.director.heightCache.get(world2.tm.tileId(lod, tx, ty));
    const pris = world2.buildTile(lod, tx, ty);
    const lws = ts * (1 << lod), wpp = lws / (ts - 1);
    let sum = 0, cnt = 0;
    for(let py = 0; py < ts; py++){
      for(let px = 0; px < ts; px++){
        const wx = tx * lws + px * wpp, wz = ty * lws + py * wpp;
        if(wx < 4 || wx > 252 || wz < 4 || wz > 252) continue;   //stay on-world
        sum += Math.abs(live.data[py * ts + px] - pris.data[py * ts + px]); cnt++;
      }
    }
    return cnt ? sum / cnt : 0;
  }
  const e0 = editEnergy(0, 0, 0), e2 = editEnergy(2, 0, 0);
  C.check(e2 < e0 * 0.55, 'band-limiting: lod2 fine-scale noise attenuated vs LOD-0',
    `lod0 ${e0.toExponential(2)} lod2 ${e2.toExponential(2)}`);
}

C.finish();
