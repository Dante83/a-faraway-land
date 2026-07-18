//common.js — shared harness for the noise-generator guard checks.
//
//WHAT'S UNDER TEST: NoiseField, the CPU-authoritative archetype generator
//behind the "Noise layer". The load-bearing properties are (1) determinism —
//the grid is a pure function of the payload, so replay/undo/reload always
//reproduce it, (2) chunk invariance — a grid assembled from region-scoped
//generate() calls is byte-identical to a single full pass (the GPU path
//renders in ≤2048² chunks, so this IS the seam guarantee), and (3) per-
//archetype shape sanity (bounds, non-degeneracy, signature features).
//
//Pure compute: NoiseField has no DOM/Three/director coupling, so it loads
//under a bare ALand namespace exactly like the runtime does in a worker.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

function loadNoiseField(){
  const ALand = {};
  const src = fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/terrain/NoiseField.js'), 'utf8');
  new Function('ALand', src)(ALand);
  return ALand.runtime.terrain.NoiseField;
}

//Canonical world for shape checks: 2048 m square, 220 m vertical range —
//the test-world's proportions at a resolution small enough for fast CPU runs.
const WORLD = { n: 256, worldX: 2048, worldZ: 2048, vScale: 220 };

function genFull(NF, type, overrides){
  const o = Object.assign({ type, seed: 1024, params: NF.defaults(type) }, WORLD, overrides || {});
  return NF.generate(o);
}

//Basic stats over a delta grid, in METERS (multiplies vScale back in).
function stats(grid, vScale){
  let min = Infinity, max = -Infinity, sum = 0, sum2 = 0, finite = true;
  for(let i = 0; i < grid.length; i++){
    const v = grid[i] * vScale;
    if(!Number.isFinite(v)) finite = false;
    if(v < min) min = v;
    if(v > max) max = v;
    sum += v; sum2 += v * v;
  }
  const mean = sum / grid.length;
  const sd = Math.sqrt(Math.max(0, sum2 / grid.length - mean * mean));
  return { min, max, mean, sd, finite };
}

function byteEqual(a, b){
  if(a.length !== b.length) return false;
  for(let i = 0; i < a.length; i++) if(a[i] !== b[i]) return false;
  return true;
}

let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}
function finish(){
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

module.exports = { ROOT, loadNoiseField, WORLD, genFull, stats, byteEqual, check, finish };
