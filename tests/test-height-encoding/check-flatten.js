//check-flatten.js — Flatten's target + direction (2026-10-06).
//
//The old "Target Level" slider was 0..255 mapped onto the whole encoding envelope (32 ≈ 327 m
//on a −200..4000 m world) and silently switched Flatten from "average" to "absolute" the first
//time it was touched. Now: Target = Average | Height (METRES), Direction = both | lower | raise.
//
//Checks on a ramp from ~0 m to ~100 m:
//  1. Height target is in METRES and lands there (whatever the encoding envelope).
//  2. 'lower' only cuts: ground above the target comes down, ground below is untouched.
//  3. 'raise' only fills: the mirror image.
//  4. Legacy ops (params.level in stored units) still replay to the same height.
const C = require('./common');
const ALand = C.loadRuntime();
const T = ALand.runtime.tools;

const RAMP = (enc) => (wx) => ((wx / 256) * 100 - enc[0]) / (enc[1] - enc[0]);   //0 m at x=0 → 100 m at x=256
function dab(bounds, params, x, opts){
  const w = C.makeWorld(ALand, bounds, RAMP(bounds.heightEncoding));
  const before = w.director.getHeightAt(x, 128);
  for(let i = 0; i < 8; i++){
    w.engine.applyStroke(Object.assign({ tool: T.registry.get('flatten'), field: w.field,
      worldX: 128, worldZ: 128, radius: 120, strength: 1, hardness: 1, params }, opts || {}));
  }
  return { before, after: w.director.getHeightAt(x, 128) };
}

for(const enc of [[-200, 4000], [0, 300]]){
  const bounds = { size: [256, 256], heightEncoding: enc };
  const both = dab(bounds, { mode: 'height', levelM: 40, direction: 'both' }, 100);
  C.check(Math.abs(both.after - 40) < 0.05, `envelope [${enc}]: Height 40 m lands at 40 m`, `${both.after.toFixed(3)} m (was ${both.before.toFixed(1)} m)`);

  const hi = dab(bounds, { mode: 'height', levelM: 40, direction: 'lower' }, 180);   //starts ~70 m
  const lo = dab(bounds, { mode: 'height', levelM: 40, direction: 'lower' }, 60);    //starts ~23 m
  C.check(Math.abs(hi.after - 40) < 0.05 && Math.abs(lo.after - lo.before) < 1e-3,
    `envelope [${enc}]: 'lower only' shaves above, leaves below`, `above ${hi.before.toFixed(1)}→${hi.after.toFixed(2)} m, below ${lo.before.toFixed(1)}→${lo.after.toFixed(2)} m`);

  const hi2 = dab(bounds, { mode: 'height', levelM: 40, direction: 'raise' }, 180);
  const lo2 = dab(bounds, { mode: 'height', levelM: 40, direction: 'raise' }, 60);
  C.check(Math.abs(lo2.after - 40) < 0.05 && Math.abs(hi2.after - hi2.before) < 1e-3,
    `envelope [${enc}]: 'raise only' fills below, leaves above`, `below ${lo2.before.toFixed(1)}→${lo2.after.toFixed(2)} m, above ${hi2.before.toFixed(1)}→${hi2.after.toFixed(2)} m`);
}

//Legacy: params.level in STORED units (old slider value / 255) still targets that stored height.
{
  const enc = [-200, 4000], bounds = { size: [256, 256], heightEncoding: enc };
  const level = 32 / 255, metres = enc[0] + level * (enc[1] - enc[0]);
  const r = dab(bounds, { level }, 100);
  C.check(Math.abs(r.after - metres) < 0.1, 'legacy params.level replays to the same height', `${r.after.toFixed(2)} m vs ${metres.toFixed(2)} m`);
}
C.finish();
