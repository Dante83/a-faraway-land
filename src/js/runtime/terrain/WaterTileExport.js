//WaterTileExport — sample WaterSolve fields into the per-tile RGBA payloads of the
//water tile stack (a-water/a-land-water-contract.md §2):
//
//  waterLevel  RGB = 24-bit water-surface height over verticalRange (bit-identical
//              convention to height tiles: V = round(h·16777215), big-endian R hi G mid
//              B lo), A = sqrt-encoded depth over maxDepth (0 = dry; doubles as the
//              coverage mask). Sqrt puts the depth resolution at the shoreline where
//              shoaling lives (~1 mm first step) instead of at the lake bottom.
//  waterFlow   16-bit velocity per axis, split-channel like height: R/G = world-X
//              hi/lo, B/A = world-Z hi/lo, signed over ±velocityRange with raw 32768 =
//              EXACTLY zero — still water is bit-exact still (the "lakes don't move"
//              clause), and steps at ±16 m/s are ~0.5 mm/s.
//  waterClass  R = turbulence energy (the backend cross-fade field), G = water-type
//              index, B = body (index into simulation.bodies[] + 1; 0 = none — rivers,
//              creeks, or a solve without body ids), A reserved (written 255).
//
//DRY TILES ARE OMITTED: buildTile returns null when nothing in the tile footprint is
//wet, and the exporter simply doesn't write those files — a missing water tile means
//all-dry, so the stack costs nothing over dry land.
//
//COHERENCE. Every lod of every tile samples THE SAME solve-resolution float fields,
//with a box footprint matched to its texel spacing — one derivation per producer, the
//LOD-coherence v2 rule, so coarse tiles agree with fine ones and shared edge texels of
//neighbouring tiles are identical by construction (same world position → same sample).
//
//PURE COMPUTE: typed arrays in/out, no DOM/canvas — PNG encoding is the caller's job
//(the editor rides a canvas; Node tests read the arrays directly).

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;

  //--- scalar encoders (exposed for tests and the future runtime decoder) -----------
  var E = {
    //Depth (meters) → sqrt-encoded byte over maxDepth; 0 stays exactly 0 (dry).
    depthByte: function(depthM, maxDepth){
      if(!(depthM > 0)) return 0;
      var t = Math.sqrt(Math.min(1, depthM / maxDepth));
      var b = Math.round(t * 255);
      return b < 1 ? 1 : b;                       //any real water must survive encoding
    },
    depthFromByte: function(b, maxDepth){
      var t = b / 255;
      return t * t * maxDepth;
    },
    //Velocity component (m/s) → 16-bit raw over ±range; 32768 = exactly 0.
    vel16: function(v, range){
      var raw = Math.round(v / range * 32767) + 32768;
      return raw < 0 ? 0 : (raw > 65535 ? 65535 : raw);
    },
    velFrom16: function(raw, range){
      return (raw - 32768) / 32767 * range;
    },
    //Body id (index into simulation.bodies[], -1 = none) → byte, id + 1. A world with more
    //than 254 bodies writes 0 past the 254th: "no body" is honest, a wrapped id is not.
    bodyByte: function(id){
      return (id >= 0 && id < 255) ? id + 1 : 0;
    },
    bodyFromByte: function(b){
      return b > 0 ? b - 1 : null;
    }
  };

  //Box/bilinear hybrid sampler over one solve field. Fields are cell-centred (cell i at
  //(i+0.5)/w·worldX, the BakeInputAssembler convention). When the texel footprint spans
  //at least a cell it box-averages; finer than a cell it bilinearly interpolates — so
  //LOD-0 tiles at native solve resolution read the field essentially verbatim and every
  //coarser lod is its box-filtered derivation.
  //Returns {depth, level, vx, vz, energy, type, body}: depth averaged over the whole footprint
  //(dry cells count as 0 — mass-consistent), level averaged over WET cells only (a dry
  //neighbour must not drag a shoreline surface toward 0), vel/energy over the whole
  //footprint (dry contribute 0, matching depth), type and body from the wettest cell
  //(body -1 when the solve carried none).
  function _sample(fields, wx, wz, halfX, halfZ, worldX, worldZ){
    var w = fields.w, h = fields.h;
    var cellX = worldX / w, cellZ = worldZ / h;
    var out = { depth: 0, level: 0, vx: 0, vz: 0, energy: 0, type: 0, body: -1 };
    var B = fields.body || null;

    if(halfX >= cellX * 0.5 || halfZ >= cellZ * 0.5){
      //Box: average all cells whose centre falls inside the footprint.
      var x0 = Math.max(0, Math.floor((wx - halfX) / cellX - 0.5));
      var x1 = Math.min(w - 1, Math.ceil((wx + halfX) / cellX - 0.5));
      var z0 = Math.max(0, Math.floor((wz - halfZ) / cellZ - 0.5));
      var z1 = Math.min(h - 1, Math.ceil((wz + halfZ) / cellZ - 0.5));
      var count = 0, wetCount = 0, levelSum = 0, bestDepth = 0, wetDepthSum = 0;
      for(var zz = z0; zz <= z1; zz++){
        for(var xx = x0; xx <= x1; xx++){
          var i = zz * w + xx;
          count++;
          var d = fields.depth[i];
          out.depth += d; out.vx += fields.velX[i]; out.vz += fields.velZ[i]; out.energy += fields.energy[i];
          if(d > 0){
            wetCount++; levelSum += fields.level[i]; wetDepthSum += d;
            if(d > bestDepth){ bestDepth = d; out.type = fields.type[i]; if(B) out.body = B[i]; }
          }
        }
      }
      if(!count) return out;
      out.depth /= count; out.vx /= count; out.vz /= count; out.energy /= count;
      out.wetFraction = wetCount / count;
      out.wetDepth = wetCount ? wetDepthSum / wetCount : 0;
      if(wetCount) out.level = levelSum / wetCount; else out.depth = 0;
      return out;
    }

    //Bilinear: four nearest cell centres; level weights renormalized over wet corners.
    var fx = wx / cellX - 0.5, fz = wz / cellZ - 0.5;
    if(fx < 0) fx = 0; else if(fx > w - 1) fx = w - 1;
    if(fz < 0) fz = 0; else if(fz > h - 1) fz = h - 1;
    var ix = fx | 0, iz = fz | 0;
    var jx = ix < w - 1 ? ix + 1 : ix, jz = iz < h - 1 ? iz + 1 : iz;
    var tx = fx - ix, tz = fz - iz;
    var idx = [iz * w + ix, iz * w + jx, jz * w + ix, jz * w + jx];
    var wt  = [(1 - tx) * (1 - tz), tx * (1 - tz), (1 - tx) * tz, tx * tz];
    var wetW = 0, bestW = -1;
    for(var k = 0; k < 4; k++){
      var ii = idx[k], wk = wt[k];
      var dk = fields.depth[ii];
      out.depth += dk * wk; out.vx += fields.velX[ii] * wk; out.vz += fields.velZ[ii] * wk;
      out.energy += fields.energy[ii] * wk;
      if(dk > 0){
        out.level += fields.level[ii] * wk; wetW += wk;
        if(wk > bestW){ bestW = wk; out.type = fields.type[ii]; if(B) out.body = B[ii]; }
      }
    }
    out.wetFraction = wetW;
    out.wetDepth = wetW > 0 ? out.depth / wetW : 0;
    if(wetW > 0) out.level /= wetW; else out.depth = 0;
    return out;
  }

  //The solve's bed (fields.bed, cell-centred) at a world point, bilinear.
  function _bedAt(fields, wx, wz, worldX, worldZ){
    var w = fields.w, h = fields.h, b = fields.bed;
    var fx = wx / (worldX / w) - 0.5, fz = wz / (worldZ / h) - 0.5;
    if(fx < 0) fx = 0; else if(fx > w - 1) fx = w - 1;
    if(fz < 0) fz = 0; else if(fz > h - 1) fz = h - 1;
    var ix = fx | 0, iz = fz | 0, jx = ix < w - 1 ? ix + 1 : ix, jz = iz < h - 1 ? iz + 1 : iz, tx = fx - ix, tz = fz - iz;
    return (b[iz * w + ix] * (1 - tx) + b[iz * w + jx] * tx) * (1 - tz) + (b[jz * w + ix] * (1 - tx) + b[jz * w + jx] * tx) * tz;
  }

  T.WaterTileExport = {
    encode: E,

    //Minimum sampled depth (m) that still counts as wet after filtering. Slightly
    //permissive: a texel 10% covered by 10 cm of water stays wet (shoreline feather).
    MIN_WET_DEPTH: 0.01,
    //A BOX-filtered (coarse) texel is wet only when at least this fraction of its footprint
    //is. Mean depth alone made every texel a creek touched wet: a 14 m creek 0.2 m deep marks
    //a whole 16 m lod-4 texel at 0.17 m, at the creek's level, on ground whose coincident
    //height (the height pyramid is point-sampled) is often the bank or the valley wall. On a
    //steep island those squares floated in the air from a kilometre out (a-water browser
    //round 7, 2026-09-15). A majority rule puts a coarse shoreline where the fine one is and
    //lets water narrower than half a texel drop out of the coarse levels, where it is sub-pixel.
    //Lod-0 texels keep MIN_WET_DEPTH alone (opts.lod; without it, footprints under 3 cells).
    MIN_WET_FRACTION: 0.5,
    //A lod-0 creek texel at least this wet ships its wet cells' depth (see buildTile).
    WET_DEPTH_MIN_FRACTION: 0.25,

    //Build one tile's three RGBA payloads, or null when its footprint is fully dry.
    //  fields — WaterSolve.run() output ({level, depth, velX, velZ, energy, type, body?, w, h}).
    //  opts   — { texels, tileMinX, tileMinZ, tileSpan, worldX, worldZ,
    //             maxDepth, velocityRange, lod }.
    buildTile: function(fields, opts){
      var t = opts.texels | 0;
      var span = +opts.tileSpan, minX = +opts.tileMinX, minZ = +opts.tileMinZ;
      var worldX = +opts.worldX, worldZ = +opts.worldZ;
      var maxDepth = +opts.maxDepth || 60, velRange = +opts.velocityRange || 16;
      var step = span / (t - 1);                  //edge-aligned: texel 0 ON the min edge
      var half = step * 0.5;
      var minWet = this.MIN_WET_DEPTH, minFrac = this.MIN_WET_FRACTION;
      var boxed = half >= (worldX / fields.w) * 0.5 || half >= (worldZ / fields.h) * 0.5;
      //The majority rule is for COARSE texels. A solve finer than the tiles (2048 cells over a
      //1024 m world) boxes lod 0 too, 3x3 cells a texel, and a creek one or two cells wide fell
      //under half of every footprint: 2162 river texels dropped on sunken-shores, the creek there
      //blinking in and out along its length (2026-10-25). Lod 0 keeps MIN_WET_DEPTH alone.
      var majority = boxed && (opts.lod != null ? opts.lod > 0 : half >= 1.5 * (worldX / fields.w));

      //Carved fall lips (fields.fallSites, WaterSolve 1c): a texel whose footprint straddles a
      //lip is DRY. Its wet half is the lip's water, so it held the lip's level half a texel out
      //over the face, and every consumer read a shelf of water there: a creek strip draped down
      //the cliff, a band at the brink, strands "plunging" into it (falls-lab, 2026-09-23). The
      //creek now ends at the lip and the waterfall sheet takes it from there.
      var lips = [];
      var fs = fields.fallSites || [];
      for(var li = 0; li < fs.length; li++){
        var F = fs[li], cX = worldX / fields.w, cZ = worldZ / fields.h;
        //fx/fy are in cells: scale to metres (a non-square world's cells are not square)
        var fnx = F.fx * cX, fnz = F.fy * cZ, fnl = Math.sqrt(fnx * fnx + fnz * fnz) || 1;
        lips.push({ x: (F.x + 0.5) * cX, z: (F.y + 0.5) * cZ, nx: fnx / fnl, nz: fnz / fnl,
                    across: F.halfW + (F.shoulder || 0) + half, reach: half * (Math.abs(F.fx) + Math.abs(F.fy)) });
      }
      var level = new Uint8ClampedArray(4 * t * t);
      var flow  = new Uint8ClampedArray(4 * t * t);
      var cls   = new Uint8ClampedArray(4 * t * t);
      var wet = 0;

      for(var ty = 0; ty < t; ty++){
        var wz = minZ + ty * step;
        for(var tx = 0; tx < t; tx++){
          var wx = minX + tx * step;
          var o = 4 * (ty * t + tx);
          var s = _sample(fields, wx, wz, half, half, worldX, worldZ);
          var onLip = false;
          for(var lk = 0; lk < lips.length && !onLip; lk++){
            var L = lips[lk], ddx = wx - L.x, ddz = wz - L.z;
            if(Math.abs(ddx * L.nx + ddz * L.nz) < L.reach && Math.abs(-ddx * L.nz + ddz * L.nx) <= L.across) onLip = true;
          }
          if(onLip || !(s.depth > minWet) || (majority && s.wetFraction < minFrac)){
            //Dry texel: all-zero level (A=0 is the mask), EXACT-ZERO velocity, empty class.
            flow[o] = 128; flow[o + 1] = 0; flow[o + 2] = 128; flow[o + 3] = 0;
            //(raw 32768 big-endian = 128,0 — "no velocity", not "hard -range".)
            continue;
          }
          wet++;
          //A creek about a texel wide down a slope: the wet cells in a footprint can all lie below
          //the ground at the texel itself (the bank), and their level put the surface under the
          //terrain there, a dry gap in the creek (sunken-shores 480,626: 17 cm under, 2026-10-26).
          //Flowing water stands at least its texel's depth over the ground at the texel.
          //(fields.bed: the grid the solve ran on, same units as level; lakes and sea keep theirs.)
          if(fields.bed && fields.vScale && s.body < 0 && !majority){
            var floorL = _bedAt(fields, wx, wz, worldX, worldZ) + s.depth / fields.vScale;
            if(s.level < floorL) s.level = floorL;
          }
          //A creek's BANK TEXEL carries the depth of the water in it, not that depth averaged with the
          //dry bank: a texel half over a 30 cm creek shipped 15 cm, inside a-water's 3-10 cm thin-water
          //fade, so every creek lost a texel down each side and read as a smear with no edge
          //(checkerboard-islands, 2026-12-17). Its level is already the wet cells' level, and the
          //terrain's depth test draws the waterline, as a game river's bank does. Lod 0, moving water
          //at least WET_DEPTH_MIN_FRACTION wet; the floor above keeps the footprint mean.
          if(s.body < 0 && !majority && s.wetFraction >= this.WET_DEPTH_MIN_FRACTION && s.wetDepth > s.depth) s.depth = s.wetDepth;
          var V = Math.round(Math.min(1, Math.max(0, s.level)) * 16777215);
          level[o]     = (V >> 16) & 255;
          level[o + 1] = (V >> 8) & 255;
          level[o + 2] = V & 255;
          level[o + 3] = E.depthByte(s.depth, maxDepth);
          var rx = E.vel16(s.vx, velRange), rz = E.vel16(s.vz, velRange);
          flow[o]     = (rx >> 8) & 255;
          flow[o + 1] = rx & 255;
          flow[o + 2] = (rz >> 8) & 255;
          flow[o + 3] = rz & 255;
          cls[o]     = Math.round(Math.min(1, Math.max(0, s.energy)) * 255);
          cls[o + 1] = s.type & 255;
          cls[o + 2] = E.bodyByte(s.body);
          cls[o + 3] = 255;
        }
      }
      if(!wet) return null;
      return { level: level, flow: flow, cls: cls, wetTexels: wet };
    },

    //Enumerate every {lod, x, y, minX, minZ, span} tile job for a world of the given
    //size/tiling — the exporter runs buildTile over this list and skips the nulls.
    tileJobs: function(worldX, worldZ, tileSize, maxLod){
      var jobs = [];
      for(var lod = 0; lod <= maxLod; lod++){
        var span = tileSize * Math.pow(2, lod);
        var nx = Math.max(1, Math.ceil(worldX / span));
        var ny = Math.max(1, Math.ceil(worldZ / span));
        for(var y = 0; y < ny; y++){
          for(var x = 0; x < nx; x++){
            jobs.push({ lod: lod, x: x, y: y, minX: x * span, minZ: y * span, span: span });
          }
        }
      }
      return jobs;
    }
  };
})();
