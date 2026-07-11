//sound-probe-worker — runs the SoundProbeBake acoustic bake off the main thread.
//
//The probe bake (voxelize world → ray-census per probe → derive echo-engine's contract
//fields) is a few seconds of tight loops at default resolution; on the main thread that
//would freeze the editor and starve the progress bar. SoundProbeBake.js is pure — no DOM,
//no Three, no director coupling — so it drops straight into a classic Web Worker exactly
//like erosion-worker.js. The one thread-bound input (painted-surface acoustics, which
//reads live tile caches) is pre-sampled on the main thread and shipped in as plain grids.
//
//Protocol:
//  main → worker : { cmd:'bake', grid, w, h, worldX, worldZ, verticalRange, objects,
//                    acousticGrid:{n,absLow,absMid,absHigh,scatter,transLow,transMid,
//                    transHigh}, params }                              (grids transferred)
//  worker → main : { type:'progress', frac, phase }                   (0..1, repeated)
//  worker → main : { type:'done', result }                           (probes transferred)
//  worker → main : { type:'error', message }

self.ALand = {};
importScripts('/src/js/runtime/terrain/SoundProbeBake.js');

self.onmessage = function(e){
  var d = e.data || {};
  if(d.cmd !== 'bake') return;
  try {
    var res = self.ALand.runtime.terrain.SoundProbeBake.run({
      grid: d.grid, w: d.w, h: d.h,
      worldX: d.worldX, worldZ: d.worldZ, verticalRange: d.verticalRange,
      objects: d.objects || [], acousticGrid: d.acousticGrid || null,
      params: d.params || null,
      onProgress: function(frac, phase){ self.postMessage({ type: 'progress', frac: frac, phase: phase }); }
    });
    if(!res){ self.postMessage({ type: 'error', message: 'bake returned null (bad inputs)' }); return; }
    self.postMessage({ type: 'done', result: res }, [res.probes.buffer]);
  } catch(err){
    self.postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};
