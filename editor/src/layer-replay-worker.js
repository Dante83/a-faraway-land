//layer-replay-worker — runs one terrain layer's isolated op-log replay off the main thread.
//
//The undo/structural-change fallback (TerrainCompositor full replay) re-executes a
//layer's ENTIRE stroke history through the BrushEngine — seconds to tens of seconds on a
//long history, which froze the editor and tripped Firefox's slow-script dialog. The
//replay stack is intentionally pure (no DOM/Three/director coupling — the Node test
//harness runs it against a stub director), so it drops into a classic Web Worker the
//same way the erosion/insolation/water bakes do: stub ALand namespace, importScripts the
//engine files, stream progress back. LayerReplayJob owns ALL the logic; this file is
//only the message plumbing.
//
//Protocol:
//  main → worker : { cmd:'replay', tileSize, maxLod, verticalRange, tiles, ops, tips,
//                    bakes, boundary }                       (tile buffers transferred)
//  worker → main : { type:'progress', done, total }          (dab-weighted, throttled)
//  worker → main : { type:'done', final, boundary, unresolved }   (buffers transferred)
//  worker → main : { type:'error', message }

self.ALand = {};
//schema.js supplies ALand.core.heightEncoding — BrushEngine resolves the [0,1]
//decode denominator through it. The replay spec carries the encoding under the
//frozen wire name `verticalRange` (see LayerReplayJob), so the accessor's fallback
//resolves it correctly here.
importScripts('/src/js/core/schema.js');
importScripts('/src/js/core/tile-math.js');
importScripts('/src/js/runtime/tools/registry.js');
importScripts('/src/js/runtime/tools/BrushTip.js');
importScripts('/src/js/runtime/tools/SelectionMask.js');
//TileCache owns streaming.tileTouched, which every height write (HeightField, BrushEngine,
//LayerReplay) calls since the texture-array pass. Worker tiles carry no texture, so it is a no-op
//here — but without the definition every worker replay threw and fell back to the main thread.
importScripts('/src/js/runtime/streaming/TileCache.js');
importScripts('/src/js/runtime/tools/HeightField.js');
importScripts('/src/js/runtime/tools/BrushEngine.js');
importScripts('/src/js/runtime/tools/raise.js');
importScripts('/src/js/runtime/tools/lower.js');
importScripts('/src/js/runtime/tools/smooth.js');
importScripts('/src/js/runtime/tools/flatten.js');
importScripts('/src/js/runtime/tools/ridge.js');
importScripts('/src/js/runtime/tools/erode.js');
importScripts('/src/js/runtime/tools/noise.js');
importScripts('/src/js/runtime/tools/stamp.js');
importScripts('/src/js/runtime/layers/LayerReplay.js');
importScripts('/src/js/runtime/layers/LayerReplayJob.js');

//Every transferable buffer in a snapshot, so the result crosses back zero-copy. Deduped:
//final and boundary share the journal buffer of any tile the last op didn't touch, and a
//buffer listed twice makes postMessage throw.
function snapshotBuffers(snap, xfer, seen){
  if(!snap) return;
  function add(b){ if(!seen.has(b)){ seen.add(b); xfer.push(b); } }
  var k;
  for(k in snap.tiles){ if(snap.tiles.hasOwnProperty(k)) add(snap.tiles[k].buffer); }
  for(k in snap.cov){ if(snap.cov.hasOwnProperty(k)) add(snap.cov[k].buffer); }
  for(var i = 0; i < snap.journal.length; i++) add(snap.journal[i].data.buffer);
}

self.onmessage = function(e){
  var d = e.data || {};
  if(d.cmd !== 'replay') return;
  try {
    var lastPost = 0;
    var res = self.ALand.runtime.layers.LayerReplayJob.run({
      tileSize: d.tileSize, maxLod: d.maxLod, verticalRange: d.verticalRange,
      tiles: d.tiles, ops: d.ops, tips: d.tips, bakes: d.bakes, boundary: d.boundary, absolute: !!d.absolute,
      onProgress: function(done, total){
        var now = Date.now();
        if(now - lastPost < 80 && done < total) return;   //~12 updates/s is plenty
        lastPost = now;
        self.postMessage({ type: 'progress', done: done, total: total });
      }
    });
    var xfer = [], seen = new Set();
    snapshotBuffers(res.final, xfer, seen);
    snapshotBuffers(res.boundary, xfer, seen);
    //`unresolved` MUST travel: it is how the compositor knows a replay silently dropped a
    //grid op (assets still loading) and must not be cached as if it were the layer. Leaving
    //it off the message made that guard dead on the worker path — the sync path refused such
    //a result while the worker installed it, which is precisely the "bake vanished from part
    //of the world until you toggled the layer" bug it exists to prevent.
    self.postMessage({ type: 'done', final: res.final, boundary: res.boundary,
                       unresolved: !!res.unresolved }, xfer);
  } catch(err){
    self.postMessage({ type: 'error', message: (err && err.message) || String(err) });
  }
};
