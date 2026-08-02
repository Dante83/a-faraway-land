//Tile coordinate math, bucket hashing, LOD selection, and streaming priority.
//
//Coordinate convention: world space is XZ plane (A-Frame). Tile (x, y) at LOD L
//covers a square region of size (tileSize * 2^L) world units. LOD 0 is the
//highest-detail (closest); LOD N is the lowest-detail (farthest). Each LOD
//level lives in a separate file (no in-file mip chains — the LOD system IS
//the mip system).

ALand.core = ALand.core || {};

ALand.core.tileMath = {

  //World-size multiplier for a lod level. Negative lods are RENDER nodes
  //smaller than a streamed tile (the CDLOD quadtree subdivides below tile
  //level near the camera, binding sub-regions of the LOD-0 textures); a
  //plain (1 << lod) breaks for those, hence Math.pow.
  lodScale: function(lod){
    return Math.pow(2, lod);
  },

  //Pack (lod, x, y) into a single 32-bit integer for hash storage.
  //Layout: 8 bits lod | 12 bits x | 12 bits y. Supports 256 LODs and tile
  //coords up to 4095 per LOD — far beyond v0.1 needs. STREAMED TILES ONLY
  //(lod >= 0): render nodes with negative lods use string keys in the
  //director, never tileIds.
  tileId: function(lod, x, y){
    return ((lod & 0xff) << 24) | ((x & 0xfff) << 12) | (y & 0xfff);
  },

  //Unpack a tileId back to {lod, x, y} — the exact inverse of tileId.
  tileIdCoords: function(id){
    return { lod: (id >>> 24) & 0xff, x: (id >>> 12) & 0xfff, y: id & 0xfff };
  },

  //World XZ → tile coord at a given LOD.
  //
  //The *Into forms write into a caller-owned object and are the ones hot loops use. getHeightAt
  //is called five to ten times per placed object per re-drop and four more per navmesh ground
  //query, and each call used to mint two short-lived objects — a few hundred thousand allocations
  //to re-seat one scattered hillside. The allocating forms below are the SAME arithmetic and stay
  //the public shape, because the streaming and replay paths pass these objects around.
  worldToTileInto: function(worldX, worldZ, lod, tileSize, out){
    var lodSize = tileSize * ALand.core.tileMath.lodScale(lod);
    out.x = Math.floor(worldX / lodSize);
    out.y = Math.floor(worldZ / lodSize);
    return out;
  },

  worldToTile: function(worldX, worldZ, lod, tileSize){
    return ALand.core.tileMath.worldToTileInto(worldX, worldZ, lod, tileSize, { x: 0, y: 0 });
  },

  //Tile coord → world-space bounds of that tile.
  tileBoundsInto: function(tileX, tileY, lod, tileSize, out){
    var lodSize = tileSize * ALand.core.tileMath.lodScale(lod);
    out.minX = tileX * lodSize;
    out.minZ = tileY * lodSize;
    out.maxX = (tileX + 1) * lodSize;
    out.maxZ = (tileY + 1) * lodSize;
    return out;
  },

  tileBounds: function(tileX, tileY, lod, tileSize){
    return ALand.core.tileMath.tileBoundsInto(tileX, tileY, lod, tileSize,
      { minX: 0, minZ: 0, maxX: 0, maxZ: 0 });
  },

  //Shortest XZ distance from camera to the tile's axis-aligned footprint.
  //Used by the streamer to decide which tiles need which LOD.
  tileDistance: function(camX, camZ, tileX, tileY, lod, tileSize){
    var b = ALand.core.tileMath.tileBounds(tileX, tileY, lod, tileSize);
    var dx = Math.max(b.minX - camX, 0, camX - b.maxX);
    var dz = Math.max(b.minZ - camZ, 0, camZ - b.maxZ);
    return Math.sqrt(dx * dx + dz * dz);
  },

  //Given LOD distance bands [d0, d1, ..., dN-1] (sorted ascending) and a
  //distance, return the LOD level to use.
  //  distance < d0          → LOD 0 (highest detail)
  //  d0 <= distance < d1    → LOD 1
  //  ...
  //  distance >= d(N-1)     → LOD N (lowest detail; horizon)
  lodForDistance: function(distance, lodBands){
    for(var i = 0; i < lodBands.length; i++){
      if(distance < lodBands[i]) return i;
    }
    return lodBands.length;
  },

  //--- LOD-0 delta box-filtering ------------------------------------------------
  //THE single derivation for how stroke-class LOD-0 height deltas reach coarser
  //tiles. Every producer (live brush coarse writes, journal stream-in re-apply,
  //non-captured transforms) MUST route through these two functions: consistency
  //between the live pass and the stream-in pass is what keeps re-streamed tiles
  //byte-identical to their live-painted neighbours (no seams), and the box filter
  //is what keeps coarse tiles BAND-LIMITED — raw decimation of sharp edit deltas
  //aliased at texel scale, and the CDLOD morph sliding vertices across aliased
  //data flickered ("the tris don't know where to land"). Grid-op deltas
  //(bake/smooth/captured transforms) band-limit separately in
  //LayerReplay.applyBakeAssetToTile with the same-box-both-sides property.
  //
  //Deltas are keyed by GLOBAL LOD-0 texel index gx = tileX*(S-1) + lpx (edge-
  //aligned tiles share border texels; both copies collide onto one key, which
  //dedupes them exactly). Values are per-texel delta TOTALS (set, not add).
  deltaMapSet: function(map, tileX, tileY, texel, S, value){
    var lpx = texel % S, lpy = (texel - lpx) / S;
    //gx,gy < 2^21 each; key stays an exact float64 integer.
    map.set((tileY * (S - 1) + lpy) * 0x400000 + (tileX * (S - 1) + lpx), value);
  },

  //Box-filter a global LOD-0 delta map onto one tile at `lod`. Returns
  //Map<destTexelIndex, filteredDelta> — PURE (no tile writes), so callers can
  //snapshot undo regions from the picks before applying. LOD 0 is identity
  //placement. For lod L >= 1 each coarse texel (coincident with LOD-0 global
  //index K*2^L) averages the deltas over [K*2^L - r, K*2^L + r] per axis with
  //r = 2^(L-1), denominator fixed at (2r+1)^2 — unpainted texels count as zero,
  //so the filter is linear in the deltas: box(sum of strokes) == sum of
  //box(each stroke), which is exactly why live (per-stroke) and stream-in
  //(whole-journal) land identical values.
  boxFilterDeltasToTile: function(map, lod, tileX, tileY, S){
    var picks = new Map();
    if(map.size === 0) return picks;
    var baseX = tileX * (S - 1), baseY = tileY * (S - 1);
    if(lod === 0){
      map.forEach(function(delta, key){
        var gx = key % 0x400000, gy = (key - gx) / 0x400000;
        var lpx = gx - baseX, lpy = gy - baseY;
        if(lpx < 0 || lpx > S - 1 || lpy < 0 || lpy > S - 1) return;
        picks.set(lpy * S + lpx, delta);
      });
      return picks;
    }
    var step = 1 << lod, r = step >> 1;
    var denom = (2 * r + 1) * (2 * r + 1);
    var sums = new Map();
    map.forEach(function(delta, key){
      var gx = key % 0x400000, gy = (key - gx) / 0x400000;
      //Coarse global indices whose kernel [K*step - r, K*step + r] contains g.
      var kx0 = Math.ceil((gx - r) / step), kx1 = Math.floor((gx + r) / step);
      var ky0 = Math.ceil((gy - r) / step), ky1 = Math.floor((gy + r) / step);
      for(var ky = ky0; ky <= ky1; ky++){
        var lpy = ky - baseY;
        if(lpy < 0 || lpy > S - 1) continue;
        for(var kx = kx0; kx <= kx1; kx++){
          var lpx = kx - baseX;
          if(lpx < 0 || lpx > S - 1) continue;
          var i = lpy * S + lpx;
          sums.set(i, (sums.get(i) || 0) + delta);
        }
      }
    });
    sums.forEach(function(sum, i){ picks.set(i, sum / denom); });
    return picks;
  },

  //Priority for upgrading a tile from its currently-loaded LOD to its target
  //LOD. Higher = upgrade sooner. Returns 0 if no upgrade needed (target is
  //coarser than or equal to current).
  //
  //Factors (per streaming model in PLAN.md):
  //  - distance: closer tiles get higher priority
  //  - LOD gap: bigger upgrade gap = more visible improvement = higher priority
  //  - motion: motionFactor [0..1] (0 = stationary, 1 = fast); fast camera
  //    suppresses upgrades for distant tiles you'll be past in 2 seconds
  upgradePriority: function(distance, currentLod, targetLod, motionFactor){
    if(targetLod === null || targetLod === undefined) return 0;
    if(targetLod >= currentLod) return 0;
    var lodGap = currentLod - targetLod;
    var distFactor = 1.0 / (1.0 + distance * 0.01);
    var motionPenalty = (motionFactor || 0) * distance * 0.005;
    return Math.max(0, distFactor * lodGap - motionPenalty);
  }
};
