//test-e2e.js — full insolation pipeline with the REAL WASM sun engine, exactly as the
//worker runs it: sample a true summer-solstice day at 45°N, build the horizon map over a
//synthetic mountain, accumulate shadow-aware exposure. Asserts the physically-expected
//macro behaviour (a northern-hemisphere summer sun favours south-facing ground).
const path = require('path');
const { loadStateEngine } = require('./load-engine');

global.ALand = {};
require(path.resolve(__dirname, '../../src/js/runtime/terrain/astro/SunPosition.js'));
require(path.resolve(__dirname, '../../src/js/runtime/terrain/HorizonBake.js'));
require(path.resolve(__dirname, '../../src/js/runtime/terrain/InsolationBake.js'));
const astro = global.ALand.runtime.terrain.astro;
const T = global.ALand.runtime.terrain;

function sunTrack(Module, lat, lon, startISO, endISO, stepMin){
  const sampler = astro.createSampler(Module, lat, lon);
  const start = new Date(startISO).getTime(), end = new Date(endISO).getTime(), step = stepMin * 60000;
  const count = Math.floor((end - start) / step) + 1;
  const track = new Float32Array(count * 2);
  for(let i = 0; i < count; i++){ const s = sampler.sample(new Date(start + i * step)); track[i*2] = s.altitude; track[i*2+1] = s.azimuth; }
  sampler.dispose();
  return { track, count };
}

loadStateEngine().then(function(Module){
  const w = 64, h = 64, geom = { spacingWorld: 4, vScale: 120 };
  //A central cone mountain.
  const grid = new Float32Array(w * h);
  const cx = (w - 1) / 2, cy = (h - 1) / 2, R = w * 0.45;
  for(let y = 0; y < h; y++) for(let x = 0; x < w; x++){
    const d = Math.hypot(x - cx, y - cy);
    grid[y * w + x] = Math.max(0, 1 - d / R) * 0.8;
  }

  //Equinox, not solstice, for the DIRECTIONAL check: at 45°N the equinox sun rises due
  //east, sets due west and transits due south (~45° alt), giving an unambiguous south bias.
  //(A summer-solstice sun is so high and rises so far north-of-east that the N/S asymmetry
  //is genuinely small — correct physics, just a weak test signal.)
  const lat = 45, lon = 0;
  const sun = sunTrack(Module, lat, lon, '2024-03-20T00:00:00Z', '2024-03-20T23:59:59Z', 20);
  let day = 0; for(let i = 0; i < sun.count; i++) if(sun.track[i*2] > 0) day++;

  const hz = T.HorizonBake.run({ grid, w, h, geom, params: { azimuths: 24 } });
  const res = T.InsolationBake.run({ grid, w, h, geom, sunTrack: sun.track, sunCount: sun.count, horizon: hz });
  const f = res.insolation;

  // South half (+y = North, so south = low y) vs north half, over the cone's flanks.
  let sS = 0, nS = 0, sC = 0, nC = 0, mn = Infinity, mx = -Infinity;
  for(let y = 0; y < h; y++) for(let x = 0; x < w; x++){
    const v = f[y * w + x]; if(v < mn) mn = v; if(v > mx) mx = v;
    if(y < cy - 4){ sS += v; sC++; } else if(y > cy + 4){ nS += v; nC++; }
  }
  const southMean = sS / sC, northMean = nS / nC;

  let fails = 0;
  const check = (name, cond, detail) => { console.log((cond?'  PASS  ':'  FAIL  ') + name + (detail?'   '+detail:'')); if(!cond) fails++; };
  const fieldMean = f.reduce((a, b) => a + b, 0) / f.length;
  console.log('daylight samples: ' + day + '/' + sun.count + '   field min=' + mn.toFixed(3) + ' max=' + mx.toFixed(3) + ' mean=' + fieldMean.toFixed(3));
  check('field stays within [0,1]', mn >= 0 && mx <= 1.0001, '(min='+mn.toFixed(3)+' max='+mx.toFixed(3)+')');
  check('real shadow/orientation variation exists', (mx - mn) > 0.1, '(range='+(mx-mn).toFixed(3)+')');
  check('45°N equinox: south flank > north flank', southMean > northMean * 1.15, '(south='+southMean.toFixed(3)+' north='+northMean.toFixed(3)+')');

  console.log(fails === 0 ? '\nALL PASS' : '\n' + fails + ' FAILED');
  process.exit(fails === 0 ? 0 : 1);
}).catch(function(err){ console.error(err && err.stack || err); process.exit(1); });
