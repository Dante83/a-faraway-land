//terrain/ObjectShaping — the ground a placed object disturbs.
//
//Real things do not sit on top of the landscape, they sit IN it. A mature tree stands in a low
//mound of its own root plate and leaf litter; a house stands on a levelled pad it was built on.
//This rasterizes that: a region-scoped height delta, in world metres, that the editor files as a
//real terrain `bake` op — so the navmesh, the water solve, the erosion bake, collision and the
//exported tiles all see the ground the object actually stands on, not a cosmetic overlay.
//
//The shape is the route carve's little sibling (PathSolve.rasterizeCarve) and returns the exact
//same asset: a Float32Array of world-metre deltas over a bounded region, which
//LayerReplay.applyBakeAssetToTile knows how to fold at every LOD.
//
//TWO KINDS, and the difference is what they do to the ground they cover:
//
//  mound — ADD a smooth rise, peaking at the centre and reaching zero at radiusM. Trees, boulders,
//          anything that has heaped the earth up around itself. MAX-COMBINED across overlapping
//          items, never summed: two saplings planted a metre apart share one mound, they don't
//          build a spike twice as tall. (Same law as ImpressionField's footprints, for the same
//          reason — "deepest press wins" reads as terrain, "add them up" reads as a bug.)
//
//  pad   — LEVEL the ground to the height under the item's own centre, dead flat within innerM
//          and smoothstepping back to the untouched ground by radiusM. Houses, sheds, anything
//          with a foundation. Clamped to ±heightM so a pad on a cliff edge cuts a terrace rather
//          than a mesa.
//
//THE SAMPLER MUST BE PRE-SHAPE. `opts.sampleHeight` has to report the ground WITHOUT this
//shaping's own contribution, or every recompute measures the mound it made last time and raises
//it again — the same creep the route carve avoids with its own delta-subtracting sampler.
//
//Classic ES5. Pure arrays and numbers: no THREE, no DOM, Node-testable.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  function _smoothstep(t){
    if(t <= 0) return 0;
    if(t >= 1) return 1;
    return t * t * (3 - 2 * t);
  }

  var ObjectShaping = {

    //Per-asset defaults, so one definition serves the resolver, the UI and the rasterizer.
    DEFAULTS: { radiusM: 3, heightM: 0.4, innerM: 0 },

    //Does this item disturb the ground at all? Cheap enough to call per instance.
    affects: function(item){
      return !!item && (item.kind === 'mound' || item.kind === 'pad') &&
             item.radiusM > 0 && item.heightM !== 0;
    },

    //items: [{x, z, kind:'mound'|'pad', radiusM, heightM, innerM}]
    //opts:  { sampleHeight(x,z) -> metres (PRE-SHAPE), gridSpacing = 0.5, capCells }
    //-> { delta, w, h, originX, originZ, spanX, spanZ } | null when nothing shapes anything.
    rasterize: function(items, opts){
      opts = opts || {};
      //Shallow copies, so we can hang a pad's levelling target on each one without touching the
      //caller's instances.
      var live = [], i;
      for(i = 0; i < (items || []).length; i++){
        var src = items[i];
        if(!ObjectShaping.affects(src)) continue;
        live.push({ x: src.x, z: src.z, kind: src.kind, radiusM: src.radiusM,
                    heightM: src.heightM, innerM: src.innerM || 0, target: 0 });
      }
      if(!live.length) return null;

      //Region = the union of the items' reaches, plus a cell of slack so the smoothstep lands on
      //zero INSIDE the grid rather than at its edge.
      var pad = 2;
      var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for(i = 0; i < live.length; i++){
        var it = live[i], r = it.radiusM;
        if(it.x - r < minX) minX = it.x - r;
        if(it.x + r > maxX) maxX = it.x + r;
        if(it.z - r < minZ) minZ = it.z - r;
        if(it.z + r > maxZ) maxZ = it.z + r;
      }
      var originX = minX - pad, originZ = minZ - pad;
      var spanX = (maxX - minX) + 2 * pad, spanZ = (maxZ - minZ) + 2 * pad;

      var spacing = opts.gridSpacing || 0.5;
      var capCells = opts.capCells || 4194304;
      var w = Math.ceil(spanX / spacing), h = Math.ceil(spanZ / spacing);
      if(w * h > capCells){                      //a wood spread over a whole valley → coarser grid
        var scale = Math.sqrt((w * h) / capCells);
        spacing *= scale;
        w = Math.ceil(spanX / spacing); h = Math.ceil(spanZ / spacing);
      }
      w = Math.max(1, w); h = Math.max(1, h);

      //Bin the items by cell so each texel only tests the ones that can possibly reach it. Without
      //this a thousand trees over a big region is a thousand distance tests per texel.
      var maxR = 0;
      for(i = 0; i < live.length; i++) if(live[i].radiusM > maxR) maxR = live[i].radiusM;
      var binM = Math.max(maxR, spacing);
      var bins = {};
      for(i = 0; i < live.length; i++){
        var bk = Math.floor(live[i].x / binM) + ',' + Math.floor(live[i].z / binM);
        (bins[bk] = bins[bk] || []).push(live[i]);
      }

      var sample = opts.sampleHeight || function(){ return 0; };
      //A pad levels to the ground under its own centre — sampled once per item, not per texel.
      for(i = 0; i < live.length; i++){
        if(live[i].kind === 'pad') live[i].target = sample(live[i].x, live[i].z);
      }

      var delta = new Float32Array(w * h);
      for(var py = 0; py < h; py++){
        var wz = originZ + (py + 0.5) / h * spanZ;
        var bz = Math.floor(wz / binM);
        for(var px = 0; px < w; px++){
          var wx = originX + (px + 0.5) / w * spanX;
          var bx = Math.floor(wx / binM);
          var rise = 0;          //mounds: max-combined
          var level = 0, levelW = 0;   //pads: the strongest one wins the texel
          var groundHere = null;

          for(var gx = bx - 1; gx <= bx + 1; gx++){
            for(var gz = bz - 1; gz <= bz + 1; gz++){
              var cell = bins[gx + ',' + gz];
              if(!cell) continue;
              for(var c = 0; c < cell.length; c++){
                var item = cell[c];
                var dx = wx - item.x, dz = wz - item.z;
                var d = Math.sqrt(dx * dx + dz * dz);
                if(d >= item.radiusM) continue;

                if(item.kind === 'mound'){
                  //1 at the centre, 0 at the rim, with zero SLOPE at both ends so the mound
                  //meets the untouched ground without a crease.
                  var v = item.heightM * _smoothstep(1 - d / item.radiusM);
                  if(v > rise) rise = v;         //max-combine: overlapping mounds merge
                } else {
                  var inner = Math.min(item.innerM || 0, item.radiusM * 0.999);
                  var t = (d <= inner) ? 1 : _smoothstep(1 - (d - inner) / (item.radiusM - inner));
                  if(t <= levelW) continue;      //a weaker pad can't override a stronger one
                  if(groundHere === null) groundHere = sample(wx, wz);
                  var want = item.target - groundHere;
                  if(want > item.heightM) want = item.heightM;
                  else if(want < -item.heightM) want = -item.heightM;
                  levelW = t;
                  level = want * t;
                }
              }
            }
          }
          var out = rise + level;
          if(out !== 0) delta[py * w + px] = out;
        }
      }
      return { delta: delta, w: w, h: h, originX: originX, originZ: originZ, spanX: spanX, spanZ: spanZ };
    }
  };

  ALand.runtime.terrain.ObjectShaping = ObjectShaping;
  if(typeof module !== 'undefined' && module.exports) module.exports = ObjectShaping;
})();
