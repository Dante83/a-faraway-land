//light-bake-worker — runs the LightBake (probes + terrain lightmap) off the main thread.
//
//Same shape as sound-probe-worker.js: LightBake.js is pure compute, so it drops into a
//classic Web Worker untouched. The two thread-bound inputs are pre-sampled on the main
//thread and shipped in as plain data — painted-surface albedo (it reads live tile caches)
//and the resolved light records (they need the objects fold to know their world Y).
//
//LightBake needs core/lights.js too (resolveColor / aimDir / panelBasis — the emitter
//geometry is defined THERE, so the bake and the gizmos can never disagree).
//
//Protocol:
//  main → worker : { cmd:'bake', grid, w, h, worldX, worldZ, verticalRange, objects,
//                    lights, meshBoxes:{assetId:[box,…]}, albedoGrid:{n,r,g,b}, params }
//  worker → main : { type:'progress', frac, phase }
//  worker → main : { type:'done', result }        (probe + surface buffers transferred)
//  worker → main : { type:'error', message }

self.ALand = {};
importScripts('/src/js/core/lights.js');
importScripts('/src/js/runtime/terrain/LightBake.js');

self.onmessage = function(e){
  var d = e.data || {};
  if(d.cmd !== 'bake') return;
  try {
    var boxes = d.meshBoxes || {};
    var res = self.ALand.runtime.terrain.LightBake.run({
      grid: d.grid, w: d.w, h: d.h,
      worldX: d.worldX, worldZ: d.worldZ, verticalRange: d.verticalRange,
      objects: d.objects || [],
      lights: d.lights || [],
      meshInstances: function(assetId){ return boxes[assetId] || []; },
      albedoGrid: d.albedoGrid || null,
      params: d.params || null,
      onProgress: function(frac, phase){ self.postMessage({ type: 'progress', frac: frac, phase: phase }); }
    });
    if(!res){ self.postMessage({ type: 'error', message: 'light bake returned null (bad inputs)' }); return; }
    var S = res.surface;
    var xfer = [
      res.probes.buffer,
      S.irrR.buffer, S.irrG.buffer, S.irrB.buffer,
      S.ao.buffer, S.bentX.buffer, S.bentZ.buffer, S.skyVis.buffer
    ];
    if(res.base) xfer.push(res.base.buffer);       //terrain-following probe layout's column bases
    self.postMessage({ type: 'done', result: res }, xfer);
  } catch(err){
    self.postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};
