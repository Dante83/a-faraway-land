//make-quantiles — measures the calibration constants NoiseField.js embeds
//(Q_MESA, Q_CANYON, MOUNT3, BAD3, TER3). Not a check: run it after changing a
//noise primitive and paste its output over the @@TABLES@@ / @@CALIB@@ lines —
//the % sliders and height sliders are only honest against matching tables.
//
//  node tests/test-noise-gen/make-quantiles.js
const { loadNoiseField } = require('./common.js');
const NF = loadNoiseField(), X = NF._prims;

let st = 987654321;
const rng = () => (st = (Math.imul(st, 1103515245) + 12345) >>> 0) / 0xFFFFFFFF;
const N = 400000;

function sample(fn){
  const a = new Float64Array(N);
  for(let i = 0; i < N; i++){
    const seed = 1 + Math.floor(rng() * 1e6);
    a[i] = fn(rng() * 4000 - 2000, rng() * 4000 - 2000, seed);
  }
  return a.sort();
}
const q = (a, f) => a[Math.min(a.length - 1, Math.max(0, Math.round(f * (a.length - 1))))];
const table = a => Array.from({ length: 65 }, (_, i) => +q(a, i / 64).toFixed(5));

//Target p1/p99 ranges for the ridged fields: what the original value-noise
//ridged (6 / 5 octaves, sharpness 2) spanned, measured before it was retired —
//the shares of `amplitude` mountains and badlands were tuned around.
const MOUNT_TARGET = [0.00745, 0.81844], BAD_TARGET = [0.00734, 0.8267];
const mesa = sample((x, z, s) => X.warpedFbm(x, z, s, 5, 0.35));
const canyon = sample((x, z, s) => {
  x += (X.fbm(x * 0.6, z * 0.6, s + 1013, 3, 0.5) * 2 - 1) * 0.55;
  z += (X.fbm(x * 0.6, z * 0.6, s + 2027, 3, 0.5) * 2 - 1) * 0.55;
  return Math.abs(X.fbm(x, z, s, 4, 0.5) * 2 - 1);
});
//Octave counts at the defaults on a 1 m texel (what octFor picks there).
const mount3 = sample((x, z, s) => X.ridged(x, z, s, X.octFor(900, 1, 1, 12), 2.0));
const bad3 = sample((x, z, s) => X.ridged(x, z, s, X.octFor(250, 1, 1, 8), 2.0));
const ter = sample((x, z, s) => X.warpedFbm(x, z, s, 5, 0.4));

//(r − off)·k maps the field's p1/p99 onto the target's (mountains also carry a
//−0.25 re-centre so inter-range basins dip below the base surface).
function match(target, a, shift){
  const k = (target[1] - target[0]) / (q(a, 0.99) - q(a, 0.01));
  const off = q(a, 0.01) - (target[0] - shift) / k;
  return [+off.toFixed(5), +k.toFixed(5)];
}

console.log('  var Q_MESA = ' + JSON.stringify(table(mesa)) + ';');
console.log('  var Q_CANYON = ' + JSON.stringify(table(canyon)) + ';');
console.log('  var MOUNT3 = ' + JSON.stringify(match(MOUNT_TARGET, mount3, 0.25)) +
            ', BAD3 = ' + JSON.stringify(match(BAD_TARGET, bad3, 0)) +
            ', TER3 = ' + JSON.stringify([+q(ter, 0.01).toFixed(5), +q(ter, 0.99).toFixed(5)]) + ';');
