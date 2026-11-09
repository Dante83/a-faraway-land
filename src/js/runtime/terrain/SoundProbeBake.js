//SoundProbeBake — bake the world's ACOUSTICS into echo-engine's probe field (contract v2).
//
//echo-engine (the sibling spatial-audio repo) defines the artifact shape in
//core/bake/probe-contract.js: a regular 3D grid over the world where every probe carries
//the acoustic "fingerprint" of standing there — per-band reverb decay (rt60 low/mid/high),
//pre-delay, reverb gain, echo character (specular slapback ↔ diffuse wash), per-band
//occlusion (bass leaks through thin walls), and the dominant arrival direction (which way
//the open air is — out of the cave mouth). The runtime trilinearly interpolates the 8
//surrounding probes; ALL the expensive geometry reasoning happens here, offline, exactly
//like the erosion/insolation bakes (same "bake offline, sample cheap" thesis).
//
//PURE COMPUTE. No DOM, no Three, no director coupling. Inputs are plain grids/arrays so
//this runs on the main thread for small maps or transfers into a Web Worker for big ones
//(the editor wraps it; the engine does not care where it runs). The caller injects the
//surface-acoustics sampler so Node tests can drive it synthetically.
//
//HOW IT WORKS (v2, ABRDF-lite geometric acoustics):
//  1. VOXELIZE — a solid/air voxel grid over [0,worldX]×[minY,maxY]×[0,worldZ]: solid
//     below the terrain heightfield, solid inside every placed-object box (yaw-rotated
//     OBB). Terrain voxels read their column's painted-surface acoustics at hit time
//     (absorption {low,mid,high} + scattering + transmission {low,mid,high}); object
//     voxels use their object's own acoustics.
//  2. PROBE — at every air probe, march a Fibonacci-sphere fan of rays through the voxels
//     (Amanatides–Woo DDA), now with BOUNCES: on a hit each ray loses per-band energy to
//     the surface's absorption, then relaunches — SPECULAR off the crossed voxel face
//     with probability (1−scattering), else cosine-hemisphere DIFFUSE (deterministic
//     mulberry32, seeded per probe+ray, so bakes are byte-reproducible). Rays terminate
//     on escape, after maxBounces, or when their loudest band falls under energyCutoff.
//     On every hit a TRANSMITTED branch also probes straight through the solid run: the
//     energy that survives pow(transmission, thickness_m) counts as leaked-to-outside —
//     that is how a thin wooden wall passes bass while a mountain stays sealed.
//     The census per probe:
//       openness   = primary-ray escaped fraction   (pure geometry: flat open ground
//                                                    ≈ 0.45, a sealed cave → 0)
//       escE[band] = energy escaping per band, any path (bounces + transmission leaks)
//       meanFree   = mean primary path               (the room's size)
//       aBand      = energy-weighted mean absorption of every surface seen
//       sBar       = energy-weighted mean scattering of every surface seen
//  3. DERIVE the 12 contract fields per probe: Sabine-flavoured per-band rt60 from
//     meanFree/aBand gated by enclosure; first-reflection preDelay from the nearest
//     primary hit; reverbGain from enclosure×(1−aMid); echoDensity = sBar (0 = every wall
//     is a mirror → the runtime builds a sparse-tap early pattern, 1 = diffusing surfaces
//     → dense wash); per-band occlusion from escE (bass-transparent walls give occLow <
//     occHigh); arrival = mean primary-escape direction, zeroed when the field is open
//     enough to be isotropic.
//  4. Below-ground/inside-object probes copy the nearest AIR probe above them in the same
//     column (then below, then defaults) so the runtime's trilerp near the surface never
//     blends against garbage.
//
//OUTPUT matches the v2 contract: { version:2, bounds, dims, probes } with probes a packed
//Float32Array of PROBE_FIELDS.length floats per probe, probe index x-fastest then y then
//z (idx = ix + nx*(iy + ny*iz)), field order exactly PROBE_FIELDS. echo-engine's
//B.validate accepts it as-is; its B.trilerp samples it through the getter() helper below.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;

  //Mirror of echo-engine Echo.core.bake.PROBE_FIELDS (v2) — order is the wire format.
  var PROBE_FIELDS = ['rt60Low', 'rt60Mid', 'rt60High', 'preDelay', 'reverbGain', 'echoDensity',
                      'occLow', 'occMid', 'occHigh', 'arrivalX', 'arrivalY', 'arrivalZ'];
  var STRIDE = PROBE_FIELDS.length;
  var VERSION = 2;

  var SPEED_OF_SOUND = 343;      //m/s (preDelay = round trip to nearest reflector)
  var OPEN_REF = 0.45;           //openness of flat open ground (down hemisphere absorbed)
  var ESC_REF = 0.25;            //escaped-energy fraction below which a probe reads occluded
  //Occlusion is a DIRECT/EARLY-path percept: a reflective room with one open side must
  //still read enclosed even though most bounced energy eventually finds the mouth. Each
  //bounce's escape (and transmission leak) therefore counts a quarter of the previous
  //one's — primary escapes full, 1-bounce ×0.25, 2-bounce ×0.0625.
  var BOUNCE_ESC_CREDIT = 0.25;
  //Mirrors the acoustics TABLE default row (absorption + scattering + transmission).
  var DEFAULT_ACOUSTICS = {
    absorption:   { low: 0.10, mid: 0.20, high: 0.30 },
    scattering:   0.40,
    transmission: { low: 0.10, mid: 0.05, high: 0.02 }
  };

  //TWO KINDS OF KNOB, and the difference is the whole story when tuning a bake:
  //
  //  TIME-ONLY (rayCount, maxBounces, voxelSize, maxRayDist, energyCutoff, absGridN)
  //    Cost is bake seconds. They do NOT change the size of what ships — the artifact is a
  //    fixed grid of 12 floats per probe no matter how carefully each probe was measured.
  //    Raise these freely: more rays is a better-integrated answer at the same file size.
  //
  //  BYTES (probeSpacing, probeSpacingY, maxProbesPerAxis, maxProbeLayers)
  //    Probe COUNT is cubic and every probe is 48 bytes in soundscape-probes.bin, which the
  //    browser downloads. The default grid is already ~14.7 MB. This is what the caps are
  //    defending, and why they can't simply be lifted.
  //
  //The caps also mean probeSpacing is ADVISORY, not a promise: on a world wider than
  //maxProbesPerAxis × probeSpacing the clamp wins and the real spacing is worldX/(nx−1).
  //planGrid() reports what you actually get — always show that, never the requested value.
  var DEFAULTS = {
    probeSpacing:   16,     //m between probes horizontally (ADVISORY — see planGrid)
    probeSpacingY:  8,      //m between probe layers vertically (ADVISORY)
    maxProbesPerAxis: 160,  //hard cap on nx/nz (SHIPPED-SIZE guard, not a time guard)
    maxProbeLayers: 12,     //hard cap on ny
    headroom:       24,     //m of probed air above the highest terrain/object
    voxelSize:      3,      //m — solid/air resolution the rays march through
    maxVoxels:      48e6,   //voxel budget; voxelSize grows to fit
    rayCount:       48,     //Fibonacci-sphere directions per probe
    maxRayDist:     96,     //m — beyond this a ray counts as escaped (open air)
    maxBounces:     3,      //reflection relaunches per ray (0 = v1-style first-hit census)
    energyCutoff:   0.05,   //ray dies when its loudest band drops below this
    maxThickness:   24,     //m — transmission gives up beyond this solid run (sealed)
    absGridN:       128     //surface-acoustics sample resolution (per axis, capped to vx)
  };

  //--- small pure helpers ------------------------------------------------------

  function _clamp(v, lo, hi){ return v < lo ? lo : (v > hi ? hi : v); }

  //Merge caller params over DEFAULTS. One place, so run() and planGrid() can never disagree
  //about what a given params object means.
  function _mergeParams(params){
    var P = {};
    for(var k in DEFAULTS) P[k] = (params && params[k] != null) ? params[k] : DEFAULTS[k];
    return P;
  }

  //THE probe-grid sizing rule, extracted so the editor can show the true cost of a setting
  //BEFORE spending minutes on a bake — and, more importantly, so the number it shows is
  //produced by the same code the bake runs. run() calls this too.
  //
  //  worldX/worldZ  world footprint (m)
  //  spanY          vertical extent the probes must cover (m)
  //Returns the real grid, the SPACING YOU ACTUALLY GET (which is not what you asked for once
  //a cap bites), the shipped byte size, and which axes were clamped.
  ALand.runtime.terrain = ALand.runtime.terrain || {};
  function planGrid(worldX, worldZ, spanY, params){
    var P = _mergeParams(params);
    var wantX = Math.round(worldX / P.probeSpacing) + 1;
    var wantZ = Math.round(worldZ / P.probeSpacing) + 1;
    var wantY = Math.round(spanY / P.probeSpacingY) + 1;
    var nx = _clamp(wantX, 2, P.maxProbesPerAxis) | 0;
    var nz = _clamp(wantZ, 2, P.maxProbesPerAxis) | 0;
    var ny = _clamp(wantY, 2, P.maxProbeLayers) | 0;
    var count = nx * ny * nz;
    return {
      nx: nx, ny: ny, nz: nz,
      count: count,
      bytes: count * STRIDE * 4,
      //What the world actually gets between probes — trilerp happens across THIS, so a
      //feature smaller than it cannot be represented at all.
      spacingX: nx > 1 ? worldX / (nx - 1) : worldX,
      spacingZ: nz > 1 ? worldZ / (nz - 1) : worldZ,
      spacingY: ny > 1 ? spanY / (ny - 1) : spanY,
      //True when a cap overrode the requested spacing — the editor must say so, because
      //otherwise turning probeSpacing down appears to do nothing.
      clampedXZ: wantX > P.maxProbesPerAxis || wantZ > P.maxProbesPerAxis,
      clampedY: wantY > P.maxProbeLayers,
      rayCount: P.rayCount, maxBounces: P.maxBounces
    };
  }

  //Evenly-distributed unit directions (Fibonacci sphere) — the primary ray fan.
  function _fibonacciSphere(n){
    var dirs = new Float32Array(n * 3), golden = Math.PI * (3 - Math.sqrt(5));
    for(var i = 0; i < n; i++){
      var y = 1 - (i + 0.5) * 2 / n;               //-1..1, excludes exact poles
      var r = Math.sqrt(1 - y * y), th = golden * i;
      dirs[i * 3] = Math.cos(th) * r; dirs[i * 3 + 1] = y; dirs[i * 3 + 2] = Math.sin(th) * r;
    }
    return dirs;
  }

  //Deterministic per-probe/ray RNG (mulberry32) — bounce directions must reproduce
  //byte-identically across runs and across the worker/inline paths.
  function _mulberry32(seed){
    var a = (seed >>> 0) || 1;
    return function(){
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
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
  //  objects       [{ x, z, y?, yaw?, sx, sy, sz, acoustics?:{absorption,scattering,
  //                transmission} | absorption?:{low,mid,high} }] — placed solid boxes in
  //                WORLD units (sx/sy/sz full extents, already scaled). y = box BOTTOM
  //                (omit → sits on the terrain at (x,z)). The old absorption-only shape
  //                still works (scattering/transmission fall back to the defaults).
  //  acousticsAt   fn(wx, wz) → {absorption:{low,mid,high}, scattering, transmission:
  //                {low,mid,high}} | null — painted-surface acoustics (editor binds
  //                getMaterialMaskAt + acoustics.resolveAcoustics; null → default)
  //  acousticGrid  pre-sampled alternative for Worker runs (the sampler reads live tile
  //                caches, so it can't cross the thread): { n, absLow, absMid, absHigh,
  //                scatter, transLow, transMid, transHigh } — build via sampleAcousticGrid.
  //  params        overrides for DEFAULTS
  //  onProgress    fn(fraction0to1, phase)
  //run(opts) → { version, bounds, dims, probes, fields, stride, stats } | null
  T.SoundProbeBake = {

    PROBE_FIELDS: PROBE_FIELDS,
    STRIDE: STRIDE,
    VERSION: VERSION,
    DEFAULTS: DEFAULTS,
    planGrid: planGrid,

    //Named quality settings. The two axes are deliberately kept apart, because they are paid
    //for in different currencies (see the DEFAULTS header):
    //
    //  rays/bounces  → BAKE TIME. Free at runtime; the artifact is identical in size, just
    //                  measured better. This is the cheap dial — 1024 rays ships the same
    //                  bytes as 48.
    //  spacing/caps  → SHIPPED BYTES, cubically. This is the dial that decides whether a
    //                  hill or a cave can be REPRESENTED at all, and the one to spend
    //                  carefully.
    //
    //Ray counts are Monte-Carlo samples of a sphere, so error falls as 1/√N: 48→192 halves
    //the noise, 48→1024 quarters it. Past ~1024 the remaining error is the voxel grid and
    //the probe spacing, not the rays — which is why the top preset also spends on both.
    //Presets therefore ramp RAYS hard and probe density gently — the opposite of the naive
    //"turn everything up" — so even the top preset stays inside a downloadable artifact.
    //Probe caps here keep the worst case near ~28 MB; going further is a deliberate act via
    //custom params, not something a preset should do to you by accident.
    QUALITY: {
      draft:    { rayCount: 48,   maxBounces: 1, probeSpacing: 24, probeSpacingY: 12,
                  maxProbesPerAxis: 96,  maxProbeLayers: 8,  voxelSize: 4 },
      normal:   { rayCount: 256,  maxBounces: 3, probeSpacing: 16, probeSpacingY: 8,
                  maxProbesPerAxis: 160, maxProbeLayers: 12, voxelSize: 3 },
      high:     { rayCount: 1024, maxBounces: 4, probeSpacing: 12, probeSpacingY: 6,
                  maxProbesPerAxis: 176, maxProbeLayers: 14, voxelSize: 2.5 },
      ultra:    { rayCount: 4096, maxBounces: 6, probeSpacing: 8,  probeSpacingY: 5,
                  maxProbesPerAxis: 192, maxProbeLayers: 16, voxelSize: 2 }
    },

    //Rough relative bake cost of a plan, in "primary ray launches × bounce depth". Only
    //meaningful as a RATIO (the editor turns it into a time estimate by dividing the last
    //real bake's duration by its own cost), which is the only honest way to predict this —
    //it depends entirely on the machine.
    costOf: function(plan){
      return plan.count * plan.rayCount * Math.max(1, plan.maxBounces);
    },

    run: function(opts){
      opts = opts || {};
      var grid = opts.grid, w = opts.w | 0, h = opts.h | 0;
      if(!grid || w < 2 || h < 2 || grid.length < w * h) return null;
      var worldX = +opts.worldX || 0, worldZ = +opts.worldZ || 0;
      if(!(worldX > 0) || !(worldZ > 0)) return null;
      var vr = opts.verticalRange || [0, 1];
      var yLo = +vr[0], yScale = (+vr[1] - yLo) || 1;
      var P = _mergeParams(opts.params);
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
      //Same planGrid() the editor's cost readout calls, so the two can never disagree.
      var plan = planGrid(worldX, worldZ, maxY - minY, P);
      var nx = plan.nx, nz = plan.nz, ny = plan.ny;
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
      var objAc = [DEFAULT_ACOUSTICS, DEFAULT_ACOUSTICS];   //index parity: solid value → acoustics
      for(i = 0; i < objects.length; i++) objAc.push(objects[i].acoustics || DEFAULT_ACOUSTICS);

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

      //Painted-surface acoustics, sampled once at a coarse grid (nearest-looked-up per
      //column at hit time — getMaterialMaskAt is a tile read; don't do it 260k times).
      //Worker runs pass the grid in pre-sampled (acousticGrid); main-thread runs may hand
      //the sampler itself (acousticsAt).
      var an, gAbsL, gAbsM, gAbsH, gScat, gTrL, gTrM, gTrH;
      var pre = opts.acousticGrid;
      if(pre && pre.n >= 2 && pre.absLow && pre.scatter && pre.transLow){
        an = pre.n | 0;
        gAbsL = pre.absLow; gAbsM = pre.absMid; gAbsH = pre.absHigh;
        gScat = pre.scatter; gTrL = pre.transLow; gTrM = pre.transMid; gTrH = pre.transHigh;
      } else {
        an = Math.min(P.absGridN, vx, vz) | 0; if(an < 2) an = 2;
        var g2 = T.SoundProbeBake.sampleAcousticGrid(opts.acousticsAt, an, worldX, worldZ);
        gAbsL = g2.absLow; gAbsM = g2.absMid; gAbsH = g2.absHigh;
        gScat = g2.scatter; gTrL = g2.transLow; gTrM = g2.transMid; gTrH = g2.transHigh;
      }
      progress(0.25, 'voxelize');

      //--- march ------------------------------------------------------------------------
      var dirs = _fibonacciSphere(P.rayCount | 0), N = P.rayCount | 0;
      var probes = new Float32Array(nx * ny * nz * STRIDE);
      var solidProbe = new Uint8Array(nx * ny * nz);
      var sx = nx > 1 ? worldX / (nx - 1) : 0, sy = ny > 1 ? (maxY - minY) / (ny - 1) : 0, sz = nz > 1 ? worldZ / (nz - 1) : 0;
      var maxSteps = Math.ceil(P.maxRayDist / vs) + 2;
      var maxBounces = Math.max(0, P.maxBounces | 0), eCut = +P.energyCutoff || 0.05;
      var thickSteps = Math.max(1, Math.ceil(P.maxThickness / vs));

      //Per-hit surface acoustics lookup (object value ≥ 2 → the object's own; terrain →
      //the painted grid at the hit column). Writes into the shared _surf scratch.
      var _surf = { aL: 0, aM: 0, aH: 0, sc: 0, tL: 0, tM: 0, tH: 0 };
      function surfAt(hitValue, hx, hz){
        if(hitValue >= 2){
          var oa = objAc[hitValue] || DEFAULT_ACOUSTICS;
          var ab = oa.absorption || DEFAULT_ACOUSTICS.absorption;
          var tr = oa.transmission || DEFAULT_ACOUSTICS.transmission;
          _surf.aL = ab.low; _surf.aM = ab.mid; _surf.aH = ab.high;
          _surf.sc = (oa.scattering != null) ? oa.scattering : DEFAULT_ACOUSTICS.scattering;
          _surf.tL = tr.low; _surf.tM = tr.mid; _surf.tH = tr.high;
        } else {
          var gx = _clamp((hx / worldX * an) | 0, 0, an - 1);
          var gz = _clamp((hz / worldZ * an) | 0, 0, an - 1);
          var gi = gz * an + gx;
          _surf.aL = gAbsL[gi]; _surf.aM = gAbsM[gi]; _surf.aH = gAbsH[gi];
          _surf.sc = gScat[gi];
          _surf.tL = gTrL[gi]; _surf.tM = gTrM[gi]; _surf.tH = gTrH[gi];
        }
      }

      var iz, iy, ix;
      for(iz = 0; iz < nz; iz++){
        for(iy = 0; iy < ny; iy++){
          for(ix = 0; ix < nx; ix++){
            var px = ix * sx, py = minY + iy * sy, pz = iz * sz;
            var pIdx = ix + nx * (iy + ny * iz);
            //Probe inside solid? Fill later from the column's air.
            var pvx = _clamp((px / vs) | 0, 0, vx - 1), pvy = _clamp(((py - minY) / vs) | 0, 0, vy - 1), pvz = _clamp((pz / vs) | 0, 0, vz - 1);
            if(solid[(pvz * vy + pvy) * vx + pvx]){ solidProbe[pIdx] = 1; continue; }

            var esc = 0, sumDist = 0, minHit = Infinity, hits = 0;
            var escL = 0, escM = 0, escH = 0;                   //escaped ENERGY per band
            var absSumL = 0, absSumM = 0, absSumH = 0;          //energy-weighted surface absorption
            var scatSum = 0, seenW = 0;                         //energy-weighted surface scattering
            var eDirX = 0, eDirY = 0, eDirZ = 0;
            var rng = _mulberry32((pIdx * 2654435761) ^ 0x9e3779b9);

            for(var r = 0; r < N; r++){
              var ox = px, oy = py, oz = pz;
              var dx = dirs[r * 3], dy = dirs[r * 3 + 1], dz = dirs[r * 3 + 2];
              var eL = 1, eM = 1, eH = 1, credit = 1;
              for(var b = 0; b <= maxBounces; b++){
                var dist = _march(solid, vx, vy, vz, vs, minY, ox, oy, oz, dx, dy, dz, P.maxRayDist, maxSteps);
                if(dist < 0){   //escaped (left the world or exceeded maxRayDist)
                  escL += eL * credit; escM += eM * credit; escH += eH * credit;
                  if(b === 0){
                    esc++; sumDist += P.maxRayDist;
                    eDirX += dx; eDirY += dy; eDirZ += dz;
                  }
                  break;
                }
                //Primary-segment census: room size + first-reflection timing.
                if(b === 0){
                  hits++;
                  sumDist += dist;
                  if(dist < minHit) minHit = dist;
                }
                surfAt(_lastHitValue, _lastHitX, _lastHitZ);
                //Surface census, weighted by the energy arriving at it (mid band as the
                //perceptual anchor): what the probe "hears the walls made of".
                var wgt = eM;
                absSumL += _surf.aL * wgt; absSumM += _surf.aM * wgt; absSumH += _surf.aH * wgt;
                scatSum += _surf.sc * wgt; seenW += wgt;
                //TRANSMITTED branch (occlusion census only, never reverb): energy that
                //survives the solid run behind this face leaks toward "outside".
                if(_surf.tL > 0 || _surf.tM > 0 || _surf.tH > 0){
                  var thick = _solidRunM(solid, vx, vy, vz, vs, minY,
                                         _lastHitIx, _lastHitIy, _lastHitIz, dx, dy, dz, thickSteps);
                  if(thick >= 0){   //-1 = run exceeded maxThickness (sealed)
                    escL += eL * Math.pow(_surf.tL, thick) * credit;
                    escM += eM * Math.pow(_surf.tM, thick) * credit;
                    escH += eH * Math.pow(_surf.tH, thick) * credit;
                  }
                }
                //Reflect: absorb, then relaunch or die. Later escapes earn less occlusion
                //credit (see BOUNCE_ESC_CREDIT).
                eL *= (1 - _surf.aL); eM *= (1 - _surf.aM); eH *= (1 - _surf.aH);
                credit *= BOUNCE_ESC_CREDIT;
                var loud = eL > eM ? (eL > eH ? eL : eH) : (eM > eH ? eM : eH);
                if(loud < eCut || b === maxBounces) break;
                //New origin: just shy of the hit face, still in air.
                var back = _lastHitT - Math.min(0.5 * vs, 1e-2 + 0.05 * vs);
                if(back < 0) break;                            //degenerate: probe kisses a wall
                ox = ox + dx * back; oy = oy + dy * back; oz = oz + dz * back;
                //Relaunch: specular mirror off the crossed face with prob (1−scattering),
                //else cosine-weighted diffuse about the face normal. Face normals are
                //axis-aligned (voxel faces) — coarse, but this is an energy census, not
                //an imaging renderer; scattering diffusion hides the quantisation.
                var nAxis = _lastHitAxis, nSign = _lastHitSign;
                if(rng() < _surf.sc){
                  var r1 = rng(), r2 = rng();
                  var zl = Math.sqrt(r1), rl = Math.sqrt(1 - r1), phi = 2 * Math.PI * r2;
                  var xl = Math.cos(phi) * rl, yl = Math.sin(phi) * rl;
                  if(nAxis === 0){      dx = zl * nSign; dy = xl; dz = yl; }
                  else if(nAxis === 1){ dx = xl; dy = zl * nSign; dz = yl; }
                  else {                dx = xl; dy = yl; dz = zl * nSign; }
                } else {
                  if(nAxis === 0) dx = -dx; else if(nAxis === 1) dy = -dy; else dz = -dz;
                }
              }
            }

            var openness = esc / N;
            var meanFree = sumDist / N;
            var aL = seenW > 0 ? absSumL / seenW : DEFAULT_ACOUSTICS.absorption.low;
            var aM = seenW > 0 ? absSumM / seenW : DEFAULT_ACOUSTICS.absorption.mid;
            var aH = seenW > 0 ? absSumH / seenW : DEFAULT_ACOUSTICS.absorption.high;
            var enclosure = _clamp(1 - openness / OPEN_REF, 0, 1);
            var encGate = Math.pow(enclosure, 1.5);

            //Sabine on the mean-free-path sphere (V/S = r/3 → rt60 ≈ 0.054·r/α), per band,
            //gated hard by enclosure so open ground stays dry however big meanFree gets.
            var rt60L = _clamp(0.054 * meanFree / Math.max(aL, 0.02), 0.05, 6) * encGate;
            var rt60M = _clamp(0.054 * meanFree / Math.max(aM, 0.02), 0.05, 6) * encGate;
            var rt60H = _clamp(0.054 * meanFree / Math.max(aH, 0.02), 0.05, 6) * encGate;
            var preDelay = hits ? _clamp(2 * minHit / SPEED_OF_SOUND, 0.002, 0.12) : 0.02;
            var reverbGain = _clamp(enclosure * (1 - aM), 0, 1);
            //Echo character: what the surrounding surfaces DO to a wavefront. Open air has
            //no echo to shape → dense/smooth (1) so the runtime adds no slapback taps.
            var echoDensity = seenW > 0 ? _clamp(scatSum / seenW, 0, 1) : 1;
            //Per-band occlusion from escaped ENERGY (bounces find canyon mouths;
            //transmission leaks bass through thin walls → occLow < occHigh there).
            var occL = _clamp(1 - (escL / N) / ESC_REF, 0, 1);
            var occM = _clamp(1 - (escM / N) / ESC_REF, 0, 1);
            var occH = _clamp(1 - (escH / N) / ESC_REF, 0, 1);

            var o = pIdx * STRIDE;
            probes[o]     = rt60L < 0.05 ? 0.05 : rt60L;
            probes[o + 1] = rt60M < 0.05 ? 0.05 : rt60M;
            probes[o + 2] = rt60H < 0.05 ? 0.05 : rt60H;
            probes[o + 3] = preDelay;
            probes[o + 4] = reverbGain;
            probes[o + 5] = echoDensity;
            probes[o + 6] = occL; probes[o + 7] = occM; probes[o + 8] = occH;
            //Arrival: the dominant open direction (out of the cave mouth). Isotropic/open
            //spaces carry the zero vector = "no dominant direction".
            if(esc > 0 && openness < 0.4){
              var el = Math.sqrt(eDirX * eDirX + eDirY * eDirY + eDirZ * eDirZ);
              if(el > 1e-6){ probes[o + 9] = eDirX / el; probes[o + 10] = eDirY / el; probes[o + 11] = eDirZ / el; }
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
          if(src < 0) for(var dyi = iy - 1; dyi >= 0; dyi--){ var dn = ix + nx * (dyi + ny * iz); if(!solidProbe[dn]){ src = dn; break; } }
          var oD = idx * STRIDE;
          if(src >= 0){
            var oS = src * STRIDE;
            for(var f = 0; f < STRIDE; f++) probes[oD + f] = probes[oS + f];
          } else {   //a fully-solid column: inert, sealed defaults
            probes[oD] = 0.05; probes[oD + 1] = 0.05; probes[oD + 2] = 0.05;
            probes[oD + 3] = 0.02; probes[oD + 4] = 0; probes[oD + 5] = 1;
            probes[oD + 6] = 1; probes[oD + 7] = 1; probes[oD + 8] = 1;
          }
        }
      }
      progress(1, 'done');

      return {
        version: VERSION,
        bounds: bounds,
        dims: { nx: nx, ny: ny, nz: nz },
        probes: probes,
        fields: PROBE_FIELDS.slice(),
        stride: STRIDE,
        stats: { voxelSize: vs, voxels: vx * vy * vz, rayCount: N, maxBounces: maxBounces }
      };
    },

    //Pre-sample the painted-surface acoustics into transferable grids (for Worker runs;
    //the sampler reads live tile caches so it must run on the main thread). acousticsAt =
    //fn(wx,wz) → { absorption:{low,mid,high}, scattering, transmission:{low,mid,high} }.
    sampleAcousticGrid: function(acousticsAt, n, worldX, worldZ){
      n = n | 0; if(n < 2) n = 2;
      var absLow = new Float32Array(n * n), absMid = new Float32Array(n * n), absHigh = new Float32Array(n * n);
      var scatter = new Float32Array(n * n);
      var transLow = new Float32Array(n * n), transMid = new Float32Array(n * n), transHigh = new Float32Array(n * n);
      var fn = typeof acousticsAt === 'function' ? acousticsAt : null;
      for(var cz = 0; cz < n; cz++){
        for(var cx = 0; cx < n; cx++){
          var a = fn ? fn((cx + 0.5) / n * worldX, (cz + 0.5) / n * worldZ) : null;
          if(!a) a = DEFAULT_ACOUSTICS;
          var ab = a.absorption || DEFAULT_ACOUSTICS.absorption;
          var tr = a.transmission || DEFAULT_ACOUSTICS.transmission;
          var i = cz * n + cx;
          absLow[i] = ab.low; absMid[i] = ab.mid; absHigh[i] = ab.high;
          scatter[i] = (a.scattering != null) ? a.scattering : DEFAULT_ACOUSTICS.scattering;
          transLow[i] = tr.low; transMid[i] = tr.mid; transHigh[i] = tr.high;
        }
      }
      return { n: n, absLow: absLow, absMid: absMid, absHigh: absHigh,
               scatter: scatter, transLow: transLow, transMid: transMid, transHigh: transHigh };
    },

    //Scalar-field getter for one contract field, shaped for echo-engine's B.trilerp:
    //getter(result, 'rt60Mid') → fn(ix,iy,iz) → value.
    getter: function(result, fieldName){
      var f = PROBE_FIELDS.indexOf(fieldName);
      if(f < 0 || !result) return null;
      var probes = result.probes, nx = result.dims.nx, ny = result.dims.ny;
      return function(ix, iy, iz){ return probes[(ix + nx * (iy + ny * iz)) * STRIDE + f]; };
    }
  };

  //--- ray march (Amanatides–Woo DDA) — returns hit distance, or -1 = escaped ---------
  //Hit details ride module-locals (single-threaded bake; avoids per-ray allocations):
  //value/world XZ of the hit, the crossed-face axis + sign (the voxel-face normal points
  //-step along that axis, i.e. back toward the ray), the hit voxel indices, and t.
  var _lastHitValue = 0, _lastHitX = 0, _lastHitZ = 0;
  var _lastHitAxis = 1, _lastHitSign = 1, _lastHitT = 0;
  var _lastHitIx = 0, _lastHitIy = 0, _lastHitIz = 0;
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
    var t = 0, axis = 1, sign = 1;
    for(var s = 0; s < maxSteps; s++){
      //Advance to the next voxel boundary, remembering which face we cross.
      if(tMaxX <= tMaxY && tMaxX <= tMaxZ){ t = tMaxX; tMaxX += tDeltaX; ix += stepX; axis = 0; sign = -stepX; }
      else if(tMaxY <= tMaxZ){ t = tMaxY; tMaxY += tDeltaY; iy += stepY; axis = 1; sign = -stepY; }
      else { t = tMaxZ; tMaxZ += tDeltaZ; iz += stepZ; axis = 2; sign = -stepZ; }
      if(t > maxDist) return -1;
      if(ix < 0 || ix >= vx || iz < 0 || iz >= vz || iy >= vy) return -1;   //left the world = open air
      if(iy < 0){   //under the world skirt = ground (face normal: up)
        _lastHitValue = 1; _lastHitX = px + dx * t; _lastHitZ = pz + dz * t;
        _lastHitAxis = 1; _lastHitSign = 1; _lastHitT = t;
        _lastHitIx = ix; _lastHitIy = 0; _lastHitIz = iz;
        return t;
      }
      var v = solid[(iz * vy + iy) * vx + ix];
      if(v){
        _lastHitValue = v;
        _lastHitX = px + dx * t; _lastHitZ = pz + dz * t;
        _lastHitAxis = axis; _lastHitSign = sign; _lastHitT = t;
        _lastHitIx = ix; _lastHitIy = iy; _lastHitIz = iz;
        return t;
      }
    }
    return -1;
  }

  //Length (m) of the solid run behind a hit, along the ray: coarse voxel steps from the
  //hit voxel until air/world-edge. Returns -1 when the run exceeds the step budget
  //(sealed — nothing audible transmits). Used ONLY by the transmission (occlusion)
  //census, so voxel-resolution thickness is plenty.
  function _solidRunM(solid, vx, vy, vz, vs, minY, ix, iy, iz, dx, dy, dz, maxStepsRun){
    var fx = ix + 0.5, fy = iy + 0.5, fz = iz + 0.5;   //walk in voxel units
    for(var s = 1; s <= maxStepsRun; s++){
      fx += dx; fy += dy; fz += dz;
      var jx = fx | 0, jy = fy | 0, jz = fz | 0;
      if(jx < 0 || jx >= vx || jz < 0 || jz >= vz || jy >= vy) return s * vs;   //out the far side
      if(jy < 0) return -1;                                    //into the under-skirt: sealed
      if(!solid[(jz * vy + jy) * vx + jx]) return s * vs;      //air on the far side
    }
    return -1;
  }

  //--- object plumbing ----------------------------------------------------------------
  //Normalise caller boxes: resolve resting height from the terrain when y is omitted, and
  //accept either the v2 `acoustics` struct or the old absorption-only shape.
  function _normObjects(objects, grid, w, h, worldX, worldZ, yLo, yScale){
    if(!objects || !objects.length) return [];
    var out = [];
    for(var i = 0; i < objects.length; i++){
      var ob = objects[i];
      if(!ob || !(ob.sx > 0) || !(ob.sy > 0) || !(ob.sz > 0)) continue;
      var y = ob.y != null ? +ob.y : (yLo + _heightAt(grid, w, h, worldX, worldZ, +ob.x || 0, +ob.z || 0) * yScale);
      var ac = ob.acoustics || (ob.absorption ? {
        absorption: ob.absorption,
        scattering: DEFAULT_ACOUSTICS.scattering,
        transmission: DEFAULT_ACOUSTICS.transmission
      } : null);
      out.push({ x: +ob.x || 0, z: +ob.z || 0, y: y, yaw: +ob.yaw || 0,
                 sx: +ob.sx, sy: +ob.sy, sz: +ob.sz, acoustics: ac });
    }
    return out;
  }

  //Stamp one yaw-rotated OBB into the voxel grid (voxel-center point test).
  function _fillObject(solid, vx, vy, vz, vs, minY, ob, value){
    var cosY = Math.cos(ob.yaw), sinY = Math.sin(ob.yaw);   //world->local: the inverse of the instancer's Ry(yaw)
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
