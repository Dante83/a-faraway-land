//check-bake.js — bake/smooth/transform delta grids (LayerReplay.applyBakeAssetToTile)
//must be ONE producer for every lod: a freshly-streamed tile receiving the same grid
//lands byte-identical to the live-applied tile (the seam guard), and coarse tiles
//box-downsample the grid (band-limited: a decimating tap of high-frequency content
//was the distant triangle flicker). Uses a high-frequency delta field plus a
//region-scoped asset that only partially overlaps tiles (the transform-delta shape).
const C = require('./common');

const ALand = C.loadRuntime();
const pristine = (wx, wz) => 0.3 + 0.1 * Math.sin(wx * 0.02) + 0.0005 * wz;
const world = C.makeWorld(ALand, pristine);
const apply = ALand.runtime.layers.LayerReplay.applyBakeAssetToTile;

function applyEverywhere(asset, opacity){
  world.map.forEach((e, id) => apply(world.director, e.tile, id, asset, opacity));
}

//--- whole-world bake, high-frequency content, fractional opacity -------------------
const n = 200;
const delta = new Float32Array(n * n);
for(let j = 0; j < n; j++){
  for(let i = 0; i < n; i++){
    const wx = (i + 0.5) / n * 256, wz = (j + 0.5) / n * 256;
    //Dendritic-ish: sharp ridge + high-freq ripple — the punishing case for any
    //decimating coarse tap (aliases) and any live/stream-in asymmetry (seams).
    delta[j * n + i] = 0.05 * Math.exp(-Math.abs(wx - 130) / 6) + 0.02 * Math.sin(wx * 0.9) * Math.sin(wz * 1.1);
  }
}
const asset = { delta, w: n, h: n, worldX: 256, worldZ: 256 };
applyEverywhere(asset, 0.7);

//Stream-in twin: a freshly decoded tile receiving the same grid must match live.
[[0, 0, 0], [1, 0, 0], [2, 0, 0]].forEach(([lod, tx, ty]) => {
  const fresh = C.freshTile(world, lod, tx, ty);
  apply(world.director, fresh, world.tm.tileId(lod, tx, ty), asset, 0.7);
  const d = C.tileDiff(world, fresh);
  C.check(d < 1e-6, `stream-in bake apply reproduces live lod${lod} tile`, `maxDiff ${d}`);
});

//Band-limiting: the high-freq ripple must come out ATTENUATED on coarse tiles
//(box-average), not decimated at full amplitude. Measure the mean abs deviation of
//the applied edit from its local mean over the ripple-only region (x < 100).
{
  const ts = world.tileSize;
  function rippleEnergy(lod, tx, ty){
    const live = world.director.heightCache.get(world.tm.tileId(lod, tx, ty));
    const pris = world.buildTile(lod, tx, ty);
    const lws = ts * (1 << lod), wpp = lws / (ts - 1);
    let sum = 0, cnt = 0;
    for(let py = 0; py < ts; py++){
      for(let px = 0; px < ts; px++){
        const wx = tx * lws + px * wpp, wz = ty * lws + py * wpp;
        if(wx > 100 || wx < 4 || wz < 4 || wz > 252) continue;   //ripple-only, off world edges
        sum += Math.abs(live.data[py * ts + px] - pris.data[py * ts + px]); cnt++;
      }
    }
    return cnt ? sum / cnt : 0;
  }
  const e0 = rippleEnergy(0, 0, 0), e2 = rippleEnergy(2, 0, 0);
  C.check(e2 < e0 * 0.55, 'band-limiting: lod2 high-freq ripple attenuated vs LOD-0', `lod0 ${e0.toExponential(2)} lod2 ${e2.toExponential(2)}`);
}

//--- region-scoped asset (the committed-transform delta shape) ----------------------
const rn = 64;
const rdelta = new Float32Array(rn * rn);
for(let j = 0; j < rn; j++){
  for(let i = 0; i < rn; i++) rdelta[j * rn + i] = 0.03 * Math.sin(i * 0.7) * Math.cos(j * 0.5);
}
const rAsset = { delta: rdelta, w: rn, h: rn, worldX: 256, worldZ: 256,
                 originX: 90.37, originZ: 140.11, spanX: 61.8, spanZ: 47.2 };
applyEverywhere(rAsset, 1);

[[1, 0, 0], [2, 0, 0]].forEach(([lod, tx, ty]) => {
  const fresh = C.freshTile(world, lod, tx, ty);
  apply(world.director, fresh, world.tm.tileId(lod, tx, ty), asset, 0.7);
  apply(world.director, fresh, world.tm.tileId(lod, tx, ty), rAsset, 1);
  const d = C.tileDiff(world, fresh);
  C.check(d < 1e-6, `stream-in reproduces live lod${lod} after region-scoped delta`, `maxDiff ${d}`);
});

C.finish();
