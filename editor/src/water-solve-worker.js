//water-solve-worker — runs the WaterSolve engine off the main thread.
//
//The solve (priority-flood + D8 + Manning over the native LOD-0 grid) is seconds of
//pure JS at 4096² — enough to freeze the editor and starve the progress bar, so it
//rides a classic Web Worker exactly like the erosion bake. WaterSolve.js is pure
//(no DOM/Three/director), so a stubbed ALand namespace + importScripts is all it needs.
//
//Protocol:
//  main → worker : { cmd:'solve', grid, w, h, geom, intents, params }   (grid transferred)
//  worker → main : { type:'progress', frac, phase }
//  worker → main : { type:'done', level, depth, velX, velZ, energy, waterType,
//                    discharge, oceanDry, bodies, waterfalls, stats, w, h } (fields transferred)
//  worker → main : { type:'error', message }
//The solve's per-cell water-type field ships as `waterType`, NOT `type` — a duplicate
//`type` key would silently overwrite the message discriminator and the main thread
//would drop the done message (the "Solving… 100% forever" bug).

self.ALand = {};
importScripts('/src/js/runtime/terrain/WaterSolve.js');

self.onmessage = function(e){
  var d = e.data || {};
  if(d.cmd !== 'solve') return;
  try {
    var Solve = self.ALand.runtime.terrain.WaterSolve;
    var res = Solve.run({
      grid: d.grid, w: d.w, h: d.h, geom: d.geom, intents: d.intents, params: d.params,
      onProgress: function(frac, phase){ self.postMessage({ type: 'progress', frac: frac, phase: phase }); }
    });
    var transfers = [res.level.buffer, res.depth.buffer, res.velX.buffer, res.velZ.buffer,
                     res.energy.buffer, res.type.buffer, res.discharge.buffer];
    if(res.oceanDry) transfers.push(res.oceanDry.buffer);
    self.postMessage({
      type: 'done',
      level: res.level, depth: res.depth, velX: res.velX, velZ: res.velZ,
      energy: res.energy, waterType: res.type, discharge: res.discharge,
      oceanDry: res.oceanDry || null,
      bodies: res.bodies, waterfalls: res.waterfalls, stats: res.stats, w: res.w, h: res.h
    }, transfers);
  } catch(err){
    self.postMessage({ type: 'error', message: (err && err.message) || String(err) });
  }
};
