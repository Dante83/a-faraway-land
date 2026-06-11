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

  //World XZ → tile coord at a given LOD.
  worldToTile: function(worldX, worldZ, lod, tileSize){
    var lodSize = tileSize * ALand.core.tileMath.lodScale(lod);
    return {
      x: Math.floor(worldX / lodSize),
      y: Math.floor(worldZ / lodSize)
    };
  },

  //Tile coord → world-space bounds of that tile.
  tileBounds: function(tileX, tileY, lod, tileSize){
    var lodSize = tileSize * ALand.core.tileMath.lodScale(lod);
    return {
      minX: tileX * lodSize,
      minZ: tileY * lodSize,
      maxX: (tileX + 1) * lodSize,
      maxZ: (tileY + 1) * lodSize
    };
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
