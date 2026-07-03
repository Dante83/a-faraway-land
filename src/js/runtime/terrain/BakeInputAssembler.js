//BakeInputAssembler — build a UNIFORM-resolution, seam-free n×n normalized height
//grid for whole-field bakes (erosion, smooth, insolation).
//
//WHY THIS EXISTS. The old bake input (bridge.sampleHeightGrid) point-sampled
//director.getHeightAt per cell, which LOD-cascades over the render streamer's LRU
//tile cache and takes the NEAREST texel of the first resident tile. The cache holds
//whatever mix of LODs the camera happened to stream, so the sampled grid was a
//patchwork: coarse-LOD regions became stair-step plateaus (nearest-sampled 8–64 m
//texels), boundaries between residency levels became hard seams, and uncached
//regions read 0. An erosion sim fed that grid spends its whole budget attacking
//the fake plateau edges — the "mottled mess with LOD lines" failure.
//
//Instead this assembler walks every LOD-0 tile footprint in the world and fills the
//output from FULL-RESOLUTION tile data, bilinearly. LOD-0 tiles are edge-aligned and
//share their border texels with their neighbours, so clamped within-tile bilinear is
//continuous across tile seams — no stitching required. Tiles not resident in the
//render cache are fetched/decoded/composited by the injected getTile (the editor
//injects: pristine PNG decode + height-journal apply + visible bake-grid apply —
//exactly the stream-in coherence path, so the result matches what the renderer
//would show at LOD 0).
//
//PURE COMPUTE + dependency-injected IO: no DOM, no Three, no director coupling —
//callers inject getTile/fallbackAt so Node tests can drive it with synthetic tiles.
//
//assemble(opts) → Promise<Float32Array n×n | null>   (null = nothing resolvable)
//  opts.n           output grid resolution (cells per side; cell centres at (i+0.5)/n).
//  opts.worldX/Z    world footprint in world units (origin 0,0).
//  opts.tileSize    LOD-0 tile span in world units (== texels per tile, edge-aligned:
//                   texel 0 ON the min edge, texel N-1 ON the max edge, borders shared).
//  opts.getTile     fn(tx, ty) → tile | Promise<tile|null>. tile = {data: Float32Array
//                   normalized [0,1], width, height}. null/reject = tile unavailable.
//  opts.fallbackAt  fn(wx, wz) → normalized height, or <0 when unknown (optional).
//                   Used for cells whose tile failed; remaining holes are diffused
//                   from filled neighbours.
//  opts.concurrency max in-flight getTile calls (default 4).
//  opts.onProgress  fn(fraction0to1) (optional).

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  //Clamped bilinear read of an edge-aligned tile at intra-tile UV [0,1].
  function _bilinearTile(tile, u, v){
    var w = tile.width, h = tile.height, g = tile.data;
    var fx = u * (w - 1), fy = v * (h - 1);
    if(fx < 0) fx = 0; else if(fx > w - 1) fx = w - 1;
    if(fy < 0) fy = 0; else if(fy > h - 1) fy = h - 1;
    var x0 = fx | 0, y0 = fy | 0;
    var x1 = x0 < w - 1 ? x0 + 1 : x0, y1 = y0 < h - 1 ? y0 + 1 : y0;
    var tx = fx - x0, ty = fy - y0;
    var a = g[y0 * w + x0], b = g[y0 * w + x1], c = g[y1 * w + x0], d = g[y1 * w + x1];
    return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
  }

  ALand.runtime.terrain.BakeInputAssembler = {
    assemble: function(opts){
      opts = opts || {};
      var n = opts.n | 0, worldX = +opts.worldX, worldZ = +opts.worldZ;
      var tileSize = +opts.tileSize, getTile = opts.getTile;
      if(!n || !(worldX > 0) || !(worldZ > 0) || !(tileSize > 0) || typeof getTile !== 'function'){
        return Promise.resolve(null);
      }
      var fallbackAt = typeof opts.fallbackAt === 'function' ? opts.fallbackAt : null;
      var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
      var conc = Math.max(1, (opts.concurrency | 0) || 4);

      var grid = new Float32Array(n * n);
      var filled = new Uint8Array(n * n);
      var tilesX = Math.max(1, Math.ceil(worldX / tileSize));
      var tilesY = Math.max(1, Math.ceil(worldZ / tileSize));
      var total = tilesX * tilesY, issued = 0, done = 0, anyTile = false;

      //Fill every output cell whose CENTRE falls inside this tile's footprint
      //[minX, minX+tileSize) — half-open so a centre exactly on a shared border is
      //written once (the shared border texel makes either owner read the same value).
      function fillFromTile(tx, ty, tile){
        var minX = tx * tileSize, minZ = ty * tileSize;
        var i0 = Math.max(0, Math.ceil(minX / worldX * n - 0.5));
        var j0 = Math.max(0, Math.ceil(minZ / worldZ * n - 0.5));
        for(var j = j0; j < n; j++){
          var wz = (j + 0.5) / n * worldZ;
          if(wz >= minZ + tileSize) break;
          var row = j * n;
          for(var i = i0; i < n; i++){
            var wx = (i + 0.5) / n * worldX;
            if(wx >= minX + tileSize) break;
            grid[row + i] = _bilinearTile(tile, (wx - minX) / tileSize, (wz - minZ) / tileSize);
            filled[row + i] = 1;
          }
        }
      }

      //Cells of failed tiles: ask the fallback sampler; anything still unknown is
      //diffused from filled neighbours (rare path — missing tiles AND a cold cache).
      function finish(resolve){
        var holes = 0, k, i, j;
        for(j = 0; j < n; j++){
          for(i = 0; i < n; i++){
            k = j * n + i;
            if(filled[k]) continue;
            var v = fallbackAt ? fallbackAt((i + 0.5) / n * worldX, (j + 0.5) / n * worldZ) : -1;
            if(v >= 0){ grid[k] = v; filled[k] = 1; anyTile = true; }
            else holes++;
          }
        }
        if(!anyTile){ resolve(null); return; }
        var guard = 0;
        while(holes > 0 && guard++ < n){
          var changed = 0;
          for(j = 0; j < n; j++){
            for(i = 0; i < n; i++){
              k = j * n + i;
              if(filled[k]) continue;
              var sum = 0, cnt = 0;
              if(i > 0     && filled[k - 1]){ sum += grid[k - 1]; cnt++; }
              if(i < n - 1 && filled[k + 1]){ sum += grid[k + 1]; cnt++; }
              if(j > 0     && filled[k - n]){ sum += grid[k - n]; cnt++; }
              if(j < n - 1 && filled[k + n]){ sum += grid[k + n]; cnt++; }
              if(cnt){ grid[k] = sum / cnt; filled[k] = 1; changed++; }
            }
          }
          if(!changed) break;
          holes -= changed;
        }
        resolve(grid);
      }

      return new Promise(function(resolve){
        var active = 0;
        function pump(){
          if(issued >= total && active === 0){ finish(resolve); return; }
          while(active < conc && issued < total){
            var job = issued++;
            (function(tx, ty){
              active++;
              var p;
              try { p = Promise.resolve(getTile(tx, ty)); }
              catch(e){ p = Promise.resolve(null); }
              p.then(null, function(){ return null; }).then(function(tile){
                if(tile && tile.data && tile.width > 1 && tile.height > 1){
                  anyTile = true;
                  fillFromTile(tx, ty, tile);
                }
                active--; done++;
                if(onProgress) onProgress(done / total);
                pump();
              });
            })(job % tilesX, (job / tilesX) | 0);
          }
        }
        pump();
      });
    }
  };
})();
