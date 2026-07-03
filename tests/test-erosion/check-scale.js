//check-scale.js — carving depth must be meaningful IN WORLD METERS at a realistic
//world scale, and (near-)invariant across bake resolutions of the same world. The
//original bug: budgets were ∝ the normalized one-cell drop, so a 2048² bake of a
//4096 m world carved centimetres while every relative/normalized check stayed green.
const { loadEngine, makeTerrain, depthMeters, checkStability, check, finish } = require('./common');

const Bake = loadEngine();
const WORLD = 4096, VSCALE = 200;      //the editor's default world footprint + height range

function run(n, strength){
  const geom = { spacingWorld: WORLD / n, vScale: VSCALE };
  const src = makeTerrain(n, 42);      //same seed + lattice noise → same WORLD terrain at any n
  const out = Bake.run({ grid: src, w: n, h: n, geom, params: { strength, seed: 1337 } }).grid;
  return { src, out };
}

console.log('baking 4096 m world at 256² (16 m cells) and 512² (8 m cells), strength 3 …');
const a = run(256, 3), b = run(512, 3);
const dA = depthMeters(a.src, a.out, VSCALE), dB = depthMeters(b.src, b.out, VSCALE);
console.log(`channel depth: 256²=${dA.toFixed(2)} m  512²=${dB.toFixed(2)} m  ratio=${(dB / dA).toFixed(2)}`);

check(dA >= 1.2, 'strength 3 carves ≥1.2 m at 256²', `${dA.toFixed(2)} m`);
check(dB >= 1.2, 'strength 3 carves ≥1.2 m at 512²', `${dB.toFixed(2)} m`);
check(dB / dA >= 0.6 && dB / dA <= 1.8, 'depth in meters is resolution-invariant (×0.6–1.8)',
      `ratio=${(dB / dA).toFixed(2)}`);

//Strength stays monotone in METERS at the realistic scale, not just normalized units.
const s1 = depthMeters(a.src, run(256, 1).out, VSCALE);
const s8 = depthMeters(a.src, run(256, 8).out, VSCALE);
console.log(`strength sweep at 256²: st1=${s1.toFixed(2)} m st3=${dA.toFixed(2)} m st8=${s8.toFixed(2)} m`);
check(s8 >= 2 * s1, 'strength 8 at least 2× deeper than strength 1 (meters)', `ratio=${(s8 / s1).toFixed(2)}`);

for(const [label, r, n] of [['256²', a, 256], ['512²', b, 512]]){
  const s = checkStability(r.out, n);
  check(s.nans === 0 && s.outOfRange === 0 && s.pits === 0, `stable at ${label}`,
        `${s.nans} NaN / ${s.outOfRange} OOR / ${s.pits} pits`);
}

//FINE-CELL regime (kDepth > 1): the editor's native bake is ~1 m cells, where a
//drop-proportional incision overshoot used to drill needle pits below the local
//relief (578 pits at 2 m cells) — the mottled-mess regression. A small world keeps
//this fast: 512² of a 1024 m world = 2 m cells, at user-aggressive settings.
{
  const nf = 512, worldF = 1024, vScaleF = 163;
  const geomF = { spacingWorld: worldF / nf, vScale: vScaleF };
  const srcF = makeTerrain(nf, 42);
  console.log('baking 1024 m world at 512² (2 m cells, kDepth 2), strength 7 / incision 3 …');
  const outF = Bake.run({ grid: srcF, w: nf, h: nf, geom: geomF,
    params: { strength: 7, incision: 3, talusAngle: 42, thermalIterations: 2,
              droplets: Math.round(nf * nf * 0.44), seed: 1337 } }).grid;
  const s = checkStability(outF, nf);
  const dF = depthMeters(srcF, outF, vScaleF);
  console.log(`fine-cell: depth=${dF.toFixed(2)} m  pits=${s.pits}`);
  check(s.pits === 0, 'no needle pits at 2 m cells / aggressive settings', `${s.pits} pits`);
  check(s.nans === 0 && s.outOfRange === 0, 'fine-cell output in range', `${s.nans} NaN / ${s.outOfRange} OOR`);
  check(dF >= 1.5, 'fine-cell carving still deep (≥1.5 m)', `${dF.toFixed(2)} m`);
}

finish();
