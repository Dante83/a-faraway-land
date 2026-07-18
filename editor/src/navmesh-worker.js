//navmesh-worker — runs the NavmeshBake traction-field bake off the main thread.
//
//The bake (slope × material × water × paint per cell + object blocking) is tight loops
//over n² cells; at 1024² that's seconds of main-thread freeze. NavmeshBake.js is pure —
//no DOM, no Three, no director coupling — so it drops into a classic Web Worker exactly
//like sound-probe-worker.js. All thread-bound inputs (painted-material movement, folded
//paint strokes, water solve fields, path roadbed grids) are pre-sampled on the main
//thread and shipped in as plain grids.
//
//Protocol:
//  main → worker : { cmd:'bake', grid, w, h, worldX, worldZ, verticalRange,
//                    movementGrid, paint, water, pathGrids, objects, spawns, params }
//                                                              (large grids transferred)
//  worker → main : { type:'progress', frac, phase }            (0..1, repeated)
//  worker → main : { type:'done', result }                     (field arrays transferred)
//  worker → main : { type:'error', message }

self.ALand = {};
importScripts('/src/js/core/movement.js');
importScripts('/src/js/runtime/terrain/NavmeshBake.js');

self.onmessage = function(e){
  var d = e.data || {};
  if(d.cmd !== 'bake') return;
  try {
    var res = self.ALand.runtime.terrain.NavmeshBake.run({
      grid: d.grid, w: d.w, h: d.h,
      worldX: d.worldX, worldZ: d.worldZ, verticalRange: d.verticalRange,
      movementGrid: d.movementGrid || null, paint: d.paint || null,
      water: d.water || null, pathGrids: d.pathGrids || null,
      objects: d.objects || [], surfaceSoups: d.surfaceSoups || [], decks: d.decks || [],
      spawns: d.spawns || [],
      params: d.params || null,
      onProgress: function(frac, phase){ self.postMessage({ type: 'progress', frac: frac, phase: phase }); }
    });
    if(!res){ self.postMessage({ type: 'error', message: 'bake returned null (bad inputs)' }); return; }
    var transfers = [res.traction.buffer, res.slideMag.buffer, res.slideX.buffer, res.slideZ.buffer,
                     res.sinkM.buffer, res.zone.buffer, res.flags.buffer];
    for(var i = 0; i < (res.surfaces || []).length; i++) transfers.push(res.surfaces[i].y.buffer);
    self.postMessage({ type: 'done', result: res }, transfers);
  } catch(err){
    self.postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};
