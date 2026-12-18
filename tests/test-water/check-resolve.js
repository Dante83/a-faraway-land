//check-resolve.js: Solve Water TWICE. The second solve must see the ground the first one saw.
//The Channels carve is stored at the solve's cells (0.25-0.5 m) but the terrain holds a height a
//metre, so taking the carve itself back out left notches and spikes metres high along each bank and
//fall, and every re-solve routed its rivers round that ghost (checkerboard-islands, 2026-12-17).
//Runs the shipping write, sampler and inverse; world of 2 x 2 tiles so the seams are covered.
const fs = require('fs'), path = require('path');
const { assert } = require('./common.js');
const ROOT = path.resolve(__dirname, '../..');
const AL = {};
for(const f of ['core/schema.js', 'core/tile-math.js', 'runtime/streaming/TileCache.js', 'runtime/layers/LayerReplay.js',
                'runtime/terrain/BakeInputAssembler.js', 'runtime/terrain/WaterSolve.js']){
  new Function('ALand', fs.readFileSync(path.join(ROOT, 'src/js', f), 'utf8'))(AL);
}
const LR = AL.runtime.layers.LayerReplay, Solve = AL.runtime.terrain.WaterSolve, Asm = AL.runtime.terrain.BakeInputAssembler;

const TS = 64, WORLD = 128, vS = 320, stub = { heightSource: { tileSize: TS, maxLod: 0 } };
const N = m => (m + 64) / vS;
//a 5 m shelf with a spring, a 4 m wall across it, then a slope to the sea
const f = (x, z) => (z < 62 ? 9 - 0.03 * z : (z < 64 ? 7.14 - 2 * (z - 62) : 3.1 - 0.09 * (z - 64))) + 0.05 * Math.abs(x - 66);
const pristine = {};
for(let ty = 0; ty < 2; ty++) for(let tx = 0; tx < 2; tx++){
  const a = new Float32Array(TS * TS);
  for(let y = 0; y < TS; y++) for(let x = 0; x < TS; x++) a[y * TS + x] = N(f((tx + x / (TS - 1)) * TS, (ty + y / (TS - 1)) * TS));
  pristine[tx + ',' + ty] = a;
}
const sample = (n, assets) => Asm.assemble({ n, worldX: WORLD, worldZ: WORLD, tileSize: TS, getTile(tx, ty){
  if(!pristine[tx + ',' + ty]) return null;
  const t = { data: pristine[tx + ',' + ty].slice(), width: TS, height: TS, x: tx, y: ty, lod: 0 };
  for(const a of assets) LR.applyBakeAssetToTile(stub, t, '0/' + tx + '_' + ty, a, 1, false);
  return t;
} });
const worst = (a, b) => { let m = 0; for(let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m * vS; };

(async () => {
  for(const n of [512, 256, 1024]){            //the carve's own cells, then solves coarser and finer than it
    const carveN = 512, cell = WORLD / carveN, geom = { spacingWorld: cell, vScale: vS, worldScale: 0.25 };
    const g = await sample(carveN, []);
    const intents = { seaLevel: N(0), sources: [{ cx: 66 / cell, cy: 30 / cell, discharge: 0.8 }] };
    const r = Solve.run({ grid: g.slice(), w: carveN, h: carveN, geom, intents, params: {} });
    const c = Solve.carveChannels({ grid: g, w: carveN, h: carveN, geom, params: {}, solve: r, sources: intents.sources });
    const asset = { delta: c.delta, w: carveN, h: carveN, worldX: WORLD, worldZ: WORLD };
    const sharp = Object.assign({}, asset, { sharp: true });
    const clean = await sample(n, []);
    for(const A of [asset, sharp]){
      const back = await sample(n, [A]);
      LR.subtractAppliedDelta(stub, A, 1, back, n, WORLD, WORLD);
      const off = worst(clean, back);
      assert(c.stats.maxCutM > 0.5 && off < 0.002, `a ${n} re-solve sees the uncarved ground${A.sharp ? ' (sharp carve)' : ''}: worst ${(1000 * off).toFixed(2)} mm off (cuts to ${c.stats.maxCutM.toFixed(1)} m)`);
    }
    if(n !== carveN) continue;
    //THE 1 m GROUND HOLDS THE CARVED SURFACE. At each texel: pristine + the carve read there. Boxed,
    //every steep cut edge kept a fin of the old slope (the crater outlet's spikes, 2026-12-17).
    const fin = A => { let m = 0;
      for(let ty = 0; ty < 2; ty++) for(let tx = 0; tx < 2; tx++){
        const t = { data: pristine[tx + ',' + ty].slice(), width: TS, height: TS, x: tx, y: ty, lod: 0 };
        LR.applyBakeAssetToTile(stub, t, '0/' + tx + '_' + ty, A, 1, true);
        for(let y = 0; y < TS; y++) for(let x = 0; x < TS; x++){
          const wx = (tx + x / (TS - 1)) * TS, wz = (ty + y / (TS - 1)) * TS;
          const fx = Math.min(carveN - 1, Math.max(0, wx / cell - 0.5)), fy = Math.min(carveN - 1, Math.max(0, wz / cell - 0.5));
          const x0 = fx | 0, y0 = fy | 0, x1 = Math.min(carveN - 1, x0 + 1), y1 = Math.min(carveN - 1, y0 + 1), u = fx - x0, v = fy - y0, D = c.delta;
          const want = pristine[tx + ',' + ty][y * TS + x] + (D[y0 * carveN + x0] * (1 - u) + D[y0 * carveN + x1] * u) * (1 - v) + (D[y1 * carveN + x0] * (1 - u) + D[y1 * carveN + x1] * u) * v;
          m = Math.max(m, (t.data[y * TS + x] - want) * vS);
        }
      }
      return m; };
    assert(fin(sharp) < 0.001, `a sharp carve leaves no fin on the 1 m ground: ${(1000 * fin(sharp)).toFixed(2)} mm`);
    assert(fin(asset) > 0.3, `(control) boxed, a steep cut edge keeps a fin ${fin(asset).toFixed(2)} m tall`);
    const naive = await sample(n, [asset]), back = await sample(n, [asset]);
    LR.subtractAppliedDelta(stub, asset, 1, back, n, WORLD, WORLD);
    for(let i = 0; i < naive.length; i++) naive[i] -= c.delta[i];
    assert(worst(clean, naive) > 0.3, `(control) taking out the carve's own cells leaves a ghost ${worst(clean, naive).toFixed(2)} m high`);
    const r2 = Solve.run({ grid: back.slice(), w: n, h: n, geom, intents, params: {} });
    const c2 = Solve.carveChannels({ grid: back, w: n, h: n, geom, params: {}, solve: r2, sources: intents.sources });
    let same = 0, cut = 0; for(let i = 0; i < n * n; i++) if(Math.abs(c.delta[i]) * vS > 0.05){ cut++; if(Math.abs(c.delta[i] - c2.delta[i]) * vS < 0.05) same++; }
    assert(same > 0.98 * cut, `the second solve cuts the same river: ${(100 * same / cut).toFixed(1)}% of its cells`);
  }
  console.log('check-resolve: all passed');
})().catch(e => { console.error(e); process.exit(1); });
