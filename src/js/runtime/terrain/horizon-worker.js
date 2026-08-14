//horizon-worker — one shard of the terrain's sun-shadow sweep, off the main thread.
//
//WHY A WORKER AT ALL. The sweep is 6 seconds of straight-line arithmetic for a 1024²
//grid over 24 azimuths (measured, V8). That is not a frame hitch, it is a freeze, and it
//has to happen at load — so it goes to a worker, and because azimuth bins share nothing
//(HorizonBake's k loop reads the grid and writes disjoint slices), it shards across
//several of them by azimuth range: four shards, ~1.5 s wall clock.
//
//IT DOES NOT FETCH. HorizonRuntime assembles the height grid ONCE on the main thread and
//posts a copy to each shard. Letting every worker fetch its own tiles would multiply the
//download by the shard count — and serve.py sends `no-store`, so the HTTP cache would not
//save us. A 1024² Float32 grid is 4 MB per shard to clone; the tiles are 2.5 MB to fetch.
//
//⚠ IMPORTS ARE RELATIVE, AND THAT IS LOAD-BEARING. This file sits next to HorizonBake.js
//precisely so `./HorizonBake.js` resolves both under the editor's /src/js/ tree and under a
//compiled build's lib/ tree, which compile.js mirrors below the root. editor's
//insolation-worker.js imports '/src/js/...' absolutely — that pattern CANNOT work in a
//build, and it is why this file is not simply a second command on that worker.
//
//⚠ IT DOES NOT IMPORT ALand.js EITHER. That file throws unless AFRAME is defined, and
//there is no A-Frame in a worker. The modules below only need `ALand` to exist as an
//object to hang themselves off, so we make one.
//
//IN:   {cmd:'sweep', grid, w, h, geom:{spacingWorld,vScale}, azimuths, kFrom, kCount}
//OUT:  {type:'progress', frac} … then {type:'done', horizon, K, kFrom, kCount, w, h}
//      (`horizon` is the RAW sweep — [idx*kCount + ki]. The atlas layout is done once, on
//      the main thread, by HorizonShadow.buildAtlas({into}), so the shards never each
//      allocate a whole 100 MB atlas to write a sixth of it.)

self.ALand = self.ALand || {};
importScripts('./HorizonBake.js');

self.onmessage = function(ev){
  var d = ev.data || {};
  if(d.cmd !== 'sweep') return;
  try {
    var res = ALand.runtime.terrain.HorizonBake.run({
      grid: d.grid, w: d.w, h: d.h, geom: d.geom,
      params: { azimuths: d.azimuths, kFrom: d.kFrom, kCount: d.kCount },
      onProgress: function(frac){ self.postMessage({ type: 'progress', frac: frac }); }
    });
    self.postMessage({ type: 'done', horizon: res.horizon, K: res.K, kFrom: res.kFrom,
                       kCount: res.kCount, w: res.w, h: res.h }, [res.horizon.buffer]);
  } catch(e){
    self.postMessage({ type: 'error', message: (e && e.message) || String(e) });
  }
};
