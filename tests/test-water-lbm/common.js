//common.js — loader for the LBM reference (pure compute, bare ALand namespace).
const fs = require('fs');
const path = require('path');
function loadLBM(){
  const ALand = {};
  new Function('ALand', fs.readFileSync(path.resolve(__dirname, '../../src/js/runtime/terrain/WaterLBMReference.js'), 'utf8'))(ALand);
  return ALand.runtime.terrain.WaterLBMReference;
}
let failures = 0;
function check(name, ok, detail){
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  (' + detail + ')' : ''));
  if(!ok) failures++;
}
function done(){ if(failures){ console.log(failures + ' failed'); process.exit(1); } }
module.exports = { loadLBM, check, done };
