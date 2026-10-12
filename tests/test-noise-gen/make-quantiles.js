//make-quantiles — measures the v3 calibration constants NoiseField.js embeds
//(Q_MESA, Q_CANYON, MOUNT3, BAD3, TER3). Not a check: run it after changing a
//v3 primitive, paste its output over the @@TABLES@@ / @@CALIB@@ lines, and
//then BUMP VERSION — the constants are part of the v3 output contract.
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

X.useVersion(1);
const mount1 = sample((x, z, s) => X.ridged(x, z, s, 6, 2.0));
const bad1 = sample((x, z, s) => X.ridged(x, z, s, 5, 2.0));
X.useVersion(3);
const mesa = sample((x, z, s) => X.warpedFbm(x, z, s, 5, 0.35));
const canyon = sample((x, z, s) => {
  x += (X.fbm3(x * 0.6, z * 0.6, s + 1013, 3, 0.5) * 2 - 1) * 0.55;
  z += (X.fbm3(x * 0.6, z * 0.6, s + 2027, 3, 0.5) * 2 - 1) * 0.55;
  return Math.abs(X.fbm3(x, z, s, 4, 0.5) * 2 - 1);
});
//Octave counts at the defaults on a 1 m texel (what octFor picks there).
const mount3 = sample((x, z, s) => X.ridged3(x, z, s, X.octFor(900, 1, 1, 12), 2.0));
const bad3 = sample((x, z, s) => X.ridged3(x, z, s, X.octFor(250, 1, 1, 8), 2.0));
const ter = sample((x, z, s) => X.warpedFbm(x, z, s, 5, 0.4));

//v3 = (r − off)·k, matched to v1's p1/p99 (mountains also carry v1's −0.25).
function match(v1, v3, shift){
  const k = (q(v1, 0.99) - q(v1, 0.01)) / (q(v3, 0.99) - q(v3, 0.01));
  const off = q(v3, 0.01) - (q(v1, 0.01) - shift) / k;
  return [+off.toFixed(5), +k.toFixed(5)];
}

console.log('  var Q_MESA = ' + JSON.stringify(table(mesa)) + ';');
console.log('  var Q_CANYON = ' + JSON.stringify(table(canyon)) + ';');
console.log('  var MOUNT3 = ' + JSON.stringify(match(mount1, mount3, 0.25)) +
            ', BAD3 = ' + JSON.stringify(match(bad1, bad3, 0)) +
            ', TER3 = ' + JSON.stringify([+q(ter, 0.01).toFixed(5), +q(ter, 0.99).toFixed(5)]) + ';');
