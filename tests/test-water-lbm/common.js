//common.js — loader for the LBM reference (pure compute, bare ALand namespace).
const fs = require('fs');
const path = require('path');
//SOLVER=fv (default, the chosen core) or SOLVER=lbm. Both references share one API, so every
//check here grades physics, not the method.
function loadLBM(){
  const which = (process.env.SOLVER || 'fv').toLowerCase();
  const file = which === 'lbm' ? 'WaterLBMReference.js' : 'WaterFVReference.js';
  const ALand = {};
  new Function('ALand', fs.readFileSync(path.resolve(__dirname, '../../src/js/runtime/terrain/' + file), 'utf8'))(ALand);
  return which === 'lbm' ? ALand.runtime.terrain.WaterLBMReference : ALand.runtime.terrain.WaterFVReference;
}
let failures = 0;
function check(name, ok, detail){
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  (' + detail + ')' : ''));
  if(!ok) failures++;
}
function done(){ if(failures){ console.log(failures + ' failed'); process.exit(1); } }
module.exports = { loadLBM, check, done };
