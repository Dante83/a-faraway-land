//common.js — shared harness for the mask checks.
//
//Masks are pure op-log math over typed arrays, so everything here runs in plain Node over the
//REAL runtime files (MaskRaster, MaskLibrary, the compositors), loaded under a bare ALand
//namespace with the texture-coverage suite's THREE stub.

const fs = require('fs');
const path = require('path');
const TCH = require('../test-texture-coverage/common.js');

const ROOT = TCH.ROOT;

const EXTRA = [
  'src/js/runtime/layers/Operation.js',
  'src/js/runtime/layers/OpLog.js',
  'src/js/runtime/layers/Layer.js',
  'src/js/runtime/layers/LayerStack.js',
  'src/js/runtime/layers/MaskRaster.js',
  'src/js/runtime/layers/MaskLibrary.js'
];

function loadALand(extra){
  const ALand = TCH.loadALand();
  for(const f of EXTRA.concat(extra || [])){
    const p = path.join(ROOT, f);
    if(!fs.existsSync(p)) continue;          //phases land one file at a time
    new Function('ALand', 'THREE', 'console', fs.readFileSync(p, 'utf8'))(ALand, TCH.THREE_STUB, console);
  }
  return ALand;
}

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function near(a, b, eps, msg){ ok(Math.abs(a - b) <= eps, msg + ' (got ' + a + ', want ' + b + ')'); }
function sameBytes(a, b, msg){
  let bad = -1;
  if(a.length !== b.length) bad = -2;
  else for(let i = 0; i < a.length; i++) if(a[i] !== b[i] && !(a[i] !== a[i] && b[i] !== b[i])){ bad = i; break; }
  ok(bad === -1, msg + (bad >= 0 ? ' (first diff @' + bad + ': ' + a[bad] + ' vs ' + b[bad] + ')' : bad === -2 ? ' (length)' : ''));
}
function done(name){
  console.log((fail ? 'FAIL ' : 'ok   ') + name + ': ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
}

//A grid asset shaped like the editor's B._bakeAssets entries.
function gridAsset(w, h, spanX, spanZ, fn){
  const d = new Float32Array(w * h);
  for(let j = 0; j < h; j++) for(let i = 0; i < w; i++) d[j * w + i] = fn(i, j);
  return { delta: d, w, h, originX: 0, originZ: 0, spanX, spanZ };
}

module.exports = { ROOT, THREE_STUB: TCH.THREE_STUB, loadALand, ok, near, sameBytes, done, gridAsset };
