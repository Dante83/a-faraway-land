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

  //--- LOD-0 delta box-filtering --------------------------------------------------
  //Moved to ALand.core.heightJournal (bottom of this file): the journal is dense per-tile
  //Float64Arrays now, and heightJournal.filterToTile is THE single derivation for how
  //stroke-class LOD-0 deltas reach coarser tiles.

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

//=== The LOD-0 height edit journal ===============================================
//Map<lod0TileId, entry>, entry = { x, y, w, h, data: Float64Array(w*h), nz, shared }.
//
//One DENSE array per touched LOD-0 tile, not a Map per texel. The per-texel form cost ~40 B
//per painted texel and every consumer re-walked it texel by texel: a compositor snapshot was a
//deep clone, a fold re-added every texel of every layer, a coarse stream-in rebuilt a global
//Map of the whole journal. Painting from afar (a 512 m brush journals ~200k texels per dab)
//made each of those O(painted area) per stroke and ran the tab out of memory.
//
//f64 on purpose: deltas ACCUMULATE across strokes and undo subtracts them back out; the same
//double arithmetic as the old Map keeps live == stream-in exact.
//
//COPY-ON-WRITE. snapshot()/seed()/addScaled() hand entries out BY REFERENCE and flag them
//`shared`; the next write through ANY map clones that entry first. So a compositor checkpoint
//costs a handful of pointers, not a copy of everything ever painted. ⚠ Never write
//entry.data directly — go through add/addRegion/addScaled, or you write into a snapshot.
//
//`nz` counts non-zero texels so an entry undone back to nothing is dropped (the old per-texel
//prune, per tile). |sum| < EPS snaps to exactly 0, the same rule the Map form used.
ALand.core.heightJournal = (function(){
  var EPS = 1e-7;

  //Every write bumps J._hjVer, so a consumer can tell "nothing touched J since I last
  //looked" (with J.size, which also catches a bare Map.clear()).
  function _writable(J, id, x, y, w, h){
    J._hjVer = (J._hjVer | 0) + 1;
    var e = J.get(id);
    if(!e){ e = { x: x, y: y, w: w, h: h, data: new Float64Array(w * h), nz: 0, shared: false }; J.set(id, e); return e; }
    if(e.shared){
      e = { x: e.x, y: e.y, w: e.w, h: e.h, data: new Float64Array(e.data), nz: e.nz, shared: false };
      J.set(id, e);
    }
    return e;
  }
  function _acc(e, i, delta){
    var old = e.data[i], sum = old + delta;
    if(sum > -EPS && sum < EPS) sum = 0;
    if(old === 0){ if(sum !== 0) e.nz++; }
    else if(sum === 0) e.nz--;
    e.data[i] = sum;
  }
  function _settle(J, id, e){ if(e.nz === 0) J['delete'](id); }
  function _countNz(d){ var n = 0; for(var i = 0; i < d.length; i++) if(d[i] !== 0) n++; return n; }

  //Scratch pool for filterToTile results (one S*S f64 per live result; released by the caller).
  var _pool = {};
  function _take(n){ var p = _pool[n]; return (p && p.length) ? p.pop() : new Float64Array(n); }

  var HJ = {
    EPS: EPS,

    //One texel. Kept for grid-ish producers and tests; strokes use addRegion.
    add: function(J, id, x, y, texel, w, h, delta){
      if(!delta) return;
      var e = _writable(J, id, x, y, w, h);
      _acc(e, texel, delta);
      _settle(J, id, e);
    },

    //A per-tile region of deltas: r = { id, x, y, S, px0, py0, w, h, deltas } (deltas row
    //stride w). sign = +1 apply / -1 revert (undo).
    addRegion: function(J, r, sign){
      var S = r.S, d = r.deltas, k = 0;
      var e = _writable(J, r.id, r.x, r.y, S, S);
      for(var py = 0; py < r.h; py++){
        var row = (r.py0 + py) * S + r.px0;
        for(var px = 0; px < r.w; px++, k++){ var v = d[k]; if(v !== 0) _acc(e, row + px, v * sign); }
      }
      _settle(J, r.id, e);
    },

    //J += src * scale. With scale 1 into an absent tile the entry is SHARED, not copied.
    addScaled: function(J, src, scale){
      if(!src) return;
      src.forEach(function(se, id){
        if(!se || !se.nz) return;
        if(scale === 1 && !J.has(id)){ J._hjVer = (J._hjVer | 0) + 1; se.shared = true; J.set(id, se); return; }
        var e = _writable(J, id, se.x, se.y, se.w, se.h), d = se.data;
        for(var i = 0; i < d.length; i++){ var v = d[i]; if(v !== 0) _acc(e, i, v * scale); }
        _settle(J, id, e);
      });
    },

    //A frozen view of J (O(tiles), no texel copies).
    snapshot: function(J){
      var out = new Map();
      J.forEach(function(e, id){ e.shared = true; out.set(id, e); });
      return out;
    },
    //Make J exactly `snap` (sharing its entries).
    seed: function(J, snap){
      J.clear();
      J._hjVer = (J._hjVer | 0) + 1;
      if(snap) snap.forEach(function(e, id){ e.shared = true; J.set(id, e); });
    },

    value: function(e, texel){ return e ? e.data[texel] : 0; },
    forEachNonzero: function(e, fn){
      var d = e.data;
      for(var i = 0; i < d.length; i++) if(d[i] !== 0) fn(d[i], i);
    },
    //Total non-zero texels across the journal (diagnostics / tests).
    //Opaque "has J changed" token (see _writable).
    stamp: function(J){ return (J._hjVer | 0) + ':' + J.size; },
    count: function(J){ var n = 0; J.forEach(function(e){ n += e.nz; }); return n; },
    //Rebuild nz after something wrote entry.data wholesale (repair splices, wire decode).
    recount: function(e){ e.nz = _countNz(e.data); return e; },

    //Worker wire format: one transferable Float64Array per tile.
    toWire: function(J){
      var list = [], transfer = [];
      J.forEach(function(e, id){
        var data = e.shared ? e.data.slice() : e.data;
        list.push({ id: id, x: e.x, y: e.y, w: e.w, h: e.h, nz: e.nz, data: data });
        transfer.push(data.buffer);
      });
      return { list: list, transfer: transfer };
    },
    fromWire: function(list){
      var J = new Map();
      for(var k = 0; list && k < list.length; k++){
        var w = list[k];
        J.set(Number(w.id), { x: w.x, y: w.y, w: w.w, h: w.h, data: w.data,
                              nz: (w.nz != null ? w.nz : _countNz(w.data)), shared: false });
      }
      return J;
    },

    //--- box filter ------------------------------------------------------------------
    //Sources: [{ x, y, px0, py0, w, h, data }] — a window (row stride w) of LOD-0 tile (x, y).
    //A whole journal entry is { x, y, px0:0, py0:0, w:S, h:S, data }. index() makes them
    //addressable by tile so the border dedupe can see neighbours.
    index: function(sources){
      var m = new Map();
      for(var k = 0; k < sources.length; k++) m.set(sources[k].x * 0x10000 + sources[k].y, sources[k]);
      return { list: sources, map: m };
    },
    //Every entry of a journal as sources (optionally only those whose tile could reach
    //world AABB [minX,maxX]×[minZ,maxZ]).
    journalSources: function(J, S){
      var out = [];
      J.forEach(function(e){ out.push({ x: e.x, y: e.y, px0: 0, py0: 0, w: e.w, h: e.h, data: e.data }); });
      return out;
    },

    //THE single derivation for how stroke-class LOD-0 deltas reach a tile at `lod`. Every
    //producer (live brush coarse writes, journal stream-in) routes through here, which is
    //what keeps a re-streamed tile byte-identical to its live-painted twin, and the box filter
    //keeps coarse tiles band-limited (raw decimation aliased under the CDLOD morph).
    //
    //LOD 0 is identity placement of the tile's OWN entry. For lod L >= 1 each coarse texel
    //(coincident with global LOD-0 index K*2^L) averages the deltas over [K*2^L - r,
    //K*2^L + r] per axis, r = 2^(L-1), denominator fixed at (2r+1)^2 — unpainted texels count
    //as zero, so the filter is linear: box(sum of strokes) == sum of box(each stroke).
    //
    //Shared border texels (tiles overlap by one texel) are counted ONCE: of the copies that
    //hold a non-zero value, the one in the tile with the largest (y, x) wins. (The Map form
    //keyed by global index and let the LAST writer win — order-dependent when copies differ.)
    //
    //Returns null (nothing reaches this tile) or { sums, x0, y0, x1, y1, denom }: sums is a
    //pooled S*S scratch, zero outside the bbox; value at i = sums[i] / denom. Call
    //release(res) when done.
    filterToTile: function(idx, lod, tx, ty, S){
      var x0 = S, y0 = S, x1 = -1, y1 = -1, sums;
      if(lod === 0){
        var own = idx.map.get(tx * 0x10000 + ty);
        if(!own) return null;
        sums = _take(S * S);
        for(var oy = 0; oy < own.h; oy++){
          var orow = (own.py0 + oy) * S + own.px0, ok = oy * own.w;
          for(var ox = 0; ox < own.w; ox++){
            var ov = own.data[ok + ox];
            if(ov === 0) continue;
            sums[orow + ox] = ov;
            var lx = own.px0 + ox, ly = own.py0 + oy;
            if(lx < x0) x0 = lx; if(lx > x1) x1 = lx;
            if(ly < y0) y0 = ly; if(ly > y1) y1 = ly;
          }
        }
        if(x1 < 0){ HJ.release({ sums: sums, x0: 0, y0: 0, x1: -1, y1: -1 }); return null; }
        return { sums: sums, x0: x0, y0: y0, x1: x1, y1: y1, denom: 1 };
      }
      var step = 1 << lod, r = step >> 1, denom = (2 * r + 1) * (2 * r + 1);
      var baseX = tx * (S - 1), baseY = ty * (S - 1);
      var gMinX = baseX * step - r, gMaxX = (baseX + S - 1) * step + r;
      var gMinY = baseY * step - r, gMaxY = (baseY + S - 1) * step + r;
      var list = idx.list, map = idx.map;

      function at(cx, cy, gx, gy){
        var s = map.get(cx * 0x10000 + cy);
        if(!s) return 0;
        var lx = gx - cx * (S - 1) - s.px0, ly = gy - cy * (S - 1) - s.py0;
        if(lx < 0 || ly < 0 || lx >= s.w || ly >= s.h) return 0;
        return s.data[ly * s.w + lx];
      }
      //Is this copy (tile sx,sy; local lpx,lpy) the one that counts?
      function canonical(sx, sy, lpx, lpy){
        var gx = sx * (S - 1) + lpx, gy = sy * (S - 1) + lpy;
        var cx1 = (lpx === S - 1) ? sx + 1 : sx, cx0 = (lpx === 0) ? sx - 1 : sx;
        var cy1 = (lpy === S - 1) ? sy + 1 : sy, cy0 = (lpy === 0) ? sy - 1 : sy;
        for(var cy = cy1; cy >= cy0; cy--){
          for(var cx = cx1; cx >= cx0; cx--){
            if(cx === sx && cy === sy) return true;
            if(cx >= 0 && cy >= 0 && at(cx, cy, gx, gy) !== 0) return false;
          }
        }
        return true;
      }

      for(var k = 0; k < list.length; k++){
        var s = list[k];
        var sgx0 = s.x * (S - 1) + s.px0, sgy0 = s.y * (S - 1) + s.py0;
        if(sgx0 + s.w - 1 < gMinX || sgx0 > gMaxX || sgy0 + s.h - 1 < gMinY || sgy0 > gMaxY) continue;
        var kx0 = new Int32Array(s.w), kx1 = new Int32Array(s.w);
        for(var c = 0; c < s.w; c++){
          var gx = sgx0 + c;
          var a = Math.ceil((gx - r) / step) - baseX, b = Math.floor((gx + r) / step) - baseX;
          if(a < 0) a = 0; if(b > S - 1) b = S - 1;
          kx0[c] = a; kx1[c] = b;
        }
        var data = s.data, w = s.w;
        for(var rr = 0; rr < s.h; rr++){
          var gy = sgy0 + rr;
          var ky0 = Math.ceil((gy - r) / step) - baseY, ky1 = Math.floor((gy + r) / step) - baseY;
          if(ky0 < 0) ky0 = 0; if(ky1 > S - 1) ky1 = S - 1;
          if(ky0 > ky1) continue;
          var lpy = s.py0 + rr, borderY = (lpy === 0 || lpy === S - 1), rowK = rr * w;
          for(c = 0; c < w; c++){
            var v = data[rowK + c];
            if(v === 0) continue;
            var a2 = kx0[c], b2 = kx1[c];
            if(a2 > b2) continue;
            var lpx = s.px0 + c;
            if((borderY || lpx === 0 || lpx === S - 1) && !canonical(s.x, s.y, lpx, lpy)) continue;
            if(!sums) sums = _take(S * S);
            for(var ky = ky0; ky <= ky1; ky++){
              var drow = ky * S;
              for(var kx = a2; kx <= b2; kx++) sums[drow + kx] += v;
            }
            if(a2 < x0) x0 = a2; if(b2 > x1) x1 = b2;
            if(ky0 < y0) y0 = ky0; if(ky1 > y1) y1 = ky1;
          }
        }
      }
      if(!sums) return null;
      return { sums: sums, x0: x0, y0: y0, x1: x1, y1: y1, denom: denom };
    },

    //Convenience (tests / diagnostics): the whole journal filtered onto one tile as
    //Map<texelIndex, delta>.
    picks: function(J, lod, tx, ty, S){
      var out = new Map(), res = HJ.filterToTile(HJ.index(HJ.journalSources(J, S)), lod, tx, ty, S);
      if(!res) return out;
      for(var y = res.y0; y <= res.y1; y++){
        for(var x = res.x0; x <= res.x1; x++){ var i = y * S + x; if(res.sums[i] !== 0) out.set(i, res.sums[i] / res.denom); }
      }
      HJ.release(res);
      return out;
    },
    //Largest |a − b| over two journals (tests).
    maxDiff: function(A, B){
      var worst = 0, seen = new Set();
      function cmp(e1, e2){
        var n = (e1 || e2).data.length;
        for(var i = 0; i < n; i++){ var d = Math.abs((e1 ? e1.data[i] : 0) - (e2 ? e2.data[i] : 0)); if(d > worst) worst = d; }
      }
      A.forEach(function(e, id){ seen.add(id); cmp(e, B.get(id)); });
      B.forEach(function(e, id){ if(!seen.has(id)) cmp(null, e); });
      return worst;
    },

    //Zero the result's bbox and return its scratch to the pool.
    release: function(res){
      if(!res || !res.sums) return;
      var S = Math.round(Math.sqrt(res.sums.length)), sums = res.sums;
      for(var y = res.y0; y <= res.y1; y++){ var row = y * S; for(var x = res.x0; x <= res.x1; x++) sums[row + x] = 0; }
      (_pool[sums.length] || (_pool[sums.length] = [])).push(sums);
      res.sums = null;
    }
  };
  return HJ;
})();
