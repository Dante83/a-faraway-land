//test-bakes.js — sanity-check HorizonBake + InsolationBake on synthetic terrain, with NO
//WASM needed (sun tracks are constructed by hand). Verifies the two physical behaviours
//that justify the whole bake: (1) terrain casts shadows, and (2) surface orientation
//modulates exposure. Pure-Node, exits non-zero on any failed assertion.
global.ALand = {};
require('../../src/js/runtime/terrain/HorizonBake.js');
require('../../src/js/runtime/terrain/InsolationBake.js');
var T = global.ALand.runtime.terrain;

var DEG = Math.PI / 180;
var fails = 0;
function check(name, cond, detail){
  console.log((cond ? '  PASS  ' : '  FAIL  ') + name + (detail ? '   ' + detail : ''));
  if(!cond) fails++;
}
//Mean of a field over an interior column (skip edges where the stencil clamps).
function colMean(field, w, h, x){
  var s = 0, c = 0;
  for(var y = 2; y < h - 2; y++){ s += field[y * w + x]; c++; }
  return s / c;
}
function fieldStats(f){
  var mn = Infinity, mx = -Infinity, s = 0;
  for(var i = 0; i < f.length; i++){ var v = f[i]; if(v < mn) mn = v; if(v > mx) mx = v; s += v; }
  return { min: mn, max: mx, mean: s / f.length };
}

var w = 48, h = 48, geom = { spacingWorld: 1, vScale: 20 };

//--- Test A: flat ground → perfectly uniform field --------------------------------------
(function(){
  var grid = new Float32Array(w * h); for(var i = 0; i < grid.length; i++) grid[i] = 0.5;
  //A small southern arc.
  var track = new Float32Array([30 * DEG, 180 * DEG, 50 * DEG, 180 * DEG, 30 * DEG, 150 * DEG]);
  var hz = T.HorizonBake.run({ grid: grid, w: w, h: h, geom: geom, params: { azimuths: 16 } });
  var r = T.InsolationBake.run({ grid: grid, w: w, h: h, geom: geom, sunTrack: track, sunCount: 3, horizon: hz });
  var st = fieldStats(r.insolation);
  check('flat ground is uniform', (st.max - st.min) < 1e-5, '(max-min=' + (st.max - st.min).toExponential(2) + ', mean=' + st.mean.toFixed(3) + ')');
})();

//--- Test B: a tall N–S wall casts a shadow to its west under a low eastern sun ----------
(function(){
  var grid = new Float32Array(w * h);
  var cx = 24;
  for(var y = 0; y < h; y++) grid[y * w + cx] = 0.9;   //one tall column = a wall.
  //Low sun in the east (azimuth 90°).
  var track = new Float32Array([18 * DEG, 90 * DEG]);
  var hz = T.HorizonBake.run({ grid: grid, w: w, h: h, geom: geom, params: { azimuths: 16 } });
  var lit  = T.InsolationBake.run({ grid: grid, w: w, h: h, geom: geom, sunTrack: track, sunCount: 1, horizon: null }); //no occlusion
  var shad = T.InsolationBake.run({ grid: grid, w: w, h: h, geom: geom, sunTrack: track, sunCount: 1, horizon: hz });   //with occlusion

  var westNo = colMean(lit.insolation, w, h, cx - 4),  eastNo = colMean(lit.insolation, w, h, cx + 4);
  var westHz = colMean(shad.insolation, w, h, cx - 4), eastHz = colMean(shad.insolation, w, h, cx + 4);

  //Without occlusion the flat ground each side of the wall is symmetric.
  check('no-horizon: west ≈ east (flat, symmetric)', Math.abs(westNo - eastNo) < 1e-3,
        '(west=' + westNo.toFixed(3) + ' east=' + eastNo.toFixed(3) + ')');
  //With occlusion the wall shadows its western side: west much darker, east ~unchanged.
  check('horizon: wall shadows its west side', westHz < eastHz * 0.5,
        '(west=' + westHz.toFixed(3) + ' east=' + eastHz.toFixed(3) + ')');
  check('horizon: east side stays lit', Math.abs(eastHz - eastNo) < 1e-3,
        '(eastHz=' + eastHz.toFixed(3) + ' eastNo=' + eastNo.toFixed(3) + ')');
})();

