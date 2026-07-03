//check-depth.js — the strength slider must genuinely deepen channels (the old
//erodeSpeed clamp saturated at strength≈1.5, so 1→8 did almost nothing), the
//slope→incision feedback must be positive, and the sim must stay stable + deterministic.
const { loadEngine, makeTerrain, channelDepth, slopeErosionCorrelation, checkStability, check, finish } = require('./common');

const Bake = loadEngine();
const n = 256;
const geom = { spacingWorld: 8, vScale: 200 };   //2048m world at 256², 200m vertical range
const src = makeTerrain(n, 42);

function run(strength){
  return Bake.run({ grid: src, w: n, h: n, geom: geom, params: { strength: strength, seed: 1337 } }).grid;
}

console.log('running bakes at strength 1 / 3 / 8 …');
const out1 = run(1), out3 = run(3), out8 = run(8);
const d1 = channelDepth(src, out1), d3 = channelDepth(src, out3), d8 = channelDepth(src, out8);
console.log(`channel depth (p99 cut, normalized): st1=${d1.toFixed(5)} st3=${d3.toFixed(5)} st8=${d8.toFixed(5)}`);

check(d1 > 0, 'strength 1 erodes at all', `d1=${d1.toFixed(5)}`);
check(d3 > d1, 'depth increases 1→3', `${d1.toFixed(5)} → ${d3.toFixed(5)}`);
check(d8 > d3, 'depth increases 3→8', `${d3.toFixed(5)} → ${d8.toFixed(5)}`);
check(d8 >= 2 * d1, 'strength 8 at least 2× deeper than strength 1', `ratio=${(d8 / d1).toFixed(2)}`);

const corr = slopeErosionCorrelation(src, out3, n);
check(corr > 0.05, 'slope→erosion correlation clearly positive (st3)', `r=${corr.toFixed(3)}`);

for(const [st, out] of [[1, out1], [3, out3], [8, out8]]){
  const s = checkStability(out, n);
  check(s.nans === 0, `no NaN at strength ${st}`, `${s.nans} NaN`);
  check(s.outOfRange === 0, `output within [0,1] at strength ${st}`, `${s.outOfRange} out of range`);
  check(s.pits === 0, `no single-texel pits at strength ${st}`, `${s.pits} pits`);
}

const again = run(3);
let identical = true;
for(let i = 0; i < again.length; i++){ if(again[i] !== out3[i]){ identical = false; break; } }
check(identical, 'same seed → byte-identical output');

finish();
