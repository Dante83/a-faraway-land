//insolation-worker — off-main-thread solar sampling for the insolation bake.
//
//Mirrors erosion-worker.js: a bare Web Worker that importScripts pure engine code and
//streams results back. Here the "engine" is the vendored A-Starry-Sky WASM state-engine
//plus the pure SunPosition.js wrapper. We pre-define self.Module BEFORE importScripts so
//the Emscripten glue (whose first line is `var Module = typeof Module!=='undefined' ? ...`)
//adopts our locateFile and onRuntimeInitialized instead of making a fresh one — the same
//trick the Node harness uses with a function parameter.
//
//PHASE 1 (now): prove the WASM loads in-browser and answer `sun-track` — the sampled Sun
//(altitude, azimuth) over a date range. This is the reusable primitive the bake is built
//on (and a cheap way to browser-verify the port).
//PHASE 2/3 (next): add a `bake` command that, per location, builds a horizon map from the
//heightfield, accumulates max(0,N·sun)·airmass·visibility over the year, and fits a
//per-texel annual DFT. The sun sampling below is exactly the inner loop it will drive.

self.ALand = {};

//Must be set before the glue runs so it can find the .wasm and tell us when it's ready.
var _readyResolve;
var _ready = new Promise(function(res){ _readyResolve = res; });
self.Module = {
  locateFile: function(file){ return '/src/js/runtime/terrain/astro/' + file; },
  onRuntimeInitialized: function(){ _readyResolve(self.Module); }
};

importScripts('/src/js/runtime/terrain/astro/state-engine.js');
importScripts('/src/js/runtime/terrain/astro/SunPosition.js');
importScripts('/src/js/runtime/terrain/HorizonBake.js');
importScripts('/src/js/runtime/terrain/InsolationBake.js');
importScripts('/src/js/runtime/terrain/HorizonShadow.js');

var astro = self.ALand.runtime.terrain.astro;
var terrain = self.ALand.runtime.terrain;
var RAD2DEG = 180 / Math.PI;

//Sample the Sun across [startISO, endISO] every stepMinutes for one observer. Returns a
//packed Float32Array [altRad, azRad, ...] plus the count, so it transfers zero-copy.
function sampleSunTrack(d){
  var sampler = astro.createSampler(self.Module, d.lat, d.lon);
  var start = new Date(d.startISO).getTime();
  var end = new Date(d.endISO).getTime();
  var step = (d.stepMinutes || 30) * 60000;
  var count = Math.max(0, Math.floor((end - start) / step) + 1);
  var track = new Float32Array(count * 2);
  for(var i = 0; i < count; i++){
    var s = sampler.sample(new Date(start + i * step));
    track[i * 2] = s.altitude;
    track[i * 2 + 1] = s.azimuth;
    if(d.progressEvery && (i % d.progressEvery === 0)){
      self.postMessage({ type: 'progress', frac: count ? i / count : 1, phase: 'sun' });
    }
  }
  sampler.dispose();
  return { track: track, count: count };
}