//--- Test C: a STEEP south-facing slope gets sun minutes; a steep north-facing one gets none.
// The metric is DURATION (minutes the sun is above the surface plane), not intensity — so the
// slopes must be steep enough that the southern sun sits BEHIND the north face (N·sun<0).
(function(){
  var geomC = { spacingWorld: 1, vScale: 80 };           //0.8 rise over 47 cells ≈ 54° slope
  var south = new Float32Array(w * h), north = new Float32Array(w * h);
  for(var y = 0; y < h; y++) for(var x = 0; x < w; x++){
    south[y * w + x] = 0.1 + 0.8 * (y / (h - 1));        //north-high → south-facing
    north[y * w + x] = 0.1 + 0.8 * (1 - y / (h - 1));    //north-low  → north-facing
  }
  var track = new Float32Array([40 * DEG, 180 * DEG]);   //sun in the south, 40° up
  var hzS = T.HorizonBake.run({ grid: south, w: w, h: h, geom: geomC, params: { azimuths: 16 } });
  var hzN = T.HorizonBake.run({ grid: north, w: w, h: h, geom: geomC, params: { azimuths: 16 } });
  var rs = T.InsolationBake.run({ grid: south, w: w, h: h, geom: geomC, sunTrack: track, sunCount: 1, horizon: hzS });
  var rn = T.InsolationBake.run({ grid: north, w: w, h: h, geom: geomC, sunTrack: track, sunCount: 1, horizon: hzN });
  var ms = fieldStats(rs.insolation).mean, mn = fieldStats(rn.insolation).mean;
  check('steep south face is sunlit, steep north face is not (southern sun)', ms > 0.8 && mn < 0.2,
        '(south=' + ms.toFixed(3) + ' north=' + mn.toFixed(3) + ')');
})();

//--- Test D: minutes metric + per-sample day weights — refMinutes accounting + half-shadow.
(function(){
  var grid = new Float32Array(w * h); for(var i = 0; i < grid.length; i++) grid[i] = 0.5;
  //4 daylight samples; per-sample day weights sum to 1, so refMinutes = stepMinutes·Σw = 30.
  var track = new Float32Array([30 * DEG, 90 * DEG, 30 * DEG, 180 * DEG, 30 * DEG, 270 * DEG, 60 * DEG, 180 * DEG]);
  var weights = new Float32Array([0.25, 0.25, 0.25, 0.25]);
  var hz = T.HorizonBake.run({ grid: grid, w: w, h: h, geom: geom, params: { azimuths: 16 } });
  var r = T.InsolationBake.run({ grid: grid, w: w, h: h, geom: geom, sunTrack: track, sunCount: 4,
                                 sampleWeights: weights, stepMinutes: 30, horizon: hz });
  var st = fieldStats(r.insolation);
  check('minutes: refMinutes = stepMinutes·Σweights', Math.abs(r.refMinutes - 30) < 1e-4, '(refMinutes=' + r.refMinutes.toFixed(2) + ')');
  check('minutes: flat unobstructed ground = full daylight (1.0)', Math.abs(st.max - 1) < 1e-5 && Math.abs(st.min - 1) < 1e-5,
        '(min=' + st.min.toFixed(3) + ' max=' + st.max.toFixed(3) + '  → ' + Math.round(st.mean * r.refMinutes) + ' min)');
})();

console.log(fails === 0 ? '\nALL PASS' : '\n' + fails + ' FAILED');
process.exit(fails === 0 ? 0 : 1);
