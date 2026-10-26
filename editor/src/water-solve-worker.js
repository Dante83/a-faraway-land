//water-solve-worker — runs the WaterSolve engine off the main thread.
//
//The solve (priority-flood + D8 + Manning over the native LOD-0 grid) is seconds of
//pure JS at 4096² — enough to freeze the editor and starve the progress bar, so it
//rides a classic Web Worker exactly like the erosion bake. WaterSolve.js is pure
//(no DOM/Three/director), so a stubbed ALand namespace + importScripts is all it needs.
//
//Protocol:
//  main → worker : { cmd:'solve', grid, w, h, geom, intents, params, carve }   (grid transferred)
//                  fallSites (optional): the carved fall sites of the ground as sampled (the
//                  Channels layer's), so the solve stamps their water (carve: false only).
//                  spillForks (optional): that layer's spill forks, replayed the same way; a
//                  solve without a carve never finds forks of its own (carve: false only), unless
//                  findForks: the carve loop's first round, on the ground it is about to carve.
//                  carve: true → solve, WaterSolve.carveChannels, then solve AGAIN on the
//                  carved ground; the done message then also carries `carveDelta` and the
//                  carve's `fallSites` and `spillForks` (plain objects, grid coordinates).
//                  routing: true → the done message also carries D8's `down`, `order` and
//                  `body` (WaterCarveLoop recarves from them and measures spill against bodies).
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
    var span = d.carve ? 0.5 : 1;
    var res = Solve.run({
      grid: d.grid, w: d.w, h: d.h, geom: d.geom, intents: d.intents, params: d.params,
      fallSites: d.carve ? null : d.fallSites,           //carved ground as exported: its sites
      spillForks: (d.carve || d.findForks) ? undefined : (d.spillForks || []),   //...and its forks (none without a carve)
      onProgress: function(frac, phase){ self.postMessage({ type: 'progress', frac: frac * span, phase: phase }); }
    });
    var carveDelta = null, carveStats = null, fallSites = null, spillForks = d.carve ? null : (d.spillForks || []);
    if(d.carve){
      self.postMessage({ type: 'progress', frac: 0.5, phase: 'carving' });
      var c = Solve.carveChannels({ grid: d.grid, w: d.w, h: d.h, geom: d.geom, params: d.params, solve: res });
      carveDelta = c.delta; carveStats = c.stats; fallSites = c.fallSites || []; spillForks = c.spillForks || [];
      var carved = new Float32Array(d.grid.length);
      for(var i = 0; i < carved.length; i++){
        var v = d.grid[i] + carveDelta[i];
        carved[i] = v < 0 ? 0 : (v > 1 ? 1 : v);   //the terrain fold clamps the same way
      }
      res = Solve.run({
        grid: carved, w: d.w, h: d.h, geom: d.geom, intents: d.intents, params: d.params, fallSites: fallSites, spillForks: spillForks,
        onProgress: function(frac, phase){ self.postMessage({ type: 'progress', frac: 0.5 + 0.5 * frac, phase: phase }); }
      });
    }
    //The bed the solve actually ran on: `d.grid` was transferred in and neutered on the main
    //side, and a carve replaced it here, so the shallow-water pass cannot reconstruct it.
    var solvedBed = carveDelta ? carved : d.grid;
    var transfers = [res.level.buffer, res.depth.buffer, res.velX.buffer, res.velZ.buffer,
                     res.energy.buffer, res.type.buffer, res.discharge.buffer, solvedBed.buffer];
    if(res.oceanDry) transfers.push(res.oceanDry.buffer);
    if(carveDelta) transfers.push(carveDelta.buffer);
    //`body` always travels: the tile export writes it to waterClass.B (a-water's bodyId).
    //down/order only when the carve loop asks for routing.
    var routing = d.routing ? { down: res.down, order: res.order } : null;
    if(routing) transfers.push(res.down.buffer, res.order.buffer);
    transfers.push(res.body.buffer);
    self.postMessage({
      type: 'done',
      level: res.level, depth: res.depth, velX: res.velX, velZ: res.velZ,
      energy: res.energy, waterType: res.type, discharge: res.discharge,
      oceanDry: res.oceanDry || null,
      bodies: res.bodies, waterfalls: res.waterfalls, stats: res.stats, w: res.w, h: res.h,
      bed: solvedBed, carveDelta: carveDelta, carveStats: carveStats, fallSites: fallSites, spillForks: spillForks,
      down: routing && routing.down, order: routing && routing.order, body: res.body
    }, transfers);
  } catch(err){
    self.postMessage({ type: 'error', message: (err && err.message) || String(err) });
  }
};