//Tiny deterministic PRNG (mulberry32) so a jittered bake is reproducible — same seed + inputs
//→ identical field. (Seed defaults to 1337, honouring the house style.)
function mulberry32(a){
  return function(){
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

//Build the sun track for a GAUSSIAN-WEIGHTED window of days centred on `centerISO`. Two anti-
//aliasing measures kill the "time ripples" (the concentric shadow bands you get when every day
//is sampled at the SAME clock times, so the discrete sun positions line up across days):
//  • TEMPORAL JITTER — each within-day sample lands at a random offset inside its step interval
//    (stratified), and the jitter differs every day, so the discrete shadow edges smear into a
//    smooth gradient instead of stacking into rings. Lets a coarse step look like a fine one.
//  • DAY BUDGET — for a wide window (big σ, up to a full year) sampling every day explodes; we
//    instead draw at most `maxDays` day-offsets, stratified + jittered across ±2σ and Gaussian-
//    weighted (a Monte-Carlo estimate of the seasonal average). Small windows still take every day.
//Per-day weights are normalised to Σ=1, so accumulated minutes read as the window's EXPECTED
//daily daylight length ("expected minutes of sun on a day around here").
function buildGaussianTrack(d){
  var sampler = astro.createSampler(self.Module, d.lat, d.lon);
  var stepMin = d.stepMinutes || 30, stepMs = stepMin * 60000;
  var perDay = Math.max(1, Math.floor(1440 / stepMin));         //0..24h sample slots per day.
  var sigma = Math.max(1e-6, d.spreadDays || 0);
  var half = Math.max(0, Math.round(sigma * 2));                //cover ±2σ days.
  var maxDays = Math.max(1, (d.maxDays | 0) || 31);             //day-sample budget.
  var centerNoon = new Date(d.centerISO + 'T12:00:00Z').getTime();
  var rng = mulberry32((d.seed | 0) || 1337);

  //Day offsets + Gaussian weights (normalised Σ=1). Narrow window → every day; wide → a
  //stratified+jittered Monte-Carlo subset capped at maxDays.
  var offs = [], wsum = 0, off, wg;
  if(2 * half + 1 <= maxDays){
    for(off = -half; off <= half; off++){
      wg = (sigma > 1e-6) ? Math.exp(-0.5 * (off / sigma) * (off / sigma)) : (off === 0 ? 1 : 0);
      offs.push({ off: off, w: wg }); wsum += wg;
    }
  } else {
    for(var k = 0; k < maxDays; k++){
      off = -half + ((k + rng()) / maxDays) * (2 * half);       //stratified across the window
      wg = Math.exp(-0.5 * (off / sigma) * (off / sigma));
      offs.push({ off: off, w: wg }); wsum += wg;
    }
  }
  for(var z = 0; z < offs.length; z++) offs[z].w /= (wsum || 1);

  var total = offs.length * perDay;
  var track = new Float32Array(total * 2), weights = new Float32Array(total), n = 0;
  for(var di = 0; di < offs.length; di++){
    var dayStart = centerNoon + offs[di].off * 86400000 - 12 * 3600000;   //00:00 of that day.
    for(var sidx = 0; sidx < perDay; sidx++){
      var smp = sampler.sample(new Date(dayStart + (sidx + rng()) * stepMs));  //jitter within the slot
      track[n * 2] = smp.altitude; track[n * 2 + 1] = smp.azimuth; weights[n] = offs[di].w; n++;
    }
    if(di % 4 === 0 || di === offs.length - 1)
      self.postMessage({ type: 'progress', frac: 0.05 * ((di + 1) / offs.length), phase: 'sun' });
  }
  sampler.dispose();
  return { track: track, weights: weights, count: n, stepMinutes: stepMin, days: offs.length };
}

//Insolation bake: Gaussian-weighted multi-day sun track → horizon map (cast shadows) →
//per-texel minutes of direct sun. Progress staged sun(5%)→horizon(55%)→accumulate(40%). The
//grid is transferred in (we don't return it).
function bakeInsolation(d){
  self.postMessage({ type: 'progress', frac: 0, phase: 'sun' });
  var sun = buildGaussianTrack(d);

  var hz = terrain.HorizonBake.run({
    grid: d.grid, w: d.w, h: d.h, geom: d.geom, params: d.horizonParams || null,
    onProgress: function(frac){ self.postMessage({ type: 'progress', frac: 0.05 + 0.55 * frac, phase: 'horizon' }); }
  });

  var res = terrain.InsolationBake.run({
    grid: d.grid, w: d.w, h: d.h, geom: d.geom,
    sunTrack: sun.track, sunCount: sun.count, sampleWeights: sun.weights, stepMinutes: sun.stepMinutes,
    horizon: hz, params: d.params || null,
    onProgress: function(frac){ self.postMessage({ type: 'progress', frac: 0.6 + 0.4 * frac, phase: 'insolation' }); }
  });

  //Quick field stats so a console glance can sanity the result without the full buffer.
  var f = res.insolation, mn = Infinity, mx = -Infinity, s = 0;
  for(var i = 0; i < f.length; i++){ var v = f[i]; if(v < mn) mn = v; if(v > mx) mx = v; s += v; }
  self.postMessage(
    { type: 'done', cmd: 'bake', insolation: f, w: res.w, h: res.h,
      sunSamples: res.samples, days: sun.days, refMinutes: res.refMinutes, metric: res.metric,
      min: mn, max: mx, mean: s / f.length },
    [f.buffer]
  );
}

//Sun-shadow bake: the SAME horizon march the insolation bake already runs, but kept
//instead of consumed. Insolation collapses the skyline into "minutes of sun per year";
//here we hand the raw skyline to the GPU, so the terrain can answer "am I in shadow"
//for any sun position at all — every hour of every day, with no further baking. No
//astronomy is involved and no sun is sampled: the map is a property of the LAND.
function bakeHorizon(d){
  var hz = terrain.HorizonBake.run({
    grid: d.grid, w: d.w, h: d.h, geom: d.geom, params: d.horizonParams || null,
    onProgress: function(frac){ self.postMessage({ type: 'progress', frac: frac * 0.95, phase: 'horizon' }); }
  });
  var atlas = terrain.HorizonShadow.buildAtlas(hz);
  self.postMessage({ type: 'progress', frac: 1, phase: 'horizon' });
  self.postMessage(
    { type: 'done', cmd: 'horizon', data: atlas.data, texW: atlas.texW, texH: atlas.texH,
      cols: atlas.cols, rows: atlas.rows, K: atlas.K, w: atlas.w, h: atlas.h },
    [atlas.data.buffer]
  );
}

self.onmessage = function(e){
  var d = e.data || {};
  _ready.then(function(){
    try {
      if(d.cmd === 'horizon'){
        bakeHorizon(d);
        return;
      }
      if(d.cmd === 'sun-track'){
        var r = sampleSunTrack(d);
        self.postMessage(
          { type: 'done', cmd: 'sun-track', track: r.track, count: r.count,
            //Echo a couple of human-checkable samples so a console glance can sanity it.
            firstAltDeg: r.count ? r.track[0] * RAD2DEG : null,
            firstAzDeg:  r.count ? r.track[1] * RAD2DEG : null },
          [r.track.buffer]
        );
        return;
      }
      if(d.cmd === 'bake'){
        bakeInsolation(d);
        return;
      }
      self.postMessage({ type: 'error', message: 'insolation-worker: unknown cmd "' + d.cmd + '"' });
    } catch(err){
      self.postMessage({ type: 'error', message: (err && err.message) || String(err) });
    }
  });
};
