//check-speckle.js — a bake must not sprinkle per-texel bumps over near-flat ground
//(the "mottled mess" report). Deposition ON flats is legitimate — that's where fans
//land — but it has to be SMOOTH: we bound the high-frequency energy (delta minus its
//own 3×3 box mean, meters RMS) of the bake delta over flat input cells. Broad fans
//and channels survive the box mean; the old uncapped 4-texel deposit splats did not.
const { loadEngine, makeTerrain, depthMeters, flatMask, hfEnergyMeters, check, finish } = require('./common');

const Bake = loadEngine();
const WORLD = 4096, VSCALE = 200, n = 256;
const geom = { spacingWorld: WORLD / n, vScale: VSCALE };
const src = makeTerrain(n, 42);

console.log('baking 4096 m world at 256², strength 3 …');
const out = Bake.run({ grid: src, w: n, h: n, geom, params: { strength: 3, seed: 1337 } }).grid;

const mask = flatMask(src, n, geom);              //input slope < ~3°
let flats = 0; for(const m of mask) flats += m;
const delta = new Float32Array(n * n);
for(let i = 0; i < n * n; i++) delta[i] = out[i] - src[i];

const hf = hfEnergyMeters(delta, n, mask, VSCALE);
const depth = depthMeters(src, out, VSCALE);
console.log(`flat cells=${flats} (${(flats / (n * n) * 100).toFixed(0)}%)  hf energy=${hf.toFixed(3)} m  channel depth=${depth.toFixed(2)} m`);

check(flats > n * n * 0.3, 'test terrain has a meaningful flat region', `${flats} cells`);
check(hf < 0.2, 'per-texel speckle on flats under 0.2 m RMS', `${hf.toFixed(3)} m`);
check(hf < 0.15 * depth, 'flat speckle well below channel depth', `${(hf / depth * 100).toFixed(1)}% of depth`);

finish();
