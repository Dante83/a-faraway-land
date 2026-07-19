//check-masks.js — the 'shoreline' and 'water' procedural mask types.
//
//Surface: a uniform east-facing ramp (slope 0.1 = 10%) crossing the waterline, so
//every property is analytic: depth is linear in x, and the local shoreline-distance
//estimate (height−sea)/slope equals the true horizontal distance exactly. Checks
//grid compute() and per-point weightAtPoint() agree with the math and each other,
//and that both mask everything OUT when no sea level exists.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const ALand = {};
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/layers/LayerMask.js'), 'utf8'))(ALand);
const L = ALand.runtime.layers;

let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}

//Grid: 64×64, 4 m spacing, vScale 100. Height rises east: h(x) = 0.1·wx meters.
//Sea at 12 m → waterline at wx = 120 (texel x = 29.5-ish).
const N = 64, SP = 4, VSCALE = 100, SEA_M = 12, SLOPE = 0.1;
const surf = new Float32Array(N * N);
for(let j = 0; j < N; j++){
  for(let i = 0; i < N; i++) surf[j * N + i] = (SLOPE * (i + 0.5) * SP) / VSCALE;
}
const geom = { width: N, height: N, spacingWorld: SP, vScale: VSCALE, seaLevelN: SEA_M / VSCALE };
const at = (out, wx) => out[32 * N + Math.round(wx / SP - 0.5)];

//--- water: depth band 5..100 m, feather 2 ------------------------------------------
{
  const spec = L.normalizeMask({ type: 'water', min: 5, max: 100, feather: 2 });
  const out = L.LayerMask.compute(spec, surf, geom);
  //depth(wx) = 12 − 0.1·wx → 8 m deep at wx=40 (in band), 3 m at wx=90 (below min), dry at wx=200.
  check(at(out, 40) > 0.99, 'water: in the depth band', at(out, 40).toFixed(3));
  check(at(out, 90) === 0, 'water: shallower than min depth → 0', String(at(out, 90)));
  check(at(out, 200) === 0, 'water: dry land → 0', String(at(out, 200)));
  //No sea level → all zeros.
  const none = L.LayerMask.compute(spec, surf, { width: N, height: N, spacingWorld: SP, vScale: VSCALE });
  check(none[32 * N + 10] === 0, 'water: no sea level → masked out');
}

//--- shoreline: inland 30 m / offshore 50 m, feather 10 ------------------------------
{
  const spec = L.normalizeMask({ type: 'shoreline', min: 30, max: 50, feather: 10 });
  const out = L.LayerMask.compute(spec, surf, geom);
  //True horizontal distance from the waterline (wx=120): d = wx − 120.
  check(at(out, 124) > 0.99, 'shoreline: just inland of the waterline', at(out, 124).toFixed(3));
  check(at(out, 100) > 0.99, 'shoreline: offshore inside the reach', at(out, 100).toFixed(3));
  check(at(out, 160) === 0, 'shoreline: past the inland reach → 0', String(at(out, 160)));
  check(at(out, 40) === 0, 'shoreline: past the offshore reach → 0', String(at(out, 40)));
  //weightAtPoint parity on the same ramp (world heights in meters).
  const gh = (x, z) => SLOPE * x;
  const opts = { vr0: 0, vRange: VSCALE, epsilon: 2, seaLevelM: SEA_M };
  const wOn = L.LayerMask.weightAtPoint(spec, gh, 124, 128, opts);
  const wOff = L.LayerMask.weightAtPoint(spec, gh, 160, 128, opts);
  check(wOn > 0.99 && wOff === 0, 'shoreline: weightAtPoint mirrors the grid', `${wOn.toFixed(3)} / ${wOff}`);
  check(L.LayerMask.weightAtPoint(spec, gh, 124, 128, { vr0: 0, vRange: VSCALE, epsilon: 2 }) === 0,
    'shoreline: weightAtPoint without sea level → 0');
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
