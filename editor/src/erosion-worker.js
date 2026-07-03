//erosion-worker — runs the ErosionBake engine off the main thread.
//
//Native-resolution bakes (4096²) take tens of seconds to a couple of minutes; doing that
//on the main thread would freeze the whole editor AND make a real progress bar impossible
//(React can't repaint inside a synchronous loop). ErosionBake.js is intentionally pure —
//no DOM, no Three, no ALand director coupling — so it drops straight into a classic Web
//Worker. We stub a bare ALand namespace, importScripts the engine, and stream progress
//back as messages; the heightfield + analysis maps return as transferable ArrayBuffers
//(zero-copy).
//
//Protocol:
//  main → worker : { cmd:'bake', grid, w, h, geom, params, applyMask }   (grid/applyMask transferred)
//  worker → main : { type:'progress', frac, phase }                      (0..1, repeated)
//  worker → main : { type:'done', delta, maps:{flow,sediment,deposition,talus}, w, h }
//  worker → main : { type:'error', message }
//`delta` is the APPLIED height delta (eroded − input), computed here so the main thread
//doesn't need to keep the original grid around; maps are the unmasked analysis byproducts.

self.ALand = {};
importScripts('/src/js/runtime/terrain/ErosionBake.js');

self.onmessage = function(e){
  var d = e.data || {};
  if(d.cmd !== 'bake') return;
  try {
    var Bake = self.ALand.runtime.terrain.ErosionBake;
    var src = d.grid;                       //owned by the worker now (transferred in)
    var res = Bake.run({
      grid: src, w: d.w, h: d.h, geom: d.geom, params: d.params, applyMask: d.applyMask || null,
      onProgress: function(frac, phase){ self.postMessage({ type: 'progress', frac: frac, phase: phase }); }
    });
    //Applied delta = masked result − the surface we sampled. Computed here so only the
    //delta + analysis maps cross back to the main thread.
    var n = d.w * d.h, delta = new Float32Array(n);
    for(var i = 0; i < n; i++) delta[i] = res.grid[i] - src[i];
    var maps = res.maps;
    var xfer = [delta.buffer, maps.flow.buffer, maps.sediment.buffer, maps.deposition.buffer, maps.talus.buffer];
    if(maps.drainage) xfer.push(maps.drainage.buffer);   //valley pass byproduct (null when off)
    self.postMessage({ type: 'done', delta: delta, maps: maps, w: res.w, h: res.h }, xfer);
  } catch(err){
    self.postMessage({ type: 'error', message: (err && err.message) || String(err) });
  }
};
