//SoundProbeBake — bake the world's ACOUSTICS into echo-engine's frozen probe field.
//
//echo-engine (the sibling spatial-audio repo) froze the artifact shape in
//core/bake/probe-contract.js: a regular 3D grid over the world where every probe carries
//the acoustic "fingerprint" of standing there — reverb decay (rt60), pre-delay, reverb
//gain, a tonal LPF cutoff, an enclosure/occlusion factor, and the dominant arrival
//direction (which way the open air is — out of the cave mouth). The runtime trilinearly
//interpolates the 8 surrounding probes; ALL the expensive geometry reasoning happens
//here, offline, exactly like the erosion/insolation bakes (same "bake offline, sample
//cheap" thesis; see HOW-IT-WORKS §4b in echo-engine).
//
//PURE COMPUTE. No DOM, no Three, no director coupling. Inputs are plain grids/arrays so
//this runs on the main thread for small maps or transfers into a Web Worker for big ones
//(the editor wraps it; the engine does not care where it runs). The caller injects the
//surface-absorption sampler so Node tests can drive it synthetically.
//
//HOW IT WORKS (v1, geometric-acoustics-lite):
//  1. VOXELIZE — a solid/air voxel grid over [0,worldX]×[minY,maxY]×[0,worldZ]: solid
//     below the terrain heightfield, solid inside every placed-object box (yaw-rotated
//     OBB). Terrain voxels remember their column's painted-surface absorption (sampled
//     via the injected absorptionAt — the same {low,mid,high} coefficients soundscape.json
//     already exports per material); object voxels remember their object's absorption.
//  2. PROBE — at every air probe, march a Fibonacci-sphere fan of rays through the voxels
//     (Amanatides–Woo DDA). Each ray either HITS a surface (distance + its absorption) or
//     ESCAPES the world (open air). That tiny census is enough to characterise the space:
//       openness   = escaped fraction        (flat open ground ≈ 0.45 — the ground eats
//                                             the down hemisphere; a sealed cave → 0)
//       enclosure  = 1 - openness/OPEN_REF   (0 in the open, →1 as the sky closes over)
//       meanFree   = mean ray path            (the room's size; escapes count maxRayDist)
//  3. DERIVE the 8 contract fields per probe from that census (Sabine-flavoured rt60 from
//     meanFree/absorption scaled by enclosure; first-reflection preDelay from the nearest
//     hit; LPF darkening from high-band absorption of the enclosing surfaces; occlusion
//     only as the space seals; arrival = mean escape direction, zeroed when the field is
//     open enough to be isotropic).
//  4. Below-ground/inside-object probes copy the nearest AIR probe above them in the same
//     column (then below, then defaults) so the runtime's trilerp near the surface never
//     blends against garbage.
//
//OUTPUT matches the frozen contract: { version:1, bounds, dims, probes } with probes a
//packed Float32Array of PROBE_FIELDS.length floats per probe, probe index x-fastest then
//y then z (idx = ix + nx*(iy + ny*iz)), field order exactly PROBE_FIELDS. echo-engine's
//B.validate accepts it as-is; its B.trilerp samples it through the getter() helper below.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;

  //Frozen mirror of echo-engine Echo.core.bake.PROBE_FIELDS — order is the wire format.
  var PROBE_FIELDS = ['rt60', 'preDelay', 'reverbGain', 'lpfCutoff', 'occlusion', 'arrivalX', 'arrivalY', 'arrivalZ'];
  var STRIDE = PROBE_FIELDS.length;

  var SPEED_OF_SOUND = 343;      //m/s (preDelay = round trip to nearest reflector)
  var OPEN_REF = 0.45;           //openness of flat open ground (down hemisphere absorbed)
  var DEFAULT_ABS = { low: 0.10, mid: 0.20, high: 0.30 };   //mirrors acoustics TABLE default

  var DEFAULTS = {
    probeSpacing:   16,     //m between probes horizontally
    probeSpacingY:  8,      //m between probe layers vertically
    maxProbesPerAxis: 160,  //hard cap on nx/nz (memory/time guard)
    maxProbeLayers: 12,     //hard cap on ny
    headroom:       24,     //m of probed air above the highest terrain/object
    voxelSize:      3,      //m — solid/air resolution the rays march through
    maxVoxels:      48e6,   //voxel budget; voxelSize grows to fit
    rayCount:       48,     //Fibonacci-sphere directions per probe
    maxRayDist:     96,     //m — beyond this a ray counts as escaped (open air)
    absGridN:       128     //surface-absorption sample resolution (per axis, capped to vx)
  };

  //--- small pure helpers ------------------------------------------------------

  function _clamp(v, lo, hi){ return v < lo ? lo : (v > hi ? hi : v); }
  function _lerp(a, b, t){ return a + (b - a) * t; }

  //Evenly-distributed unit directions (Fibonacci sphere) — the ray fan.
  function _fibonacciSphere(n){
    var dirs = new Float32Array(n * 3), golden = Math.PI * (3 - Math.sqrt(5));
    for(var i = 0; i < n; i++){
      var y = 1 - (i + 0.5) * 2 / n;               //-1..1, excludes exact poles
      var r = Math.sqrt(1 - y * y), th = golden * i;
      dirs[i * 3] = Math.cos(th) * r; dirs[i * 3 + 1] = y; dirs[i * 3 + 2] = Math.sin(th) * r;
    }
    return dirs;
  }

  //Clamped bilinear read of the normalized height grid at world (wx, wz).
  function _heightAt(grid, w, h, worldX, worldZ, wx, wz){
    var fx = wx / worldX * (w - 1), fy = wz / worldZ * (h - 1);
    if(fx < 0) fx = 0; else if(fx > w - 1) fx = w - 1;
    if(fy < 0) fy = 0; else if(fy > h - 1) fy = h - 1;
    var x0 = fx | 0, y0 = fy | 0;
    var x1 = x0 < w - 1 ? x0 + 1 : x0, y1 = y0 < h - 1 ? y0 + 1 : y0;
    var u = fx - x0, v = fy - y0;
    return grid[y0 * w + x0] * (1 - u) * (1 - v) + grid[y0 * w + x1] * u * (1 - v) +
           grid[y1 * w + x0] * (1 - u) * v       + grid[y1 * w + x1] * u * v;
  }

  //--- the bake ---------------------------------------------------------------
  //opts:
  //  grid          Float32Array w×h normalized heights [0,1] (BakeInputAssembler output)
  //  w, h          grid dimensions
  //  worldX/Z      world footprint in world units (origin 0,0 — BakeInputAssembler frame)
  //  verticalRange [lo, hi] world-Y range the normalized heights span
  //  objects       [{ x, z, y?, yaw?, sx, sy, sz, absorption?:{low,mid,high} }] — placed
  //                solid boxes in WORLD units (sx/sy/sz full extents, already scaled).
  //                y = box BOTTOM (omit → sits on the terrain at (x,z)).
  //  absorptionAt  fn(wx, wz) → {low,mid,high} | null — painted-surface absorption
  //                (editor binds getMaterialMaskAt + acoustics.resolve; null → default)
  //  absorptionGrid pre-sampled alternative to absorptionAt for Worker runs (the sampler
  //                reads live tile caches, so it can't cross the thread): { n, low, mid,
  //                high } with three Float32Array(n*n) — build via sampleAbsorptionGrid.
  //  params        overrides for DEFAULTS
  //  onProgress    fn(fraction0to1, phase)
  //run(opts) → { version, bounds, dims, probes, fields, stride, stats } | null
  T.SoundProbeBake = {

    PROBE_FIELDS: PROBE_FIELDS,
    STRIDE: STRIDE,

    run: function(opts){
      opts = opts || {};
      var grid = opts.grid, w = opts.w | 0, h = opts.h | 0;
      if(!grid || w < 2 || h < 2 || grid.length < w * h) return null;
      var worldX = +opts.worldX || 0, worldZ = +opts.worldZ || 0;
      if(!(worldX > 0) || !(worldZ > 0)) return null;
      var vr = opts.verticalRange || [0, 1];
      var yLo = +vr[0], yScale = (+vr[1] - yLo) || 1;
      var P = {}; for(var k in DEFAULTS) P[k] = (opts.params && opts.params[k] != null) ? opts.params[k] : DEFAULTS[k];
      var progress = typeof opts.onProgress === 'function' ? opts.onProgress : function(){};
      var objects = _normObjects(opts.objects, grid, w, h, worldX, worldZ, yLo, yScale);

      //--- world vertical extent: lowest terrain − a skirt, highest solid + headroom ----
      var minH = Infinity, maxH = -Infinity;
      for(var i = 0; i < w * h; i++){ var v = grid[i]; if(v < minH) minH = v; if(v > maxH) maxH = v; }
      var minY = yLo + minH * yScale - 2;
      var maxY = yLo + maxH * yScale;
      for(i = 0; i < objects.length; i++){ var ot = objects[i].y + objects[i].sy; if(ot > maxY) maxY = ot; }
      maxY += P.headroom;

      //--- probe grid dims (regular, contract frame) -----------------------------------
      var nx = _clamp(Math.round(worldX / P.probeSpacing) + 1, 2, P.maxProbesPerAxis) | 0;
      var nz = _clamp(Math.round(worldZ / P.probeSpacing) + 1, 2, P.maxProbesPerAxis) | 0;
      var ny = _clamp(Math.round((maxY - minY) / P.probeSpacingY) + 1, 2, P.maxProbeLayers) | 0;
      var bounds = { min: { x: 0, y: minY, z: 0 }, max: { x: worldX, y: maxY, z: worldZ } };

      //--- voxelize (grow voxelSize to the budget) --------------------------------------
      var vs = P.voxelSize;
      for(;;){
        var vx = Math.max(2, Math.ceil(worldX / vs)), vy = Math.max(2, Math.ceil((maxY - minY) / vs)), vz = Math.max(2, Math.ceil(worldZ / vs));
        if(vx * vy * vz <= P.maxVoxels) break;
        vs *= 1.26;   //~2× volume per step
      }
      //solid: 0 = air, 1 = terrain, 2+k = objects[k]
      var solid = new Uint8Array(vx * vy * vz);
      var objAbs = [DEFAULT_ABS, DEFAULT_ABS];   //index parity: solid value → absorption (0/1 placeholders)
      for(i = 0; i < objects.length; i++) objAbs.push(objects[i].absorption || DEFAULT_ABS);

      //Terrain fill, column-major: everything below the surface is solid rock/soil.
      var cz, cx, cy;
      for(cz = 0; cz < vz; cz++){
        for(cx = 0; cx < vx; cx++){
          var wxc = (cx + 0.5) * vs, wzc = (cz + 0.5) * vs;
          var ty = yLo + _heightAt(grid, w, h, worldX, worldZ, wxc, wzc) * yScale;
          var top = Math.min(vy, Math.ceil((ty - minY) / vs));
          var base = cz * vy * vx;   //index layout: (cz * vy + cy) * vx + cx
          for(cy = 0; cy < top; cy++) solid[base + cy * vx + cx] = 1;
        }
        if((cz & 31) === 0) progress(0.02 + 0.18 * cz / vz, 'voxelize');
      }
      //Object fill: yaw-rotated OBBs, tested at voxel centers inside their AABB.
      for(i = 0; i < objects.length; i++){
        _fillObject(solid, vx, vy, vz, vs, minY, objects[i], 2 + i > 255 ? 255 : 2 + i);
      }

      //Painted-surface absorption, sampled once at a coarse grid (nearest-looked-up per
      //column at hit time — getMaterialMaskAt is a tile read; don't do it 260k times).
      //Worker runs pass the grid in pre-sampled (absorptionGrid); main-thread runs may
      //hand the sampler itself (absorptionAt).
      var an, absLow, absMid, absHigh;
      var pre = opts.absorptionGrid;
      if(pre && pre.n >= 2 && pre.low && pre.mid && pre.high){
        an = pre.n | 0; absLow = pre.low; absMid = pre.mid; absHigh = pre.high;
      } else {
        an = Math.min(P.absGridN, vx, vz) | 0; if(an < 2) an = 2;
        var g2 = T.SoundProbeBake.sampleAbsorptionGrid(opts.absorptionAt, an, worldX, worldZ);
        absLow = g2.low; absMid = g2.mid; absHigh = g2.high;
      }
      progress(0.25, 'voxelize');

      //--- march ------------------------------------------------------------------------
      var dirs = _fibonacciSphere(P.rayCount | 0), N = P.rayCount | 0;
      var probes = new Float32Array(nx * ny * nz * STRIDE);
      var solidProbe = new Uint8Array(nx * ny * nz);
      var sx = nx > 1 ? worldX / (nx - 1) : 0, sy = ny > 1 ? (maxY - minY) / (ny - 1) : 0, sz = nz > 1 ? worldZ / (nz - 1) : 0;
      var maxSteps = Math.ceil(P.maxRayDist / vs) + 2;

      var iz, iy, ix;
      for(iz = 0; iz < nz; iz++){
        for(iy = 0; iy < ny; iy++){
          for(ix = 0; ix < nx; ix++){
            var px = ix * sx, py = minY + iy * sy, pz = iz * sz;
            var pIdx = ix + nx * (iy + ny * iz);
            //Probe inside solid? Fill later from the column's air.
            var pvx = _clamp((px / vs) | 0, 0, vx - 1), pvy = _clamp(((py - minY) / vs) | 0, 0, vy - 1), pvz = _clamp((pz / vs) | 0, 0, vz - 1);
            if(solid[(pvz * vy + pvy) * vx + pvx]){ solidProbe[pIdx] = 1; continue; }

            var esc = 0, sumDist = 0, minHit = Infinity;
            var sLow = 0, sMid = 0, sHigh = 0, hits = 0;
            var eDirX = 0, eDirY = 0, eDirZ = 0;
            for(var r = 0; r < N; r++){
              var dist = _march(solid, vx, vy, vz, vs, minY, px, py, pz,
                                dirs[r * 3], dirs[r * 3 + 1], dirs[r * 3 + 2], P.maxRayDist, maxSteps);
              if(dist < 0){   //escaped (left the world or exceeded maxRayDist)
                esc++; sumDist += P.maxRayDist;
                eDirX += dirs[r * 3]; eDirY += dirs[r * 3 + 1]; eDirZ += dirs[r * 3 + 2];
              } else {
                hits++;
                sumDist += dist;
                if(dist < minHit) minHit = dist;
                //Absorption of what we hit: object boxes carry their own; terrain reads
                //the painted-surface grid at the hit column.
                var hv = _lastHitValue;
                if(hv >= 2){
                  var oa = objAbs[hv] || DEFAULT_ABS;
                  sLow += oa.low; sMid += oa.mid; sHigh += oa.high;
                } else {
                  var hx = _clamp((_lastHitX / worldX * an) | 0, 0, an - 1);
                  var hz = _clamp((_lastHitZ / worldZ * an) | 0, 0, an - 1);
                  var hAi = hz * an + hx;
                  sLow += absLow[hAi]; sMid += absMid[hAi]; sHigh += absHigh[hAi];
                }
              }
            }

            var openness = esc / N;
            var meanFree = sumDist / N;
            var aMid  = hits ? sMid / hits : DEFAULT_ABS.mid;
            var aHigh = hits ? sHigh / hits : DEFAULT_ABS.high;
            var enclosure = _clamp(1 - openness / OPEN_REF, 0, 1);

            //Sabine on the mean-free-path sphere (V/S = r/3 → rt60 ≈ 0.054·r/α), gated
            //hard by enclosure so open ground stays dry however big meanFree gets.
            var rt60 = _clamp(0.054 * meanFree / Math.max(aMid, 0.02), 0.05, 6) * Math.pow(enclosure, 1.5);
            if(rt60 < 0.05) rt60 = 0.05;
            var preDelay = hits ? _clamp(2 * minHit / SPEED_OF_SOUND, 0.002, 0.12) : 0.02;
            var reverbGain = _clamp(enclosure * (1 - aMid), 0, 1);
            var lpf = _lerp(20000, _lerp(20000, 1500, aHigh), enclosure);
            var occlusion = _clamp(1 - openness / 0.25, 0, 1);

            var o = pIdx * STRIDE;
            probes[o] = rt60; probes[o + 1] = preDelay; probes[o + 2] = reverbGain;
            probes[o + 3] = lpf; probes[o + 4] = occlusion;
            //Arrival: the dominant open direction (out of the cave mouth). Isotropic/open
            //spaces carry the zero vector = "no dominant direction".
            if(esc > 0 && openness < 0.4){
              var el = Math.sqrt(eDirX * eDirX + eDirY * eDirY + eDirZ * eDirZ);
              if(el > 1e-6){ probes[o + 5] = eDirX / el; probes[o + 6] = eDirY / el; probes[o + 7] = eDirZ / el; }
            }
          }
        }
        progress(0.25 + 0.7 * (iz + 1) / nz, 'probe');
      }

      //--- fill solid probes from their column's air (above, then below, then defaults) --
      for(iz = 0; iz < nz; iz++) for(ix = 0; ix < nx; ix++){
        for(iy = 0; iy < ny; iy++){
          var idx = ix + nx * (iy + ny * iz);
          if(!solidProbe[idx]) continue;
          var src = -1;
          for(var uy = iy + 1; uy < ny; uy++){ var u = ix + nx * (uy + ny * iz); if(!solidProbe[u]){ src = u; break; } }
          if(src < 0) for(var dy = iy - 1; dy >= 0; dy--){ var dn = ix + nx * (dy + ny * iz); if(!solidProbe[dn]){ src = dn; break; } }
          var oD = idx * STRIDE;
          if(src >= 0){
            var oS = src * STRIDE;
            for(var f = 0; f < STRIDE; f++) probes[oD + f] = probes[oS + f];
          } else {   //a fully-solid column: inert, sealed defaults
            probes[oD] = 0.05; probes[oD + 1] = 0.02; probes[oD + 2] = 0;
            probes[oD + 3] = 20000; probes[oD + 4] = 1;
          }
        }
      }
      progress(1, 'done');

      return {
        version: 1,
        bounds: bounds,
        dims: { nx: nx, ny: ny, nz: nz },
        probes: probes,
        fields: PROBE_FIELDS.slice(),
        stride: STRIDE,
        stats: { voxelSize: vs, voxels: vx * vy * vz, rayCount: N }
      };
    },

    //Pre-sample the painted-surface absorption into transferable grids (for Worker runs;
    //the sampler reads live tile caches so it must run on the main thread).
    sampleAbsorptionGrid: function(absorptionAt, n, worldX, worldZ){
      n = n | 0; if(n < 2) n = 2;
      var low = new Float32Array(n * n), mid = new Float32Array(n * n), high = new Float32Array(n * n);
      var fn = typeof absorptionAt === 'function' ? absorptionAt : null;
      for(var cz = 0; cz < n; cz++){
        for(var cx = 0; cx < n; cx++){
          var a = fn ? fn((cx + 0.5) / n * worldX, (cz + 0.5) / n * worldZ) : null;
          if(!a) a = DEFAULT_ABS;
          var i = cz * n + cx;
          low[i] = a.low; mid[i] = a.mid; high[i] = a.high;
        }
      }
      return { n: n, low: low, mid: mid, high: high };
    },

    //Scalar-field getter for one contract field, shaped for echo-engine's B.trilerp:
    //getter(result, 'rt60') → fn(ix,iy,iz) → value.
    getter: function(result, fieldName){
      var f = PROBE_FIELDS.indexOf(fieldName);
      if(f < 0 || !result) return null;
      var probes = result.probes, nx = result.dims.nx, ny = result.dims.ny;
      return function(ix, iy, iz){ return probes[(ix + nx * (iy + ny * iz)) * STRIDE + f]; };
    }
  };

  //--- ray march (Amanatides–Woo DDA) — returns hit distance, or -1 = escaped ---------
  //Hit details ride module-locals (single-threaded bake; avoids per-ray allocations).
  var _lastHitValue = 0, _lastHitX = 0, _lastHitZ = 0;
  function _march(solid, vx, vy, vz, vs, minY, px, py, pz, dx, dy, dz, maxDist, maxSteps){
    //Current voxel.
    var ix = (px / vs) | 0, iy = ((py - minY) / vs) | 0, iz = (pz / vs) | 0;
    if(ix < 0 || iy < 0 || iz < 0 || ix >= vx || iy >= vy || iz >= vz) return -1;
    var stepX = dx > 0 ? 1 : -1, stepY = dy > 0 ? 1 : -1, stepZ = dz > 0 ? 1 : -1;
    var INF = Infinity;
    var tDeltaX = dx !== 0 ? Math.abs(vs / dx) : INF;
    var tDeltaY = dy !== 0 ? Math.abs(vs / dy) : INF;
    var tDeltaZ = dz !== 0 ? Math.abs(vs / dz) : INF;
    var bx = ix * vs, by = minY + iy * vs, bz = iz * vs;   //voxel min corner
    var tMaxX = dx !== 0 ? ((dx > 0 ? bx + vs - px : px - bx) / Math.abs(dx)) : INF;
    var tMaxY = dy !== 0 ? ((dy > 0 ? by + vs - py : py - by) / Math.abs(dy)) : INF;
    var tMaxZ = dz !== 0 ? ((dz > 0 ? bz + vs - pz : pz - bz) / Math.abs(dz)) : INF;
    var t = 0;
    for(var s = 0; s < maxSteps; s++){
      //Advance to the next voxel boundary.
      if(tMaxX <= tMaxY && tMaxX <= tMaxZ){ t = tMaxX; tMaxX += tDeltaX; ix += stepX; }
      else if(tMaxY <= tMaxZ){ t = tMaxY; tMaxY += tDeltaY; iy += stepY; }
      else { t = tMaxZ; tMaxZ += tDeltaZ; iz += stepZ; }
      if(t > maxDist) return -1;
      if(ix < 0 || ix >= vx || iz < 0 || iz >= vz || iy >= vy) return -1;   //left the world = open air
      if(iy < 0) { _lastHitValue = 1; _lastHitX = px + dx * t; _lastHitZ = pz + dz * t; return t; }  //under the world skirt = ground
      var v = solid[(iz * vy + iy) * vx + ix];
      if(v){
        _lastHitValue = v;
        _lastHitX = px + dx * t; _lastHitZ = pz + dz * t;
        return t;
      }
    }
    return -1;
  }

  //--- object plumbing ----------------------------------------------------------------
  //Normalise caller boxes: resolve resting height from the terrain when y is omitted.
  function _normObjects(objects, grid, w, h, worldX, worldZ, yLo, yScale){
    if(!objects || !objects.length) return [];
    var out = [];
    for(var i = 0; i < objects.length; i++){
      var ob = objects[i];
      if(!ob || !(ob.sx > 0) || !(ob.sy > 0) || !(ob.sz > 0)) continue;
      var y = ob.y != null ? +ob.y : (yLo + _heightAt(grid, w, h, worldX, worldZ, +ob.x || 0, +ob.z || 0) * yScale);
      out.push({ x: +ob.x || 0, z: +ob.z || 0, y: y, yaw: +ob.yaw || 0,
                 sx: +ob.sx, sy: +ob.sy, sz: +ob.sz, absorption: ob.absorption || null });
    }
    return out;
  }

  //Stamp one yaw-rotated OBB into the voxel grid (voxel-center point test).
  function _fillObject(solid, vx, vy, vz, vs, minY, ob, value){
    var cosY = Math.cos(-ob.yaw), sinY = Math.sin(-ob.yaw);
    var hx = ob.sx / 2, hz = ob.sz / 2;
    var rad = Math.sqrt(hx * hx + hz * hz);   //conservative XZ AABB of the rotated box
    var x0 = Math.max(0, ((ob.x - rad) / vs) | 0), x1 = Math.min(vx - 1, Math.ceil((ob.x + rad) / vs));
    var z0 = Math.max(0, ((ob.z - rad) / vs) | 0), z1 = Math.min(vz - 1, Math.ceil((ob.z + rad) / vs));
    var y0 = Math.max(0, ((ob.y - minY) / vs) | 0), y1 = Math.min(vy - 1, Math.ceil((ob.y + ob.sy - minY) / vs));
    for(var cz = z0; cz <= z1; cz++){
      for(var cx = x0; cx <= x1; cx++){
        var lx = (cx + 0.5) * vs - ob.x, lz = (cz + 0.5) * vs - ob.z;
        var rx = lx * cosY - lz * sinY, rz = lx * sinY + lz * cosY;   //into box-local frame
        if(rx < -hx || rx > hx || rz < -hz || rz > hz) continue;
        for(var cy = y0; cy <= y1; cy++){
          var wy = minY + (cy + 0.5) * vs;
          if(wy < ob.y || wy > ob.y + ob.sy) continue;
          solid[(cz * vy + cy) * vx + cx] = value;
        }
      }
    }
  }

})();
