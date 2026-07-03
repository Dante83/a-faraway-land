//check-baseline.js — compare strength=1 output against the engine as of the given git
//ref (default HEAD). RE-BASELINED 2026-07-02 for the world-scale rebalance: budgets
//are now converted to referenceSpacing (dHref = dH·refSpacing/spacing), the per-event
//cap is meters-denominated (maxStepCutMeters), and over-capacity deposits are capped +
//brush-spread. At the REFERENCE spacing the erode budgets match the old engine exactly,
//so remaining drift there is the deposit cap/spread only — we RECORD the rms drift and
//assert channels don't collapse. (The old tight rms<0.02 bound assumed byte-comparable
//dynamics; the meters-based quality bar now lives in check-scale/speckle/continuity.)
const { execFileSync } = require('child_process');
const path = require('path');
const { loadEngine, makeTerrain, channelDepth, checkStability, check, finish } = require('./common');

const REF = process.argv[2] || 'HEAD';
const repoRel = 'src/js/runtime/terrain/ErosionBake.js';

let oldSrc = null;
try {
  oldSrc = execFileSync('git', ['show', `${REF}:${repoRel}`],
    { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
} catch(err){
  console.log(`[skip] could not load ${REF}:${repoRel} via git (${err.message.split('\n')[0]})`);
  process.exit(0);
}

const NewBake = loadEngine();
const OldBake = loadEngine(oldSrc);
const n = 256;
const geom = { spacingWorld: 4, vScale: 200 };   //REFERENCE spacing: erode budgets match old 1:1
const src = makeTerrain(n, 42);
const params = { strength: 1, seed: 1337 };

console.log(`comparing strength=1 bakes at reference spacing: working tree vs ${REF} …`);
const a = NewBake.run({ grid: src, w: n, h: n, geom: geom, params: params }).grid;
const b = OldBake.run({ grid: src, w: n, h: n, geom: geom, params: params }).grid;

let sum2 = 0, maxAbs = 0;
for(let i = 0; i < a.length; i++){
  const d = a[i] - b[i];
  sum2 += d * d;
  const ad = Math.abs(d); if(ad > maxAbs) maxAbs = ad;
}
const rms = Math.sqrt(sum2 / a.length);
const da = channelDepth(src, a), db = channelDepth(src, b);
console.log(`rms diff=${rms.toFixed(6)} max abs diff=${maxAbs.toFixed(6)}  (recorded drift, informational)`);
console.log(`channel depth: new=${da.toFixed(5)} old=${db.toFixed(5)}`);

check(da >= db * 0.5, 'st=1 channels within 2× of the old engine (deposit cap/spread drift only)',
      `new=${da.toFixed(5)} old=${db.toFixed(5)} ratio=${(da / db).toFixed(2)}`);
const s = checkStability(a, n);
check(s.nans === 0 && s.outOfRange === 0 && s.pits === 0, 'new engine stable at st=1',
      `${s.nans} NaN / ${s.outOfRange} OOR / ${s.pits} pits`);

finish();
