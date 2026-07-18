//common.js — shared harness for the navmesh Node checks: bare-namespace module loader
//(the water/erosion convention) + synthetic grids shaped to exercise the movement laws
//(ramps at known angles, a bog, a moat). Everything under test is pure compute.
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

//Load a list of repo-relative ALand modules under one shared bare namespace.
//VERSION normally comes from ALand.js, which demands A-Frame — seed it here instead.
function loadALand(files){
  const ALand = { VERSION: '0.1.0' };
  files.forEach(f =>
    new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand));
  return ALand;
}

//A plane tilted to an exact slope angle (deg): height rises along +x at tan(angle).
//Returned normalized-to-verticalRange so callers control world scale explicitly.
function ramp(n, angleDeg, cellM, verticalRangeM){
  const g = new Float32Array(n * n);
  const rise = Math.tan(angleDeg * Math.PI / 180) * cellM;
  for(let y = 0; y < n; y++)
    for(let x = 0; x < n; x++)
      g[y * n + x] = (x * rise) / verticalRangeM;
  return g;
}

function flat(n, h){ const g = new Float32Array(n * n); g.fill(h || 0); return g; }

let pass = 0, fail = 0;
function assert(cond, msg){
  if(cond){ pass++; }
  else { fail++; console.error('  ✗ ' + msg); }
}
function near(a, b, eps, msg){
  assert(Math.abs(a - b) <= (eps != null ? eps : 1e-6),
    msg + ' (got ' + a + ', want ' + b + ' ±' + eps + ')');
}
function finish(name){
  console.log((fail ? '✗ ' : '✓ ') + name + ': ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
}

module.exports = { loadALand, ramp, flat, assert, near, finish };
