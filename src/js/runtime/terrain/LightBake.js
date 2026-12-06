//LightBake — the round-2 lighting solver: static lights + GI sources → an SH-L2 probe
//grid (for objects) and a terrain surface field (irradiance lightmap + AO + bent normal
//+ sky visibility). The lighting analogue of SoundProbeBake.
//
//WHAT THE RAYS MARCH — and why it is NOT SoundProbeBake's voxel field. This bake used to
//voxelize the terrain into a per-column solid staircase and DDA through it, the way the
//sound bake does. That is wrong here, and visibly so. Sound is diffuse and low-frequency;
//LIGHT draws a shadow edge, and the eye reads that edge. On a 4 km world the voxel budget
//forced ~4 m cells, so whether a texel's shadow rays cleared the neighbouring staircase
//column was a per-cell coin flip — the lightmap came out in hard binary splotches, and
//each texel had to be lifted a whole voxel off the ground to stop it self-shadowing.
//
//So: the terrain is a HEIGHTFIELD, and we trace it as one (_marchHeight — a 2D DDA over
//the input grid's bilinear cells, comparing the ray's Y against the surface's). The
//surface a ray intersects is now the same surface the shader draws, at the grid's own
//resolution, with no staircase and a 2 cm bias. Voxels survive only for placed OBJECTS,
//which really are boxes — and only inside their own bounding box, so an empty map
//allocates none at all.
//
//WHY A BAKE AT ALL, when the lights are already real-time. Two reasons, and they decide
//what each light contributes here (`mode` on every emitter):
//
//  'bounce'  — static POINT/SPOT lights. Their direct light is already correct at runtime
//              (a real THREE light + a shadow map), so baking it again would double it.
//              They enter the bake ONLY as indirect: the light they throw off the ground
//              and the walls, scaled by the light's `bounce` knob.
//  'full'    — static AREA lights and every GI SOURCE. three.js cannot shadow a
//              RectAreaLight — not "does not", CANNOT: the LTC analytic integral has no
//              visibility term. So at runtime their light passes straight through hills.
//              Here they are just emissive quads/discs/spheres we fire shadow rays at,
//              which means their DIRECT contribution (with real, sharp shadows) is baked
//              alongside their bounce, and the runtime drops the live RectAreaLight so
//              nothing is counted twice. LightInstancer honours `keepLive` for anyone who
//              wants the LTC specular sheen back.
//
//TWO CONSUMERS, ONE TRACE:
//  probes  — SH-L2 radiance, 9 coeffs × RGB = 27 floats, packed x-fastest exactly like
//            the SoundProbeBake contract (idx = ix + nx*(iy + ny*iz)). Objects and
//            characters trilerp these; core/lights.shIrradiance() evaluates one.
//  surface — a regular grid over the whole terrain carrying, per texel: irradiance RGB
//            (baked direct from 'full' emitters + bounce from everyone), ambient
//            occlusion, bent normal, and sky visibility. LightTileExport slices this into
//            the tiles/light + tiles/light-gi pyramids the terrain shader samples.
//
//SKY is not path-traced. The sky's own irradiance stays real-time (a-starry-sky drives
//ambientLightColor), and this bake hands the shader the two fields it needs to occlude
//that ambient correctly — skyVis (how much of the dome this texel can see) and AO. So a
//re-bake is NOT needed when the time of day changes; only when geometry or static lights
//move. That is the whole point of splitting it this way.
//
//PURE COMPUTE. No DOM, no THREE, no director. Typed arrays in, typed arrays out — runs
//on the main thread for small maps, transfers into editor/src/light-bake-worker.js for
//big ones, and Node drives it directly in tests/test-lighting/light-bake.test.js. The
//caller injects the surface-albedo sampler (it reads live tile caches, which cannot cross
//a worker boundary — pre-sample it with sampleAlbedoGrid, same trick as the sound bake).
//
//DETERMINISM: every stochastic choice (bounce directions, area-light samples, hemisphere
//fans) draws from a mulberry32 seeded per probe/texel, so two bakes of the same scene are
//byte-identical — a diffable artifact, like every other bake in this repo.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;

  var VERSION = 1;
  var SH_COEFFS = 9;                    //L2
  var PROBE_STRIDE = SH_COEFFS * 3;     //27 floats: r0..r8, g0..g8, b0..b8 interleaved per coeff

  //Surface field channel layout (Float32 planes, all sw×sh, row-major idx = iz*sw + ix).
  var SURFACE_FIELDS = ['irrR', 'irrG', 'irrB', 'ao', 'bentX', 'bentZ', 'skyVis'];

  //A mid-grey ground: what an unpainted / unknown surface bounces. Bounce colour matters
  //more than bounce brightness — this is the knob that makes a red-rock canyon glow red.
  var DEFAULT_ALBEDO = [0.34, 0.32, 0.29];

  var DEFAULTS = {
    //--- probe grid (objects) ---
    //'terrain' (default): layers FOLLOW THE GROUND on a geometric ladder from probeFirstM to
    //probeTopM above it — see core/lights.probeLayerHeight. 'box': the original flat sheets
    //from bounds.min.y to max.y, probeSpacingY apart (kept for tests that index raw probes
    //by position, and so the reader still understands files written before 2026-10-06).
    probeLayout:      'terrain',
    probeSpacing:     24,     //m between probes horizontally (the quality dial sets this)
    maxProbesPerAxis: 384,    //hard cap on nx/nz
    probeLayers:      9,      //terrain layout: layers per column
    probeFirstM:      1,      //…the lowest, metres above the ground (an object's middle)
    probeTopM:        96,     //…the highest
    probeRatio:       1.6,    //…and the ladder's growth: 1, 2.2, 4.1, 7.2, 12, 20, 33, 53, 85 m-ish
    probeSpacingY:    8,      //box layout only: m between probe layers
    maxProbeLayers:   10,     //box layout only: hard cap on ny
    headroom:         24,     //m of probed air above the highest solid (box layout's top)
    //--- surface field (terrain) ---
    surfaceTexelM:    2,      //m per surface texel (the lightmap's real resolution)
    maxSurfaceN:      1024,   //hard cap per axis (1024² = 1M texels)
    surfaceRays:      24,     //cosine-hemisphere rays per texel (AO + skyVis + bounce)
    //How far a bounce can TRAVEL. This is the knob that decides whether a lit cliff throws
    //light onto the cliff facing it: a ray that finds no surface within giRadius is treated
    //as open sky and carries no bounce. At 32m (the old default) a canyon simply could not
    //bleed across itself — the far wall was out of range, so it stayed grey no matter how
    //hot the near wall got. 128m spans a real landform. Cost is linear in this: a hemisphere
    //ray marches ~giRadius/voxelSize steps, so doubling it doubles the surface pass.
    giRadius:         128,
    aoRadius:         16,     //m — hits farther than this darken skyVis but not AO (contact, not global gloom)
    //--- shared ---
    bounces:          2,      //light bounces along a probe ray (surface texels always take 1)
    //--- the bounce, as VPLs (see _buildVPLs) ---
    vplCount:         384,    //virtual point lights drawn from the lit surface. The terrain's
                              //indirect walks ALL of them (deterministic — no sampling noise).
    vplProbeSamples:  64,     //…but a probe grid is 200k+ points, so probes walk a stratified
                              //subset this size. Still aimed at the light, so still quiet.
    giGridDiv:        4,      //indirect is computed at 1/N of the lightmap resolution and
                              //upsampled. Indirect light is LOW FREQUENCY — that is the whole
                              //premise of irradiance caching — while the direct term stays
                              //full-res and sharp. Cuts the indirect cost by N².
    //Shadow samples per panel/sphere emitter, split by what the eye actually reads.
    //The DIRECT term is a shadow EDGE: 8 samples quantise a penumbra into 8 visible steps,
    //so it gets 32. An INDIRECT gather is already an average over `surfaceRays` (24) cosine
    //hemisphere directions, each with its own Cranley–Patterson rotation, so its shadow
    //noise dies by √24 ≈ 5× before anyone can see it — 2 samples is plenty. That split is
    //not a compromise, it is a strict win: the bounce gather was 85% of the whole surface
    //pass (24 rays × 8 samples), so this both sharpens the shadows AND halves the rays.
    areaSamples:      32,     //…for the primary direct term
    bounceAreaSamples: 8,     //…for the exitance field the VPLs are drawn from (see above)
    //LEGACY, IGNORED (③h): objects are exact oriented boxes now — no voxel grid, so nothing
    //to size. Kept only so an old caller passing them doesn't get an undefined param back.
    //(They were the "dark areas under rocks" bug: a scatter's union AABB forced ~4 m cells, so
    //each rock became a fat, displaced block. See _buildObjectVoxels.)
    voxelSize:        1,      //ignored
    maxVoxels:        32e6,   //ignored
    //Extinction of a 'foliage' object, per metre of path through its box (Beer–Lambert). A
    //ray crossing 6 m of crown keeps exp(−0.25·6) ≈ 22% of its light — dappled shade, which
    //is what a wood does. Raise it for a dense conifer stand, drop it toward 0 for a sparse
    //orchard. It is per-METRE precisely so the answer doesn't change when the voxel budget
    //picks a different cell size on a bigger map.
    foliageDensity:   0.25,
    //Rays per sample of the per-object sky pass (three samples per object). An object's sky is
    //a smooth, low-frequency quantity and the cost is objects × 3 × this — tiny next to the
    //surface pass.
    objectSkyRays:    32,
    //What a canopy SENDS BACK of the sky light it intercepts, for objects' sky (the object sky
    //pass only). Leaves are not black: they reflect and transmit roughly this share of what they
    //stop (green light more, red/blue less), and the canopy over a shaded object is itself lit
    //by sun and sky. Pure Beer–Lambert extinction (0) turned a tree in shade nearly black in the
    //browser (David, 2026-12-06). Solids and terrain stay opaque — the shader's multi-bounce term
    //covers what THEY return.
    foliageScatter:   0.4,
    //THE SKY VOLUME, for things that MOVE (a character): the same sky as the object sky pass, but
    //on a terrain-following grid, since a walker has no baked instance to carry it. Columns every
    //skyVolCellM metres; samples at skyVolHeights metres above each column's ground; skyVolRays
    //cosine rays each. Nothing is excluded (a walker is in no box) — but a sample INSIDE a solid
    //box escapes it (_rayOBB ignores a box entered behind the origin), so standing ON a bridge reads
    //the sky over the bridge, and standing under it reads the deck. 0 rays turns it off.
    skyVolCellM:      4,
    skyVolHeights:    [0.5, 1.5, 3, 6, 12, 24],
    skyVolRays:       24,
    albedoGridN:      256,    //surface-albedo sample resolution per axis
    irradianceRange:  64,     //lx — the encode ceiling for tiles (sqrt-encoded); also the clamp
    emitterCutoff:    0.02    //lx — an emitter stops mattering below this; sets its cull radius
  };

  //Params run() FITS to the bake when the caller leaves them out. resolveQuality must not
  //fill these from DEFAULTS, or the fit can never happen.
  var AUTO_FIT = {irradianceRange: true};

  //Bake quality, as one named dial instead of nine. Every preset is a full override of the
  //knobs that trade time for noise/resolution; anything a caller passes explicitly still
  //wins over the preset. `resolution` is not a LightBake param — it is the INPUT height grid
  //the caller samples (editor/src/layer-bridge.js), and it rides here because it is the same
  //trade: it is the resolution of the terrain the rays actually hit.
  //
  //Measured on a 4096 m world with one bright area light (draft 2.5s / medium 38s / high
  //154s / ultra ~5min). The bake runs in a worker, so that is WALL time, not jank.
  //
  //NOTE WHAT THE DIAL DELIBERATELY DOES *NOT* TURN: `maxSurfaceN`, the lightmap resolution.
  //It is pinned at 1024 from medium up, and that is not thrift. The lightmap is sampled by a
  //TOP-DOWN XZ projection (terrain.frag: lightUV = v_worldXZ / u_lightExtent), so on a wall
  //at slope θ one texel covers texel/cos θ of actual surface — on an 80° canyon wall a 4 m
  //texel spans ~23 m of rock. Doubling to 2048² buys 11 m for 4× the surface pass: it is the
  //wrong axis, and it is the single most expensive thing you can do here. The fix for that
  //axis is the frequency split (keep the DIRECT term live and analytic in the shader, bake
  //only visibility + the low-frequency bounce), not more texels. So the dial spends its
  //budget where it actually buys quality: rays, samples, and the terrain the rays hit.
  var QUALITY = {
    draft: {
      resolution: 512,  maxSurfaceN: 512,  surfaceRays: 12, areaSamples: 12, bounceAreaSamples: 4,
      vplCount: 128,  vplProbeSamples: 32,  giGridDiv: 6,  probeSpacing: 48
    },
    medium: {
      resolution: 1024, maxSurfaceN: 1024, surfaceRays: 24, areaSamples: 32, bounceAreaSamples: 8,
      vplCount: 384,  vplProbeSamples: 64,  giGridDiv: 4,  probeSpacing: 24
    },
    high: {
      resolution: 2048, maxSurfaceN: 1024, surfaceRays: 48, areaSamples: 64, bounceAreaSamples: 16,
      vplCount: 640,  vplProbeSamples: 96,  giGridDiv: 4,  probeSpacing: 20
    },
    ultra: {
      resolution: 2048, maxSurfaceN: 1024, surfaceRays: 96, areaSamples: 128, bounceAreaSamples: 24,
      vplCount: 1024, vplProbeSamples: 128, giGridDiv: 3,  probeSpacing: 16
    }
  };
  //PROBES: the dial now turns their horizontal spacing, and only that. The vertical axis is
  //fixed at probeLayers (9) terrain-following layers — that is where the density matters
  //(an object stands within a few metres of the ground, and the old flat box spent most of
  //its ten layers underground or in the empty air over valleys), and it costs nothing extra
  //as the map grows. The horizontal count is SQUARE in spacing, so the presets ramp gently
  //and maxProbesPerAxis caps a big map. Probes ship as SH-L1 half floats (24 B each).
  //MEASURED 2026-10-06, 4 km synthetic hills, one bright panel + one point (Node, one core):
  //  medium  old 96²×10 =  92k probes: probe pass  6 s, bake 47 s
  //          new 172²×9  = 266k probes: probe pass 26 s, bake 66 s   (6.4 MB shipped)
  //  high    old 96²×10:                probe pass 10 s, bake 85 s
  //          16 m spacing, 257²×9 = 594k: probe pass 91 s, bake 167 s — too steep, hence 20 m
  //          (205²×9 ≈ 378k, ≈ 9 MB). A probe near the ground sees more of the lit world than
  //          one buried or in the empty sky did, so each costs more than the old average.

  //--- small pure helpers -------------------------------------------------------------

  //Probe grid size for a world — THE one sizing rule; the editor's count readout uses it too
  //so it cannot drift from what the bake builds. `vertM` is the box layout's probed height
  //(maxY - minY); the terrain layout ignores it.
  function _probeDims(worldX, worldZ, P, vertM){
    var nx = _clamp(Math.round(worldX / P.probeSpacing) + 1, 2, P.maxProbesPerAxis) | 0;
    var nz = _clamp(Math.round(worldZ / P.probeSpacing) + 1, 2, P.maxProbesPerAxis) | 0;
    var ny = P.probeLayout === 'box'
      ? _clamp(Math.round((vertM || 0) / P.probeSpacingY) + 1, 2, P.maxProbeLayers) | 0
      : Math.max(2, P.probeLayers | 0);
    return {nx: nx, ny: ny, nz: nz};
  }

  function _clamp(v, lo, hi){ return v < lo ? lo : (v > hi ? hi : v); }

  function _meanAlbedo(A){
    var N = A.n * A.n, r = 0, g = 0, b = 0;
    for(var i = 0; i < N; i++){ r += A.r[i]; g += A.g[i]; b += A.b[i]; }
    return N ? [r / N, g / N, b / N] : DEFAULT_ALBEDO.slice();
  }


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

  //--- the terrain, as a heightfield ---------------------------------------------------
  //The bias a ray's origin is lifted off the TERRAIN by. It used to be half a voxel (~2 m
  //at the sizes the old staircase actually ran at) — a bias big enough to float the ground
  //out from under its own contact shadows. The surface we trace is now the surface we
  //shade, so this only has to clear float noise on a bilinear read.
  var EPS_T = 0.02;
  //A VPL stands for a PATCH of ground, so its 1/d² must not run away at close range. 4 m² is
  //about a surface texel: closer than that, the patch model has nothing left to say anyway.
  var VPL_MIN_D2 = 4.0;

  function _heightField(grid, w, h, worldX, worldZ, yLo, yScale){
    var lo = Infinity, hi = -Infinity, i;
    for(i = 0; i < w * h; i++){ var v = grid[i]; if(v < lo) lo = v; if(v > hi) hi = v; }
    //Per-cell ceiling: the highest of the cell's four corners, in world Y. A bilinear patch
    //never rises above its corners, so a ray segment that stays above this CANNOT cross the
    //surface inside this cell — and _marchHeight can then skip the cell without sampling the
    //height at all. That one test is what pays for tracing a heightfield instead of a byte
    //array: most of a hemisphere fan flies high over the ground, and now it costs only the
    //DDA's own arithmetic to prove it.
    var cw = w - 1, cellMax = new Float32Array(cw * (h - 1));
    for(var cz = 0; cz < h - 1; cz++) for(var cx = 0; cx < cw; cx++){
      var a = grid[cz * w + cx], b = grid[cz * w + cx + 1];
      var c = grid[(cz + 1) * w + cx], d = grid[(cz + 1) * w + cx + 1];
      var m = a > b ? a : b; if(c > m) m = c; if(d > m) m = d;
      cellMax[cz * cw + cx] = yLo + m * yScale;
    }
    return {
      grid: grid, w: w, h: h, worldX: worldX, worldZ: worldZ, yLo: yLo, yScale: yScale,
      cw: worldX / (w - 1), ch: worldZ / (h - 1),      //bilinear cell size, in metres
      cellMax: cellMax, cellW: cw,
      loY: yLo + lo * yScale, hiY: yLo + hi * yScale,  //the field's ceiling — a free early-out
      tx: 0, ty: 0, tz: 0                              //scratch hit point (see _marchHeight)
    };
  }

  function _terrainY(H, x, z){
    return H.yLo + _heightAt(H.grid, H.w, H.h, H.worldX, H.worldZ, x, z) * H.yScale;
  }

  //Terrain normal by central differences. Writes into `out` — this now runs once per terrain
  //HIT (order 1e8 per bake, not once per texel), and returning a fresh [x,y,z] would hand the
  //GC a hundred million corpses.
  function _normalInto(H, wx, wz, out){
    var ex = H.cw, ez = H.ch, g = H.grid, w = H.w, h = H.h, wX = H.worldX, wZ = H.worldZ, s = H.yScale;
    var hL = _heightAt(g, w, h, wX, wZ, wx - ex, wz) * s;
    var hR = _heightAt(g, w, h, wX, wZ, wx + ex, wz) * s;
    var hD = _heightAt(g, w, h, wX, wZ, wx, wz - ez) * s;
    var hU = _heightAt(g, w, h, wX, wZ, wx, wz + ez) * s;
    var nx = (hL - hR) / (2 * ex), nz = (hD - hU) / (2 * ez);
    var l = Math.sqrt(nx * nx + 1 + nz * nz) || 1;
    out[0] = nx / l; out[1] = 1 / l; out[2] = nz / l;
    return out;
  }

  //Nearest terrain hit along the ray, or -1. The hit point lands on H.tx/ty/tz — scratch on
  //the FIELD, not on V, because the caller only promotes it once it knows the terrain beat
  //the objects.
  //
  //A 2D Amanatides–Woo over the grid's bilinear cells, tracking f(t) = rayY − terrainY and
  //hunting its first + → − crossing.
  var HF_BISECT = 12;   //halves the bracket 4096× — sub-millimetre even on an 8 m cell
  function _marchHeight(H, ox, oy, oz, dx, dy, dz, maxDist){
    var wX = H.worldX, wZ = H.worldZ, ta, tb, sw;

    //The payoff for not voxelizing: a ray already above every peak and still climbing can
    //never come back down to the ground. That is MOST of a hemisphere fan, and it now dies
    //in six flops — the voxel field had to march every one of them to the field's ceiling.
    if(oy > H.hiY && dy >= 0) return -1;

    var t0 = 0, t1 = maxDist;
    if(dy > 0){ var tc = (H.hiY - oy) / dy; if(tc < t1) t1 = tc; }   //…and clamp the rest at it

    //Clip to the world rect. Outside it _heightAt edge-clamps, but the old voxel field simply
    //ENDED at the border — a ray that leaves the map escapes. Keep that rule exactly.
    if(dx !== 0){
      ta = (0 - ox) / dx; tb = (wX - ox) / dx;
      if(ta > tb){ sw = ta; ta = tb; tb = sw; }
      if(ta > t0) t0 = ta; if(tb < t1) t1 = tb;
    } else if(ox < 0 || ox > wX) return -1;
    if(dz !== 0){
      ta = (0 - oz) / dz; tb = (wZ - oz) / dz;
      if(ta > tb){ sw = ta; ta = tb; tb = sw; }
      if(ta > t0) t0 = ta; if(tb < t1) t1 = tb;
    } else if(oz < 0 || oz > wZ) return -1;
    if(!(t1 > t0)) return -1;

    //A straight-down/up ray crosses no XZ cell at all — the DDA below would spin forever.
    //Solve its column directly.
    if(dx === 0 && dz === 0){
      if(dy >= 0) return -1;
      var cy = _terrainY(H, ox, oz), tv = (oy - cy) / -dy;
      if(!(tv >= t0 && tv <= t1)) return -1;
      H.tx = ox; H.ty = cy; H.tz = oz;
      return tv;
    }

    var px = ox + dx * t0, pz = oz + dz * t0;
    var cx = _clamp(Math.floor(px / H.cw), 0, H.w - 2);
    var cz = _clamp(Math.floor(pz / H.ch), 0, H.h - 2);
    var stepX = dx > 0 ? 1 : -1, stepZ = dz > 0 ? 1 : -1;
    //Same 0·∞ discipline as the voxel DDA below: never form next·(1/|d|) when d is 0.
    var tMaxX = dx !== 0 ? t0 + (dx > 0 ? (cx + 1) * H.cw - px : px - cx * H.cw) / Math.abs(dx) : Infinity;
    var tMaxZ = dz !== 0 ? t0 + (dz > 0 ? (cz + 1) * H.ch - pz : pz - cz * H.ch) / Math.abs(dz) : Infinity;
    var tDX = dx !== 0 ? H.cw / Math.abs(dx) : Infinity;
    var tDZ = dz !== 0 ? H.ch / Math.abs(dz) : Infinity;

    //STARTING BELOW THE SURFACE (f ≤ 0) is not an instant hit. A shading point nudged a hair
    //into a concave slope, a bounce origin under an overhang — those must not shadow
    //themselves. This latch is precisely what the old half-a-voxel lift was papering over:
    //stay "below" until the ray climbs out into the air, and only then arm the hit test.
    var ft = t0, yA = oy + dy * ft;
    var below = yA <= _terrainY(H, ox + dx * ft, oz + dz * ft);
    var cellMax = H.cellMax, cellW = H.cellW;

    for(;;){
      var tn = tMaxX < tMaxZ ? tMaxX : tMaxZ, last = false;
      if(tn >= t1){ tn = t1; last = true; }
      var yB = oy + dy * tn;

      //The cheap out: if the whole segment rides above this cell's highest corner, the
      //bilinear surface inside it is out of reach and no height sample is needed at all.
      //(Most of a hemisphere fan is exactly this, every cell of the way.)
      var yMin = yA < yB ? yA : yB;
      if(yMin > cellMax[cz * cellW + cx]){
        below = false;                           //definitively in the air, and can't have crossed
        if(last) return -1;
        ft = tn; yA = yB;
        if(tMaxX < tMaxZ){ cx += stepX; tMaxX += tDX; } else { cz += stepZ; tMaxZ += tDZ; }
        if(cx < 0 || cz < 0 || cx > H.w - 2 || cz > H.h - 2) return -1;
        continue;
      }

      var fb = yB - _terrainY(H, ox + dx * tn, oz + dz * tn);

      if(below){
        if(fb > 0) below = false;                //climbed out into the air: arm from here on
      } else {
        var lo = -1, hi = -1;
        if(fb <= 0){ lo = ft; hi = tn; }
        else {
          //TANGENCY. Along a straight XZ line a bilinear height is a QUADRATIC in t, so the
          //ray can dip under a ridge inside one cell and come back out with BOTH endpoints
          //above it. An endpoint-only test sails straight through — and on a ridge crest that
          //is the difference between a shadow and no shadow. One midpoint probe catches it.
          var tm = (ft + tn) * 0.5;
          var fm = (oy + dy * tm) - _terrainY(H, ox + dx * tm, oz + dz * tm);
          if(fm <= 0){ lo = ft; hi = tm; }
        }
        if(lo >= 0){
          //Bracket is [lo: above, hi: below] — bisection cannot fail to converge on it.
          for(var k = 0; k < HF_BISECT; k++){
            var tmid = (lo + hi) * 0.5;
            if((oy + dy * tmid) - _terrainY(H, ox + dx * tmid, oz + dz * tmid) > 0) lo = tmid; else hi = tmid;
          }
          var th = (lo + hi) * 0.5;
          H.tx = ox + dx * th; H.ty = oy + dy * th; H.tz = oz + dz * th;
          return th;
        }
      }

      if(last) return -1;
      ft = tn; yA = yB;
      if(tMaxX < tMaxZ){ cx += stepX; tMaxX += tDX; } else { cz += stepZ; tMaxZ += tDZ; }
      if(cx < 0 || cz < 0 || cx > H.w - 2 || cz > H.h - 2) return -1;    //left the grid
    }
  }

  //Real-valued SH basis, L2 (Ramamoorthi & Hanrahan ordering: 1, y, z, x, xy, yz, 3z²−1, xz, x²−y²).
  function _shBasis(dx, dy, dz, out){
    out[0] = 0.282095;
    out[1] = 0.488603 * dy;
    out[2] = 0.488603 * dz;
    out[3] = 0.488603 * dx;
    out[4] = 1.092548 * dx * dy;
    out[5] = 1.092548 * dy * dz;
    out[6] = 0.315392 * (3 * dz * dz - 1);
    out[7] = 1.092548 * dx * dz;
    out[8] = 0.546274 * (dx * dx - dy * dy);
    return out;
  }

  //THREE's physical falloff (getDistanceAttenuation, decay 2 + a soft window at `range`).
  //Mirrored EXACTLY so a baked bounce and the live direct light agree about how far the
  //light reaches — the seam between them has to be invisible.
  function _distanceAtten(d, range){
    var inv = 1 / Math.max(d * d, 1e-6);
    if(!(range > 0)) return inv;
    var t = _clamp(d / range, 0, 1);
    var win = _clamp(1 - t * t * t * t, 0, 1);
    return inv * win * win;
  }

  //THREE's getSpotAttenuation (smooth step between the penumbra cone and the outer cone).
  function _spotAtten(cosAngle, cosOuter, cosInner){
    if(cosAngle <= cosOuter) return 0;
    if(cosAngle >= cosInner) return 1;
    var t = (cosAngle - cosOuter) / Math.max(cosInner - cosOuter, 1e-6);
    return t * t * (3 - 2 * t);
  }

  //--- object occlusion: EXACT ORIENTED BOXES, no voxel grid (③h, 2026-07-14) ---------------
  //A scattered scene's union AABB is nearly the whole world, so a single voxel grid over it
  //had to coarsen its cell (a memory budget spread across kilometres) until each rock became a
  //FAT, DISPLACED block — an AO halo wider than the rock and offset from its foot (Dante's
  //"dark areas under rocks"). So we stop voxelizing objects: keep them as oriented boxes and
  //intersect rays with the boxes directly. A 2 m rock is then a 2 m occluder whether the scatter
  //spans 20 m or 4 km. A coarse XZ bin keeps the per-ray cost to the handful of boxes actually
  //near the ray. (The terrain is STILL the analytic heightfield — see the header; only objects
  //changed.) id = 2+k names which object a ray hit; foliage boxes attenuate instead of stopping.
  //Name kept (`_buildObjectVoxels`) so the one call site and V.obj truthiness are unchanged.
  function _buildObjectVoxels(objects, P, progress){
    var list = [], x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    var maxR = 0, i;
    for(i = 0; i < objects.length; i++){
      var o = objects[i];
      //Light passes straight through a 'none' object; `_box` (its index in `list`, -1 for none)
      //is how the object sky pass knows which box is the object's OWN.
      if(o.occlusion === 'none'){ o._box = -1; continue; }
      o._box = list.length;
      var hx = o.sx / 2, hy = o.sy / 2, hz = o.sz / 2;
      var r = Math.sqrt(hx * hx + hz * hz);          //XZ bounding circle of the yawed box
      if(r > maxR) maxR = r;
      list.push({cx: o.x, cy: o.y + hy, cz: o.z, hx: hx, hy: hy, hz: hz,
                 c: Math.cos(o.yaw), s: Math.sin(o.yaw),     //world->local XZ rotation: the inverse of the instancer's Ry(yaw)
                 id: Math.min(255, 2 + list.length), foliage: o.occlusion === 'foliage', albedo: o.albedo || null});
      if(o.x - r < x0) x0 = o.x - r; if(o.x + r > x1) x1 = o.x + r;
      if(o.z - r < z0) z0 = o.z - r; if(o.z + r > z1) z1 = o.z + r;
      if(o.y < y0) y0 = o.y;         if(o.y + o.sy > y1) y1 = o.y + o.sy;
    }
    if(!list.length) return null;
    var pad = Math.max(1, maxR);
    x0 -= pad; z0 -= pad; x1 += pad; z1 += pad; y0 -= 1; y1 += 1;
    //XZ bin: cell ~ the objects' own scale so a box lands in a handful of cells, axis count
    //capped so a sparse 4 km scatter allocates a bounded grid, not a giant one.
    var spreadX = x1 - x0, spreadZ = z1 - z0;
    var cs = Math.max(2 * maxR, Math.sqrt(spreadX * spreadZ / list.length), 1);
    var bnx = _clamp(Math.ceil(spreadX / cs), 1, 1024) | 0;
    var bnz = _clamp(Math.ceil(spreadZ / cs), 1, 1024) | 0;
    var bins = new Array(bnx * bnz), csx = spreadX / bnx, csz = spreadZ / bnz;
    for(i = 0; i < list.length; i++){
      var L = list[i], rr = Math.sqrt(L.hx * L.hx + L.hz * L.hz);
      var ci0 = _clamp(Math.floor((L.cx - rr - x0) / csx), 0, bnx - 1), ci1 = _clamp(Math.floor((L.cx + rr - x0) / csx), 0, bnx - 1);
      var ck0 = _clamp(Math.floor((L.cz - rr - z0) / csz), 0, bnz - 1), ck1 = _clamp(Math.floor((L.cz + rr - z0) / csz), 0, bnz - 1);
      for(var ck = ck0; ck <= ck1; ck++) for(var ci = ci0; ci <= ci1; ci++){
        var bi = ck * bnx + ci;
        (bins[bi] || (bins[bi] = [])).push(i);
      }
      progress(0.02 + 0.10 * (i + 1) / objects.length, 'objects');
    }
    return {list: list, bins: bins, bnx: bnx, bnz: bnz, csx: csx, csz: csz, dens: P.foliageDensity,
            x0: x0, y0: y0, z0: z0, x1: x1, y1: y1, z1: z1,
            stamp: new Int32Array(list.length), stampCur: 0, cand: []};
  }

  //Ray vs one oriented box (slab test in the box's local frame). Fills R.t0/t1 (enter/exit
  //distance along the UNIT direction) and R.nx/ny/nz (world outward normal of the ENTRY face).
  //Returns true when it intersects with t1 >= max(t0, 0).
  var _obbRes = {t0: 0, t1: 0, nx: 0, ny: 0, nz: 0};
  function _rayOBB(L, ox, oy, oz, dx, dy, dz, R){
    var rx = ox - L.cx, rz = oz - L.cz, c = L.c, s = L.s;
    var olx = rx * c - rz * s, olz = rx * s + rz * c, oly = oy - L.cy;
    var dlx = dx * c - dz * s, dlz = dx * s + dz * c, dly = dy;
    var tmin = -Infinity, tmax = Infinity, nAxis = 0, nSign = 0, o, d, h, inv, ta, tb, sw;
    for(var a = 0; a < 3; a++){
      if(a === 0){ o = olx; d = dlx; h = L.hx; } else if(a === 1){ o = oly; d = dly; h = L.hy; } else { o = olz; d = dlz; h = L.hz; }
      if(d > -1e-12 && d < 1e-12){
        if(o < -h || o > h) return false;                 //parallel and outside this slab
      } else {
        inv = 1 / d; ta = (-h - o) * inv; tb = (h - o) * inv;
        if(ta > tb){ sw = ta; ta = tb; tb = sw; }
        if(ta > tmin){ tmin = ta; nAxis = a; nSign = d < 0 ? 1 : -1; }   //entry-face outward normal
        if(tb < tmax) tmax = tb;
        if(tmin > tmax) return false;
      }
    }
    if(!(tmax >= tmin) || tmax < 0) return false;
    R.t0 = tmin; R.t1 = tmax;
    var nlx = 0, nly = 0, nlz = 0;
    if(nAxis === 0) nlx = nSign; else if(nAxis === 1) nly = nSign; else nlz = nSign;
    R.nx = c * nlx + s * nlz; R.ny = nly; R.nz = -s * nlx + c * nlz;   //local->world (inverse XZ rot)
    return true;
  }

  //Candidate boxes for a ray: every object in an XZ bin the ray crosses over [t0,t1]. Deduped
  //with a per-march stamp (no array to clear). Amanatides–Woo 2D DDA over the bin grid.
  function _binCandidates(O, ox, oz, dx, dz, t0, t1, stamp, cur, out){
    var ex = ox + dx * t0, ez = oz + dz * t0;
    var ci = _clamp(Math.floor((ex - O.x0) / O.csx), 0, O.bnx - 1);
    var ck = _clamp(Math.floor((ez - O.z0) / O.csz), 0, O.bnz - 1);
    var stepI = dx > 0 ? 1 : -1, stepK = dz > 0 ? 1 : -1, arr, j, oi, bi;
    var tMaxX = dx !== 0 ? t0 + (dx > 0 ? O.x0 + (ci + 1) * O.csx - ex : ex - (O.x0 + ci * O.csx)) / Math.abs(dx) : Infinity;
    var tMaxZ = dz !== 0 ? t0 + (dz > 0 ? O.z0 + (ck + 1) * O.csz - ez : ez - (O.z0 + ck * O.csz)) / Math.abs(dz) : Infinity;
    var tDeltaX = dx !== 0 ? O.csx / Math.abs(dx) : Infinity;
    var tDeltaZ = dz !== 0 ? O.csz / Math.abs(dz) : Infinity;
    for(;;){
      bi = ck * O.bnx + ci; arr = O.bins[bi];
      if(arr) for(j = 0; j < arr.length; j++){ oi = arr[j]; if(stamp[oi] !== cur){ stamp[oi] = cur; out.push(oi); } }
      if(tMaxX < tMaxZ){ if(tMaxX > t1) break; ci += stepI; tMaxX += tDeltaX; }
      else { if(tMaxZ > t1) break; ck += stepK; tMaxZ += tDeltaZ; }
      if(ci < 0 || ck < 0 || ci >= O.bnx || ck >= O.bnz) break;
    }
  }

  //Nearest SOLID object a ray hits, or -1. Hit details land on V (hitValue / hitAxis=-1 /
  //hitN / hitX / hitY / hitZ) — one scratch record, no allocation. Name kept (`_marchVoxels`)
  //so _march and _transmit are unchanged, but there are no voxels any more: it ray-tests the
  //oriented boxes near the ray (③h).
  //Sets V.trans — the fraction of light that SURVIVES the foliage this ray crossed before it
  //stopped (1 if it crossed none). Foliage is a participating medium: Beer–Lambert over the
  //EXACT segment length inside each canopy box (no voxel-size dependence at all now).
  var EPS_HIT = 1e-4;   //ignore a box whose entry is at/behind the origin (a ray leaving its own face)
  //`skip` (optional): a box INDEX (into O.list) to treat as absent — the object a ray starts
  //from, so an object's own box never occludes it (see the object sky pass in run()).
  function _marchVoxels(V, ox, oy, oz, dx, dy, dz, maxDist, skip){
    var O = V.obj;
    V.trans = 1;
    //Slab-clip to the objects' union AABB first: the early-out that keeps objects nearly free
    //on a map that is mostly open ground (the ray usually misses every box).
    var t0 = 0, t1 = maxDist, ta, tb, sw;
    if(dx !== 0){ ta = (O.x0 - ox) / dx; tb = (O.x1 - ox) / dx; if(ta > tb){ sw = ta; ta = tb; tb = sw; } if(ta > t0) t0 = ta; if(tb < t1) t1 = tb; }
    else if(ox < O.x0 || ox > O.x1) return -1;
    if(dy !== 0){ ta = (O.y0 - oy) / dy; tb = (O.y1 - oy) / dy; if(ta > tb){ sw = ta; ta = tb; tb = sw; } if(ta > t0) t0 = ta; if(tb < t1) t1 = tb; }
    else if(oy < O.y0 || oy > O.y1) return -1;
    if(dz !== 0){ ta = (O.z0 - oz) / dz; tb = (O.z1 - oz) / dz; if(ta > tb){ sw = ta; ta = tb; tb = sw; } if(ta > t0) t0 = ta; if(tb < t1) t1 = tb; }
    else if(oz < O.z0 || oz > O.z1) return -1;
    if(!(t1 >= t0)) return -1;

    //Candidate boxes: those in the XZ bins the ray crosses.
    var cand = O.cand; cand.length = 0;
    var cur = ++O.stampCur;
    _binCandidates(O, ox, oz, dx, dz, t0, t1, O.stamp, cur, cand);
    if(!cand.length) return -1;

    var R = _obbRes, list = O.list, dens = O.dens, n = cand.length, i, L;
    //Pass 1: nearest solid entry in (EPS, maxDist).
    var bestT = -1, bestId = 0, bnx = 0, bny = 0, bnz = 0;
    for(i = 0; i < n; i++){
      if(cand[i] === skip) continue;
      L = list[cand[i]];
      if(L.foliage) continue;
      if(_rayOBB(L, ox, oy, oz, dx, dy, dz, R) && R.t0 > EPS_HIT && R.t0 <= maxDist &&
         (bestT < 0 || R.t0 < bestT)){
        bestT = R.t0; bestId = L.id; bnx = R.nx; bny = R.ny; bnz = R.nz;
      }
    }
    //Pass 2: fold in foliage transmission for canopy crossed BEFORE the solid hit (or maxDist).
    var lim = bestT >= 0 ? bestT : maxDist;
    for(i = 0; i < n; i++){
      if(cand[i] === skip) continue;
      L = list[cand[i]];
      if(!L.foliage) continue;
      if(_rayOBB(L, ox, oy, oz, dx, dy, dz, R)){
        var a = R.t0 > 0 ? R.t0 : 0, b = R.t1 < lim ? R.t1 : lim;
        if(b > a) V.trans *= Math.exp(-dens * (b - a));
      }
    }
    if(bestT < 0) return -1;
    V.hitValue = bestId; V.hitAxis = -1;
    V.hitN[0] = bnx; V.hitN[1] = bny; V.hitN[2] = bnz;
    V.hitX = ox + dx * bestT; V.hitY = oy + dy * bestT; V.hitZ = oz + dz * bestT;
    return bestT;
  }

  //Nearest hit across BOTH worlds. Terrain goes first: it is the cheap one, AND its distance
  //BOUNDS the object march, so the voxels are never walked past the ground.
  function _march(V, ox, oy, oz, dx, dy, dz, maxDist, skip){
    //Reject non-finite inputs up front. NaN indices defeat EVERY bounds test in both marchers
    //(NaN < 0 and NaN >= vx are both false), so a single NaN would march forever.
    V.trans = 1;
    if(!(ox === ox && oy === oy && oz === oz && dx === dx && dy === dy && dz === dz)) return -1;
    if(dx === 0 && dy === 0 && dz === 0) return -1;
    var H = V.H;
    var tH = _marchHeight(H, ox, oy, oz, dx, dy, dz, maxDist);
    var tO = V.obj ? _marchVoxels(V, ox, oy, oz, dx, dy, dz, tH >= 0 ? tH : maxDist, skip) : -1;
    if(tO >= 0) return tO;                    //_marchVoxels already wrote V.hit* for us
    if(tH < 0) return -1;
    //A terrain hit gets the TRUE surface normal, not an axis-aligned voxel face — so a bounce
    //off a hillside leaves along the hillside. hitAxis = -1 is the discriminator (_hitNormal).
    V.hitValue = 1; V.hitAxis = -1; V.hitSign = 0;
    V.hitX = H.tx; V.hitY = H.ty; V.hitZ = H.tz;
    _normalInto(H, H.tx, H.tz, V.hitN);
    return tH;
  }

  //Shadow ray: how much light survives the trip from p to a point `dist` away? 0 = blocked,
  //1 = clear, in between = it came through a canopy. Both endpoints are nudged off their
  //surfaces by the caller; we never need the hit's normal or its distance — so this
  //deliberately does NOT go through _march. It is the hottest path in the bake
  //(areaSamples × emitters × texels) and must not pay for nearest-hit ordering.
  //
  //(This used to answer a bool. Foliage is exactly the thing a bool cannot say: dappled.)
  function _transmit(V, ox, oy, oz, dx, dy, dz, dist){
    if(!(ox === ox && oy === oy && oz === oz && dx === dx && dy === dy && dz === dz)) return 1;
    if(_marchHeight(V.H, ox, oy, oz, dx, dy, dz, dist) >= 0) return 0;   //the ground is opaque
    if(!V.obj) return 1;
    return _marchVoxels(V, ox, oy, oz, dx, dy, dz, dist) >= 0 ? 0 : V.trans;
  }

  //Is this point inside solid matter? (Probe burial test.) Foliage does NOT bury a probe —
  //you can stand inside a tree's bounding box; you cannot stand inside a wall.
  function _insideSolid(V, px, py, pz){
    if(py < _terrainY(V.H, px, pz)) return true;
    var O = V.obj;
    if(!O || px < O.x0 || px > O.x1 || py < O.y0 || py > O.y1 || pz < O.z0 || pz > O.z1) return false;
    var ci = _clamp(Math.floor((px - O.x0) / O.csx), 0, O.bnx - 1);
    var ck = _clamp(Math.floor((pz - O.z0) / O.csz), 0, O.bnz - 1);
    var arr = O.bins[ck * O.bnx + ci];
    if(!arr) return false;
    for(var a = 0; a < arr.length; a++){
      var L = O.list[arr[a]];
      if(L.foliage) continue;                       //you can stand inside a canopy, not a wall
      var rx = px - L.cx, rz = pz - L.cz;
      var lx = rx * L.c - rz * L.s, lz = rx * L.s + rz * L.c, ly = py - L.cy;
      if(lx >= -L.hx && lx <= L.hx && ly >= -L.hy && ly <= L.hy && lz >= -L.hz && lz <= L.hz) return true;
    }
    return false;
  }

  //--- emitters ------------------------------------------------------------------------
  //Turn placed light records (with world Y already resolved by the caller) into the flat
  //emitter list the tracer walks. This is THE place the bake/runtime split is decided —
  //see the header. `lights` are core/lights.normalizeLight records plus a resolved `y`;
  //`meshInstances` resolves a GI 'mesh' source into its placed object boxes.
  //
  //WHO ENTERS is core/lights.bakeRole()'s call, not ours — one gate, replacing what used to
  //be three guards scattered through this loop (condition / !static / keepLive). What is
  //left here is purely HOW an admitted light becomes an emitter.
  function _buildEmitters(lights, resolveColor, meshInstances, P){
    var out = [];
    for(var i = 0; i < (lights || []).length; i++){
      var L = lights[i];
      if(!ALand.core.lights.entersBake(L)) continue;
      var gi = L.lightKind === 'gi';
      var col = resolveColor(L);
      var bounce = L.bounce != null ? L.bounce : 1;
      var e;
      if(gi){
        var g = L.gi || {}, ge = ALand.core.lights.hexToLinearRGB(g.emissive || '#ffffff')   /*picker is sRGB; the bake is linear*/, gL = g.emissiveIntensity || 0;
        var gcol = [ge[0] * gL, ge[1] * gL, ge[2] * gL];       //nits, per channel
        if(g.shape === 'mesh'){
          //A tagged asset: EVERY placed instance of it is an emissive surface. v1 treats
          //each instance's box as a uniform-radiance sphere at its centre — coarse, but a
          //bounce source's job is colour and falloff, not silhouette.
          var insts = (meshInstances && meshInstances(g.assetId)) || [];
          for(var m = 0; m < insts.length; m++){
            var b = insts[m];
            var rr = 0.5 * ((b.sx + b.sy + b.sz) / 3);
            var me = _emitter('sphere', b.x, b.y + b.sy / 2, b.z, gcol, bounce, L.id + ':' + m, {radius: Math.max(0.05, rr)}, P);
            me.shadow = L.castShadow !== false;
            out.push(me);
          }
          continue;
        }
        if(g.shape === 'rect' || g.shape === 'disc'){
          e = _panel(L, g.shape === 'disc' ? 'disc' : 'quad', gcol, bounce, P);
        } else {
          e = _emitter('sphere', L.x, L.y, L.z, gcol, bounce, L.id, {radius: Math.max(0.05, g.radius || 1)}, P);
          e.shadow = L.castShadow !== false;      //a GI source is bake-only too — same rule as _panel
        }
        out.push(e);
        continue;
      }
      //Static real-time light: point/spot bake as BOUNCE ONLY (their direct is live);
      //an area light bakes FULL (direct + bounce) unless the author kept it live.
      var icol = [col[0] * L.intensity, col[1] * L.intensity, col[2] * L.intensity];
      if(L.kind === 'area'){
        e = _panel(L, 'quad', icol, bounce, P);      //intensity is nits already
        e.mode = 'full';
        out.push(e);
      } else if(L.kind === 'spot'){
        var half = (L.spot.angleDeg || 45) * Math.PI / 180 / 2;
        var pen = L.spot.penumbra != null ? L.spot.penumbra : 0;
        e = _emitter('spot', L.x, L.y, L.z, icol, bounce, L.id, {
          dir: ALand.core.lights.aimDir(L),
          range: L.range,
          cosOuter: Math.cos(half),
          cosInner: Math.cos(half * (1 - pen))
        }, P);
        e.mode = 'bounce';
        out.push(e);
      } else {
        e = _emitter('point', L.x, L.y, L.z, icol, bounce, L.id, {range: L.range}, P);
        e.mode = 'bounce';
        out.push(e);
      }
    }
    return out;
  }

  //Panel emitter (area light / GI rect / GI disc) from the SHARED panel basis — the same
  //function the gizmo outline and the real RectAreaLight are built from, so the quad you
  //see in the viewport is exactly the quad that emits here.
  function _panel(L, type, col, bounce, P){
    var B = ALand.core.lights.panelBasis(L);
    var w = (L.area && L.area.width) || 1, h = (L.area && L.area.height) || 1;
    var e = _emitter(type, L.x, L.y, L.z, col, bounce, L.id, {
      right: B.right, up: B.up, dir: B.fwd,
      width: w, height: h,
      //Emitting area: a rect is w·h, a disc is the ellipse π·(w/2)·(h/2).
      area: type === 'disc' ? Math.PI * (w / 2) * (h / 2) : w * h
    }, P);
    e.mode = 'full';
    //A panel's shadow exists NOWHERE ELSE but here — three cannot shadow a RectAreaLight — so
    //castShadow is a bake control on a panel, and this is the one place it is read. Default on
    //(normalizeLight agrees); off means the author wants a soft unshadowed pool, cheaply.
    //Point/spot deliberately do NOT get this: their flag buys a real-time shadow map, and a
    //light without one must still not bounce straight through a mountain.
    e.shadow = L.castShadow !== false;
    return e;
  }

  function _emitter(type, x, y, z, col, bounce, id, extra, P){
    var e = {id: id, type: type, mode: 'full', x: x, y: y, z: z,
             r: col[0], g: col[1], b: col[2], bounce: bounce, shadow: true};
    for(var k in extra) e[k] = extra[k];
    //Cull radius: past this the emitter's peak irradiance is under emitterCutoff, so the
    //surface pass can skip whole regions instead of shadow-raying a world of dark texels.
    var peak = Math.max(e.r, e.g, e.b);
    var cut = P.emitterCutoff;
    if(type === 'point' || type === 'spot'){
      e.cull = e.range > 0 ? e.range : Math.sqrt(Math.max(peak, 0) / cut);
    } else if(type === 'sphere'){
      //E ≈ L·π·r²/d²  →  d = r·sqrt(π·L/cut)
      e.cull = e.radius * Math.sqrt(Math.PI * Math.max(peak, 0) / cut);
    } else {
      //E ≈ L·A/d² (facing, far field)
      e.cull = Math.sqrt(Math.max(peak, 0) * e.area / cut);
    }
    if(!(e.cull > 0)) e.cull = 0;
    if(e.cull > 4096) e.cull = 4096;
    return e;
  }

  //--- direct lighting -----------------------------------------------------------------
  //Irradiance (lx, per channel) arriving at point p with normal n from ONE emitter,
  //shadow-rayed. `wantMode` filters the bake/runtime split: pass 'full' to gather only
  //what the runtime does NOT already light (area + GI direct), or null to gather every
  //emitter (what a BOUNCE point sees — the wall doesn't care which light hit it).
  //`scaleBounce` applies the light's GI multiplier (indirect gathers only).
  //
  //`eps` is the bias the shadow ray's origin is already lifted by — it belongs to the SURFACE
  //the point sits on (2 cm on terrain, half a voxel on an object), so the caller passes it.
  //
  //Accumulates into `acc` [r,g,b]; returns nothing.
  function _directFrom(V, e, px, py, pz, nx, ny, nz, rng, P, acc, scaleBounce, eps){
    var k = scaleBounce ? e.bounce : 1;
    if(k <= 0) return;
    //An emitter with shadows off contributes its light unoccluded — that is the author's
    //"soft cheap pool, no shadow" escape hatch (see normalizeLight.castShadow), and it also
    //skips the single most expensive thing in the bake.
    var shadow = e.shadow !== false;
    //A shadow EDGE is read by the eye, so the primary term samples the panel hard. The other
    //call is the EXITANCE field (what a texel re-radiates), which feeds the VPL draw — once per
    //texel, not once per gather ray, so it is cheap enough to sample properly now. See DEFAULTS.
    var nSamp = scaleBounce ? (P.bounceAreaSamples | 0) : (P.areaSamples | 0);
    if(nSamp < 1) nSamp = 1;
    var dx, dy, dz, d2, d, ndl, atten, i, samples, contrib, vis;

    if(e.type === 'point' || e.type === 'spot'){
      dx = e.x - px; dy = e.y - py; dz = e.z - pz;
      d2 = dx * dx + dy * dy + dz * dz; d = Math.sqrt(d2);
      if(d < 1e-4 || (e.cull > 0 && d > e.cull)) return;
      dx /= d; dy /= d; dz /= d;
      ndl = nx * dx + ny * dy + nz * dz;
      if(ndl <= 0) return;
      atten = _distanceAtten(d, e.range);
      if(e.type === 'spot'){
        //cos between the spot's aim and the direction FROM the light TO the point.
        var ca = -(e.dir[0] * dx + e.dir[1] * dy + e.dir[2] * dz);
        atten *= _spotAtten(ca, e.cosOuter, e.cosInner);
        if(atten <= 0) return;
      }
      vis = shadow ? _transmit(V, px + nx * eps, py + ny * eps, pz + nz * eps, dx, dy, dz, d - eps * 2) : 1;
      if(vis <= 0) return;
      contrib = ndl * atten * k * vis;
      acc[0] += e.r * contrib; acc[1] += e.g * contrib; acc[2] += e.b * contrib;
      return;
    }

    if(e.type === 'sphere'){
      dx = e.x - px; dy = e.y - py; dz = e.z - pz;
      d2 = dx * dx + dy * dy + dz * dz; d = Math.sqrt(d2);
      if(d < 1e-4 || (e.cull > 0 && d > e.cull)) return;
      dx /= d; dy /= d; dz /= d;
      ndl = nx * dx + ny * dy + nz * dz;
      if(ndl <= 0) return;
      //Uniform-radiance sphere: E = L · Ω · cosθ, with the solid angle Ω = π·sin²α and
      //sinα = r/d. Exact in the far field, and it saturates (never blows up) as d → r.
      var sin2 = Math.min(1, (e.radius * e.radius) / d2);
      var omega = Math.PI * sin2;
      vis = shadow ? _transmit(V, px + nx * eps, py + ny * eps, pz + nz * eps, dx, dy, dz, Math.max(0, d - e.radius - eps)) : 1;
      if(vis <= 0) return;
      contrib = ndl * omega * k * vis;
      acc[0] += e.r * contrib; acc[1] += e.g * contrib; acc[2] += e.b * contrib;
      return;
    }

    //Panel (quad / disc): stratified Monte-Carlo over the emitting surface. THIS is the
    //shadow the runtime can never draw — every sample carries its own shadow ray, so the
    //penumbra width comes out of the panel's real size, for free.
    samples = nSamp;
    var rr = e.right, uu = e.up, nn = e.dir;
    var hw = e.width / 2, hh = e.height / 2;
    var perSample = (e.area / samples) * k;
    var sr = 0, sg = 0, sb = 0, s;
    //One rotation per shading point: the samples march evenly across the panel (crisp
    //penumbra from few samples) but every point gets a different phase (no banding).
    var jx = rng(), jy = rng(), uv = _uvScratch;
    for(i = 0; i < samples; i++){
      var u, v;
      _r2(i, jx, jy, uv);
      if(e.type === 'disc'){
        //sqrt keeps the samples area-uniform on the ellipse.
        var rad = Math.sqrt(uv[0]), th = 2 * Math.PI * uv[1];
        u = Math.cos(th) * rad * hw; v = Math.sin(th) * rad * hh;
      } else {
        u = (uv[0] * 2 - 1) * hw; v = (uv[1] * 2 - 1) * hh;
      }
      var qx = e.x + rr[0] * u + uu[0] * v;
      var qy = e.y + rr[1] * u + uu[1] * v;
      var qz = e.z + rr[2] * u + uu[2] * v;
      dx = qx - px; dy = qy - py; dz = qz - pz;
      d2 = dx * dx + dy * dy + dz * dz; d = Math.sqrt(d2);
      if(d < 1e-4) continue;
      dx /= d; dy /= d; dz /= d;
      ndl = nx * dx + ny * dy + nz * dz;
      if(ndl <= 0) continue;
      //Single-sided, like THREE's RectAreaLight: it emits along its own forward only.
      var cosE = -(nn[0] * dx + nn[1] * dy + nn[2] * dz);
      if(cosE <= 0) continue;
      vis = shadow ? _transmit(V, px + nx * eps, py + ny * eps, pz + nz * eps, dx, dy, dz, d - eps * 2) : 1;
      if(vis <= 0) continue;
      s = ndl * cosE * vis / d2;
      sr += s; sg += s; sb += s;
    }
    acc[0] += e.r * sr * perSample;
    acc[1] += e.g * sg * perSample;
    acc[2] += e.b * sb * perSample;
  }

  //Total direct irradiance at (p, n). mode 'full' = only the emitters the runtime does not
  //light (area + GI); mode null = every emitter (a bounce surface sees them all).
  function _direct(V, emitters, px, py, pz, nx, ny, nz, rng, P, acc, wantFullOnly, scaleBounce, eps){
    acc[0] = 0; acc[1] = 0; acc[2] = 0;
    for(var i = 0; i < emitters.length; i++){
      var e = emitters[i];
      if(wantFullOnly && e.mode !== 'full') continue;
      _directFrom(V, e, px, py, pz, nx, ny, nz, rng, P, acc, scaleBounce, eps);
    }
  }

  //Painted albedo at a world column (no ray involved) — the surface pass's own lookup.
  function _albedoAtXZ(A, worldX, worldZ, wx, wz, out){
    var gx = _clamp((wx / worldX * A.n) | 0, 0, A.n - 1);
    var gz = _clamp((wz / worldZ * A.n) | 0, 0, A.n - 1);
    var gi = gz * A.n + gx;
    out[0] = A.r[gi]; out[1] = A.g[gi]; out[2] = A.b[gi];
    return out;
  }

  //--- VIRTUAL POINT LIGHTS (the bounce, done by aiming instead of hoping) ---------------
  //
  //The bounce USED to be gathered: every shading point fired a cosine-hemisphere fan and
  //hoped a ray would land somewhere lit. On a 4 km world a lamp's lit pool covers a fraction
  //of a percent of the ground, so mostly every ray missed (black) and occasionally one hit
  //(a spike ~10x the true value). That is a lottery, and it renders as a scatter of little
  //point lights with nothing in between — which is exactly what it looked like. Throwing rays
  //at it barely helps: 24 -> 1536 rays only took the speckle from 100% to 6%.
  //
  //So: stop hunting. After the surface DIRECT pass we know precisely which texels are bright,
  //and those lit texels ARE the secondary light sources. Draw a few hundred VPLs from them,
  //importance-sampled by the light they actually re-radiate, and gather from THOSE — one
  //shadow ray each, aimed at a known source. The variance collapses because the estimator
  //points at the light instead of playing roulette.
  //
  //The estimator. A texel re-radiates L_i (its exitance) over its area dA. The irradiance it
  //throws at a receiver is L_i·dA·cosθs·cosθr/d². Sampling texel i with probability
  //p_i = lum_i / Σlum makes the Monte-Carlo estimate
  //      E = (1/V) Σ [L_i·dA·cosθs·cosθr/d²] / p_i
  //        = (Σlum·dA / V) · Σ [chroma_i · cosθs·cosθr/d²]        where chroma_i = L_i/lum_i
  //so the whole scene's bounce energy collapses into ONE constant K, and each VPL carries only
  //its hue. That is the trick that makes this cheap.
  function _buildVPLs(exR, exG, exB, sw, shN, worldX, worldZ, H, count, rng){
    var N = sw * shN, i;
    var lum = new Float64Array(N), total = 0;
    for(i = 0; i < N; i++){
      var l = 0.2126 * exR[i] + 0.7152 * exG[i] + 0.0722 * exB[i];
      if(!(l > 0)) l = 0;
      lum[i] = l; total += l;
    }
    if(!(total > 0) || count < 1) return null;

    //Stratified inverse-CDF sampling: one draw per stratum, so the VPLs spread across the lit
    //area instead of clumping in the hottest texel (which is what plain rejection would do).
    var cdf = new Float64Array(N);
    var run = 0;
    for(i = 0; i < N; i++){ run += lum[i]; cdf[i] = run; }
    var dA = (worldX / sw) * (worldZ / shN);
    var V = {n: 0, x: new Float64Array(count), y: new Float64Array(count), z: new Float64Array(count),
             nx: new Float64Array(count), ny: new Float64Array(count), nz: new Float64Array(count),
             r: new Float64Array(count), g: new Float64Array(count), b: new Float64Array(count),
             K: (total * dA) / count};
    var sn = [0, 0, 0];
    for(var s = 0; s < count; s++){
      var u = ((s + rng()) / count) * total;
      //binary search the CDF
      var lo = 0, hi = N - 1;
      while(lo < hi){ var mid = (lo + hi) >> 1; if(cdf[mid] < u) lo = mid + 1; else hi = mid; }
      var si = lo;
      if(!(lum[si] > 0)) continue;
      var ix = si % sw, iz = (si / sw) | 0;
      var wx = (ix + 0.5) / sw * worldX, wz = (iz + 0.5) / shN * worldZ;
      var n = _normalInto(H, wx, wz, sn);
      var k = V.n++;
      V.x[k] = wx; V.y[k] = _terrainY(H, wx, wz); V.z[k] = wz;
      V.nx[k] = n[0]; V.ny[k] = n[1]; V.nz[k] = n[2];
      var inv = 1 / lum[si];                       //chroma: colour at unit luminance
      V.r[k] = exR[si] * inv; V.g[k] = exG[si] * inv; V.b[k] = exB[si] * inv;
    }
    return V.n ? V : null;
  }

  //Irradiance from the VPL set at (p, n). `stride`/`offset` walk a stratified SUBSET (probes
  //cannot afford all of them); pass stride 1 for the whole set, which is DETERMINISTIC — no
  //sampling noise at all, only the VPL placement itself.
  function _vplIrradiance(Vw, VP, px, py, pz, nx, ny, nz, stride, offset, eps, acc){
    acc[0] = 0; acc[1] = 0; acc[2] = 0;
    if(!VP) return;
    var used = 0;
    for(var i = offset; i < VP.n; i += stride){
      var dx = VP.x[i] - px, dy = VP.y[i] - py, dz = VP.z[i] - pz;
      var d2 = dx * dx + dy * dy + dz * dz;
      if(d2 < 1e-6) continue;
      var d = Math.sqrt(d2);
      dx /= d; dy /= d; dz /= d;
      var cosR = nx * dx + ny * dy + nz * dz;                //receiver faces the VPL?
      if(cosR <= 0){ used++; continue; }
      var cosS = -(VP.nx[i] * dx + VP.ny[i] * dy + VP.nz[i] * dz);   //VPL faces the receiver?
      if(cosS <= 0){ used++; continue; }
      used++;
      //Clamp the 1/d² singularity: a VPL is a PATCH, not a point, and a receiver a hair away
      //from one would otherwise take an unbounded spike — the classic VPL artifact.
      var g = (cosR * cosS) / Math.max(d2, VPL_MIN_D2);
      var vis = _transmit(Vw, px + nx * eps, py + ny * eps, pz + nz * eps, dx, dy, dz, d - eps * 2);
      if(vis <= 0) continue;
      var c = g * vis;
      acc[0] += VP.r[i] * c; acc[1] += VP.g[i] * c; acc[2] += VP.b[i] * c;
    }
    if(!used) return;
    //K is defined over the WHOLE set, so a subset must be scaled back up by how much of it
    //we actually walked.
    var k = VP.K * (VP.n / used);
    acc[0] *= k; acc[1] *= k; acc[2] *= k;
  }

  //Albedo of whatever a ray just hit: an object carries its own, terrain reads the painted
  //grid at the hit column.
  function _albedoAtHit(V, A, worldX, worldZ, objAlbedo, out){
    var val = V.hitValue;
    if(val >= 2){
      var oa = objAlbedo[val] || DEFAULT_ALBEDO;
      out[0] = oa[0]; out[1] = oa[1]; out[2] = oa[2];
      return;
    }
    var gx = _clamp((V.hitX / worldX * A.n) | 0, 0, A.n - 1);
    var gz = _clamp((V.hitZ / worldZ * A.n) | 0, 0, A.n - 1);
    var gi = gz * A.n + gx;
    out[0] = A.r[gi]; out[1] = A.g[gi]; out[2] = A.b[gi];
  }

  //Normal of the last hit. Both a terrain hit and an object hit now write the true world
  //normal into V.hitN (the heightfield normal, or the oriented box's entry-face normal — ③h)
  //and set hitAxis = -1; the axis branch is kept for any legacy caller that sets hitAxis >= 0.
  function _hitNormal(V, out){
    if(V.hitAxis < 0){ out[0] = V.hitN[0]; out[1] = V.hitN[1]; out[2] = V.hitN[2]; return; }
    out[0] = 0; out[1] = 0; out[2] = 0;
    out[V.hitAxis] = V.hitSign;
  }

  //R2 low-discrepancy sequence (Roberts' generalisation of the golden ratio) with a
  //per-shading-point Cranley–Patterson rotation. Plain rng() sampling is unbiased but
  //NOISY — with 24 hemisphere rays the estimated bent normal wanders ~0.15 off vertical
  //on flat open ground, and that wander is visible as speckle in the lightmap. R2 spreads
  //the same 24 samples evenly and kills the variance, while the per-texel rotation keeps
  //neighbouring texels decorrelated (no banding) and the seeded rng keeps it deterministic.
  var R2X = 0.7548776662466927, R2Y = 0.5698402909980532;
  var _uvScratch = [0, 0];
  //Where up an object's box its sky is sampled (fractions of its height). ObjectMaterial
  //interpolates between them by a fragment's height; the two must agree (it is exported too).
  var OBJ_SKY_HEIGHTS = [0.15, 0.5, 0.9];
  function _r2(i, ox, oy, out){
    out[0] = (ox + (i + 1) * R2X) % 1;
    out[1] = (oy + (i + 1) * R2Y) % 1;
    return out;
  }

  //Cosine-weighted hemisphere sample about n (Malley), returned as a unit world dir.
  function _cosineHemi(nx, ny, nz, r1, r2, out){
    //Build a tangent frame around n.
    var ax, ay, az;
    if(Math.abs(nx) > 0.9){ ax = 0; ay = 1; az = 0; } else { ax = 1; ay = 0; az = 0; }
    var tx = ay * nz - az * ny, ty = az * nx - ax * nz, tz = ax * ny - ay * nx;
    var tl = Math.sqrt(tx * tx + ty * ty + tz * tz) || 1;
    tx /= tl; ty /= tl; tz /= tl;
    var bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx;
    var rad = Math.sqrt(r1), phi = 2 * Math.PI * r2;
    var cx = Math.cos(phi) * rad, cy = Math.sin(phi) * rad, cz = Math.sqrt(Math.max(0, 1 - r1));
    out[0] = tx * cx + bx * cy + nx * cz;
    out[1] = ty * cx + by * cy + ny * cz;
    out[2] = tz * cx + bz * cy + nz * cz;
    return out;
  }

  //--- the bake -------------------------------------------------------------------------
  T.LightBake = {

    VERSION: VERSION,
    PROBE_STRIDE: PROBE_STRIDE,
    OBJ_SKY_HEIGHTS: OBJ_SKY_HEIGHTS,

    //The sky volume as SHIPPED (lighting-sky.bin) and as the runtime uploads it: one byte per
    //texel, layer-major — the visibility layers first, then the column ground height as two more
    //layers (16 bits, high then low, over groundRange). An 8-bit array texture filters linearly,
    //and filtering is linear, so the hi/lo pair still decodes to the bilinear of the heights.
    //Returns {bytes: Uint8Array, manifest} or null. ObjectMaterial.setSkyVolume reads exactly this.
    encodeSkyVolume: function(sv){
      if(!sv || !sv.vis || !sv.base) return null;
      var nx = sv.nx, nz = sv.nz, L = sv.heights.length, per = nx * nz, i;
      var lo = Infinity, hi = -Infinity;
      for(i = 0; i < per; i++){ if(sv.base[i] < lo) lo = sv.base[i]; if(sv.base[i] > hi) hi = sv.base[i]; }
      lo = +lo.toFixed(3); hi = +hi.toFixed(3); if(!(hi > lo)) hi = lo + 1;
      var bytes = new Uint8Array(per * (L + 2));
      for(i = 0; i < per * L; i++) bytes[i] = Math.round(Math.max(0, Math.min(1, sv.vis[i])) * 255);
      for(i = 0; i < per; i++){
        var v = Math.round(Math.max(0, Math.min(1, (sv.base[i] - lo) / (hi - lo))) * 65535);
        bytes[per * L + i] = v >> 8;
        bytes[per * (L + 1) + i] = v & 255;
      }
      return {bytes: bytes, manifest: {version: 1, nx: nx, nz: nz, heights: sv.heights.slice(), rays: sv.rays,
        extent: [sv.worldX, sv.worldZ], groundRange: [lo, hi],
        layout: 'u8 layer-major (layer, z, x): heights.length visibility layers, then ground hi, ground lo'}};
    },
    SURFACE_FIELDS: SURFACE_FIELDS,
    QUALITY: QUALITY,
    probeDims: _probeDims,

    //Resolve a quality name into a COMPLETE param set: DEFAULTS ← preset ← explicit params.
    //Basing it on DEFAULTS matters — a preset only names the knobs it trades, so anything it
    //stays silent about (probeSpacing, headroom, emitterCutoff…) must still come back with a
    //real value, or a caller reading it gets undefined. Unknown quality name → medium.
    resolveQuality: function(params){
      params = params || {};
      var q = QUALITY[params.quality] || QUALITY.medium;
      var out = {}, k;
      //AUTO_FIT keys are left UNSET unless the caller names them. run() reads a present
      //irradianceRange as "pinned", so copying the default 64 in here meant every editor
      //bake clipped its GI at 64 lx and the auto-exposure below never ran.
      for(k in DEFAULTS) if(!AUTO_FIT[k]) out[k] = DEFAULTS[k];
      for(k in q) out[k] = q[k];
      for(k in params) if(params[k] != null && k !== 'quality') out[k] = params[k];
      out.quality = QUALITY[params.quality] ? params.quality : 'medium';
      return out;
    },

    DEFAULTS: DEFAULTS,
    DEFAULT_ALBEDO: DEFAULT_ALBEDO,
    buildEmitters: _buildEmitters,

    //Pre-sample the painted-surface albedo into a plain grid — the sampler reads live tile
    //caches on the main thread, so it cannot cross into the worker. Same shape as
    //SoundProbeBake.sampleAcousticGrid.
    sampleAlbedoGrid: function(albedoAt, n, worldX, worldZ){
      n = Math.max(2, n | 0);
      var r = new Float32Array(n * n), g = new Float32Array(n * n), b = new Float32Array(n * n);
      for(var iz = 0; iz < n; iz++) for(var ix = 0; ix < n; ix++){
        var wx = (ix + 0.5) / n * worldX, wz = (iz + 0.5) / n * worldZ;
        var c = (typeof albedoAt === 'function' && albedoAt(wx, wz)) || DEFAULT_ALBEDO;
        var i = iz * n + ix;
        r[i] = c[0]; g[i] = c[1]; b[i] = c[2];
      }
      return {n: n, r: r, g: g, b: b};
    },

    //opts:
    //  grid,w,h,worldX,worldZ,verticalRange   the BakeInputAssembler frame (as every bake)
    //  objects     [{x,z,y?,yaw?,sx,sy,sz,albedo?}] solid boxes, WORLD units, y = bottom
    //  lights      normalizeLight records + a resolved world `y` on each
    //  meshInstances fn(assetId) → [{x,y,z,sx,sy,sz}] for GI 'mesh' sources (optional)
    //  albedoAt    fn(wx,wz) → [r,g,b]  (main thread) | albedoGrid {n,r,g,b} (worker)
    //  params      overrides for DEFAULTS
    //  onProgress  fn(fraction, phase)
    //→ {version, bounds, relief, dims, probes, surface, emitters, stats} | null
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
      var i, ix, iy, iz;

      //--- geometry -------------------------------------------------------------------
      var objects = _normObjects(opts.objects, grid, w, h, worldX, worldZ, yLo, yScale);
      var minH = Infinity, maxH = -Infinity;
      for(i = 0; i < w * h; i++){ var v = grid[i]; if(v < minH) minH = v; if(v > maxH) maxH = v; }
      //The terrain's TRUE relief, captured before everything below inflates it. `bounds`
      //grows to hold objects, lights and headroom because it is a probe VOLUME and rays have
      //to start inside it; `relief` stays the ground alone, because its consumers ask a
      //different question — how high is the terrain, really — and 4 km of empty air above a
      //70 m hill is the wrong answer to that one. (It is what the LOD ladder's altitude term
      //and the compiled build's camera spawn were both reading before this shipped.)
      var reliefLo = yLo + minH * yScale, reliefHi = yLo + maxH * yScale;
      var minY = reliefLo - 2;
      var maxY = reliefHi;
      for(i = 0; i < objects.length; i++){ var ot = objects[i].y + objects[i].sy; if(ot > maxY) maxY = ot; }
      //Lights live in the air too — a lamp above the highest ridge must be inside the field.
      var lights = opts.lights || [];
      for(i = 0; i < lights.length; i++){ if(lights[i] && lights[i].y > maxY) maxY = lights[i].y; }
      maxY += P.headroom;

      //The two things a ray can hit: the terrain (a heightfield, traced as one) and the
      //objects (boxes, so still voxels — but only inside their own bounding box, and `null`
      //when there are none).
      var V = {
        H: _heightField(grid, w, h, worldX, worldZ, yLo, yScale),
        obj: _buildObjectVoxels(objects, P, progress),
        hitN: [0, 0, 0]
      };


      //--- painted albedo -------------------------------------------------------------
      var A = opts.albedoGrid && opts.albedoGrid.n >= 2 ? opts.albedoGrid
            : this.sampleAlbedoGrid(opts.albedoAt, Math.min(P.albedoGridN, w, h), worldX, worldZ);

      //--- emitters -------------------------------------------------------------------
      var CL = ALand.core.lights;
      var emitters = _buildEmitters(lights, function(L){ return CL.resolveColor(L); }, opts.meshInstances, P);
      progress(0.14, 'emitters');

      var acc = [0, 0, 0], acc2 = [0, 0, 0], alb = [0, 0, 0], dir = [0, 0, 0], sn = [0, 0, 0], sh = new Float32Array(SH_COEFFS);
      //Bias for a point sitting in open air (a probe): it is on no surface at all.
      var eps = EPS_T;
      var maxBounce = Math.max(0, P.bounces | 0);

      //--- SURFACE PASS 1: DIRECT + VISIBILITY -----------------------------------------
      //The sharp half of the lightmap: the shadow an area light throws, and the hemisphere
      //fan that answers AO / sky visibility / bent normal (one set of rays, three answers —
      //they are the same integral). The BOUNCE is not here: it comes from the VPLs below,
      //which cannot be built until we know which texels this pass lit.
      var sN = _clamp(Math.round(Math.max(worldX, worldZ) / P.surfaceTexelM), 16, P.maxSurfaceN) | 0;
      var sw = sN, shN = sN;
      var irrR = new Float32Array(sw * shN), irrG = new Float32Array(sw * shN), irrB = new Float32Array(sw * shN);
      var aoF = new Float32Array(sw * shN), bentX = new Float32Array(sw * shN), bentZ = new Float32Array(sw * shN);
      var skyV = new Float32Array(sw * shN);
      //Exitance: what each texel RE-RADIATES (Lambert: E·albedo/π), from EVERY emitter with
      //its bounce knob applied — point and spot included, because their direct is live but
      //their bounce is ours. This field is the light source for the whole indirect pass.
      var exR = new Float32Array(sw * shN), exG = new Float32Array(sw * shN), exB = new Float32Array(sw * shN);
      var M = P.surfaceRays | 0;
      var giR = P.giRadius, aoR = P.aoRadius;

      for(iz = 0; iz < shN; iz++){
        for(ix = 0; ix < sw; ix++){
          var si = iz * sw + ix;
          var wx = (ix + 0.5) / sw * worldX, wz = (iz + 0.5) / shN * worldZ;
          var n = _normalInto(V.H, wx, wz, sn);
          var wy = _terrainY(V.H, wx, wz);
          var sRng = _mulberry32((si * 2246822519) ^ 0x85ebca6b);
          //Lift 2 cm off the surface. Stepping along the normal moves us in XZ too, and on a
          //CONCAVE slope that lands the origin inside the hill — so re-clamp against the
          //surface we actually arrived over.
          var ppx = wx + n[0] * EPS_T, ppz = wz + n[2] * EPS_T;
          var ppy = Math.max(wy + n[1] * EPS_T, _terrainY(V.H, ppx, ppz) + EPS_T);

          //(a) DIRECT — bake-only emitters (area + GI). Real shadow rays, real penumbrae.
          _direct(V, emitters, ppx, ppy, ppz, n[0], n[1], n[2], sRng, P, acc, true, false, EPS_T);
          irrR[si] = acc[0]; irrG[si] = acc[1]; irrB[si] = acc[2];

          //(b) EXITANCE — every emitter, bounce-scaled, times this texel's albedo.
          _direct(V, emitters, ppx, ppy, ppz, n[0], n[1], n[2], sRng, P, acc2, false, true, EPS_T);
          _albedoAtXZ(A, worldX, worldZ, wx, wz, alb);
          exR[si] = acc2[0] * alb[0] / Math.PI;
          exG[si] = acc2[1] * alb[1] / Math.PI;
          exB[si] = acc2[2] * alb[2] / Math.PI;

          //(c) the hemisphere fan: AO, sky visibility, bent normal.
          var open = 0, aoOpen = 0, bx = 0, by = 0, bz = 0;
          var hjx = sRng(), hjy = sRng(), huv = _uvScratch;
          for(var m = 0; m < M; m++){
            _r2(m, hjx, hjy, huv);
            _cosineHemi(n[0], n[1], n[2], huv[0], huv[1], dir);
            var hd = _march(V, ppx, ppy, ppz, dir[0], dir[1], dir[2], giR);
            var tr = V.trans;              //what survived the canopy (foliage is a medium)
            if(hd < 0){
              open += tr; aoOpen += tr;
              bx += dir[0] * tr; by += dir[1] * tr; bz += dir[2] * tr;
              continue;
            }
            //AO counts CONTACT occlusion only — a distant ridge should darken the sky term,
            //not smear a dirt shadow across the whole valley.
            if(hd > aoR) aoOpen += tr;
          }
          var invM = 1 / M;
          skyV[si] = open * invM;
          aoF[si]  = aoOpen * invM;
          var bl = Math.sqrt(bx * bx + by * by + bz * bz);
          if(bl > 1e-5){ bentX[si] = bx / bl; bentZ[si] = bz / bl; }
          else { bentX[si] = n[0]; bentZ[si] = n[2]; }   //fully enclosed: the geometric normal
        }
        progress(0.14 + 0.26 * (iz + 1) / shN, 'surface');
      }

      //--- OBJECT SKY: how much sky each placed object sees, from everything BUT itself --------
      //The surface field's skyVis is what the GROUND sees, and an object must not read it: the
      //ground under a house or a bridge looks up through that very object's box, and the ground
      //under a tree looks up through its own crown. One rule for every object, whatever it is: its
      //sky is occluded by the terrain and by every OTHER object (solids stop rays, foliage thins
      //them), never by itself — self-occlusion is the asset's own business (its AO map, its
      //geometry). Sampled up the box's centre column at OBJ_SKY_HEIGHTS of its height and traced
      //from that height, so a bridge deck high in a gorge sees more sky than the gorge floor.
      //ObjectMaterial reads the three values per instance (alandSkyVisAt).
      var objSky = null;
      if(objects.length && (P.objectSkyRays | 0) > 0){
        var nO = objects.length, MS = P.objectSkyRays | 0;
        var scat = Math.max(0, Math.min(1, +P.foliageScatter || 0));
        objSky = {heights: OBJ_SKY_HEIGHTS.slice(), rays: MS, vis: new Float32Array(nO * 3),
                  bottom: new Float32Array(nO), height: new Float32Array(nO), ids: new Array(nO)};
        var oDir = [0, 0, 0], oUv = [0, 0];
        for(var ko = 0; ko < nO; ko++){
          var Oo = objects[ko], yb = Oo.y, hgtO = Oo.sy, own = Oo._box != null ? Oo._box : -1;
          objSky.bottom[ko] = yb; objSky.height[ko] = hgtO; objSky.ids[ko] = Oo.id;
          var floorY = _terrainY(V.H, Oo.x, Oo.z) + 0.05;
          for(var hs = 0; hs < 3; hs++){
            var oy0 = Math.max(yb + hgtO * OBJ_SKY_HEIGHTS[hs], floorY);
            var oRng = _mulberry32(((ko * 3 + hs) * 2654435761) ^ 0x27d4eb2d);
            var jx = oRng(), jy = oRng(), seen = 0;
            for(var mo = 0; mo < MS; mo++){
              _r2(mo, jx, jy, oUv);
              _cosineHemi(0, 1, 0, oUv[0], oUv[1], oDir);
              if(_march(V, Oo.x, oy0, Oo.z, oDir[0], oDir[1], oDir[2], giR, own) < 0)
                seen += V.trans + scat * (1 - V.trans);      //transmitted, plus what the leaves scatter back
            }
            objSky.vis[ko * 3 + hs] = seen / MS;
          }
        }
        progress(0.41, 'object sky');
      }

      //--- SKY VOLUME: the same sky for a MOVING receiver (see skyVolCellM) --------------------
      var skyVol = null, SVH = (P.skyVolHeights || []).slice(0, 6), SVR = P.skyVolRays | 0;
      if(SVR > 0 && SVH.length >= 1){
        var cellV = Math.max(0.5, +P.skyVolCellM || 4);
        var vnx = Math.max(2, Math.min(1024, Math.round(worldX / cellV))), vnz = Math.max(2, Math.min(1024, Math.round(worldZ / cellV)));
        var vL = SVH.length, vvis = new Float32Array(vnx * vnz * vL), vbase = new Float32Array(vnx * vnz);
        var sDir = [0, 0, 0], sUv = [0, 0], scatV = Math.max(0, Math.min(1, +P.foliageScatter || 0));
        for(var vz = 0; vz < vnz; vz++){
          for(var vx = 0; vx < vnx; vx++){
            var ci2 = vz * vnx + vx, cx2 = (vx + 0.5) / vnx * worldX, cz2 = (vz + 0.5) / vnz * worldZ;
            var gy = _terrainY(V.H, cx2, cz2);
            vbase[ci2] = gy;
            for(var li = 0; li < vL; li++){
              var sRng2 = _mulberry32(((ci2 * vL + li) * 2246822519) ^ 0x9e3779b9);
              var sjx = sRng2(), sjy = sRng2(), seenV = 0, py = gy + SVH[li];
              for(var mv = 0; mv < SVR; mv++){
                _r2(mv, sjx, sjy, sUv);
                _cosineHemi(0, 1, 0, sUv[0], sUv[1], sDir);
                if(_march(V, cx2, py, cz2, sDir[0], sDir[1], sDir[2], giR) < 0) seenV += V.trans + scatV * (1 - V.trans);
              }
              vvis[(li * vnz + vz) * vnx + vx] = seenV / SVR;
            }
          }
          progress(0.41 + 0.04 * (vz + 1) / vnz, 'sky volume');
        }
        skyVol = {nx: vnx, nz: vnz, heights: SVH, rays: SVR, worldX: worldX, worldZ: worldZ, vis: vvis, base: vbase};
      }

      //--- SURFACE PASS 2: INDIRECT, VIA VIRTUAL POINT LIGHTS ---------------------------
      //Computed on a COARSE grid and bilinearly upsampled. Indirect light is low-frequency —
      //that is the premise irradiance caching is built on — so evaluating it at 1/giGridDiv of
      //the lightmap costs N² less and loses nothing the eye can find, while the DIRECT term
      //above stays full-res and sharp. Every coarse point walks the WHOLE VPL set, which makes
      //this estimator DETERMINISTIC: neighbouring points see the same lights and cannot
      //disagree. That, not the ray count, is what kills the speckle.
      //
      //`bounces` is the bounce count, as it always was: each iteration folds the light we just
      //computed back into the surface's exitance and re-draws VPLs from it, so bounce 2 is the
      //light that already bounced once. bounces: 0 means no indirect at all.
      var cDiv = Math.max(1, P.giGridDiv | 0);
      var cw = Math.max(2, Math.ceil(sw / cDiv)), ch = Math.max(2, Math.ceil(shN / cDiv));
      var giCR = new Float32Array(cw * ch), giCG = new Float32Array(cw * ch), giCB = new Float32Array(cw * ch);
      var vplRng = _mulberry32(0x5bd1e995);
      var VPLS = [];                      //one set per bounce; the probes walk all of them
      var giFine = new Float32Array(3);   //scratch for the upsample
      for(var bnc = 0; bnc < maxBounce; bnc++){
        var VPL = _buildVPLs(exR, exG, exB, sw, shN, worldX, worldZ, V.H, P.vplCount | 0, vplRng);
        if(!VPL) break;                   //nothing is lit: there is nothing to bounce
        VPLS.push(VPL);
        for(iz = 0; iz < ch; iz++){
          for(ix = 0; ix < cw; ix++){
            var cx = (ix + 0.5) / cw * worldX, cz = (iz + 0.5) / ch * worldZ;
            var cn = _normalInto(V.H, cx, cz, sn);
            var cy = _terrainY(V.H, cx, cz);
            _vplIrradiance(V, VPL, cx + cn[0] * EPS_T, cy + cn[1] * EPS_T, cz + cn[2] * EPS_T,
                           cn[0], cn[1], cn[2], 1, 0, EPS_T, acc);
            var ci = iz * cw + ix;
            giCR[ci] = acc[0]; giCG[ci] = acc[1]; giCB[ci] = acc[2];
          }
          progress(0.42 + 0.18 * ((bnc + (iz + 1) / ch) / maxBounce), 'gi');
        }
        //Upsample into the lightmap (bilinear — the same filter the GPU would apply, done once
        //here). If another bounce follows, the light that just landed becomes light this
        //surface RE-radiates, so fold it into the exitance the next VPL draw samples.
        var more = (bnc + 1) < maxBounce;
        for(iz = 0; iz < shN; iz++){
          for(ix = 0; ix < sw; ix++){
            var fu = ((ix + 0.5) / sw) * cw - 0.5, fv = ((iz + 0.5) / shN) * ch - 0.5;
            var x0 = Math.floor(fu), y0 = Math.floor(fv);
            var tx = fu - x0, ty = fv - y0;
            var xa = _clamp(x0, 0, cw - 1), xb = _clamp(x0 + 1, 0, cw - 1);
            var ya = _clamp(y0, 0, ch - 1), yb = _clamp(y0 + 1, 0, ch - 1);
            var i00 = ya * cw + xa, i10 = ya * cw + xb, i01 = yb * cw + xa, i11 = yb * cw + xb;
            giFine[0] = (giCR[i00] * (1 - tx) + giCR[i10] * tx) * (1 - ty) + (giCR[i01] * (1 - tx) + giCR[i11] * tx) * ty;
            giFine[1] = (giCG[i00] * (1 - tx) + giCG[i10] * tx) * (1 - ty) + (giCG[i01] * (1 - tx) + giCG[i11] * tx) * ty;
            giFine[2] = (giCB[i00] * (1 - tx) + giCB[i10] * tx) * (1 - ty) + (giCB[i01] * (1 - tx) + giCB[i11] * tx) * ty;
            var si2 = iz * sw + ix;
            irrR[si2] += giFine[0]; irrG[si2] += giFine[1]; irrB[si2] += giFine[2];
            if(more){
              _albedoAtXZ(A, worldX, worldZ, (ix + 0.5) / sw * worldX, (iz + 0.5) / shN * worldZ, alb);
              exR[si2] = giFine[0] * alb[0] / Math.PI;
              exG[si2] = giFine[1] * alb[1] / Math.PI;
              exB[si2] = giFine[2] * alb[2] / Math.PI;
            }
          }
        }
      }
      //Peak irradiance we actually saw — reported so the editor can auto-expose the encode
      //range instead of the author guessing at it.
      var peakIrr = 0;
      for(i = 0; i < sw * shN; i++){
        var pk = Math.max(irrR[i], Math.max(irrG[i], irrB[i]));
        if(pk > peakIrr) peakIrr = pk;
      }
      progress(0.6, 'gi');

      //--- PROBE PASS ------------------------------------------------------------------
      var PD = _probeDims(worldX, worldZ, P, maxY - minY);
      var nx = PD.nx, ny = PD.ny, nz = PD.nz;
      var terrainLayout = P.probeLayout !== 'box';
      var LADDER = terrainLayout ? ALand.core.lights.probeLadder(ny, P.probeFirstM, P.probeTopM, P.probeRatio) : null;
      var bounds = {min: {x: 0, y: minY, z: 0}, max: {x: worldX, y: maxY, z: worldZ}};
      var probes = new Float32Array(nx * ny * nz * PROBE_STRIDE);
      var solidProbe = new Uint8Array(nx * ny * nz);
      var psx = nx > 1 ? worldX / (nx - 1) : 0, psy = ny > 1 ? (maxY - minY) / (ny - 1) : 0, psz = nz > 1 ? worldZ / (nz - 1) : 0;
      //Terrain layout: each column's base is the ground under it, read through the SAME
      //bilinear heightfield the rays march, so layer 0 is exactly probeFirstM above it.
      var probeBase = null, layerH = null;
      if(terrainLayout){
        probeBase = new Float32Array(nx * nz);
        for(iz = 0; iz < nz; iz++) for(ix = 0; ix < nx; ix++) probeBase[ix + nx * iz] = _terrainY(V.H, ix * psx, iz * psz);
        layerH = new Float32Array(ny);
        for(iy = 0; iy < ny; iy++) layerH[iy] = ALand.core.lights.probeLayerHeight(iy, LADDER);
      }

      for(iz = 0; iz < nz; iz++){
        for(iy = 0; iy < ny; iy++){
          for(ix = 0; ix < nx; ix++){
            var px = ix * psx, pz = iz * psz;
            var py = terrainLayout ? probeBase[ix + nx * iz] + layerH[iy] : minY + iy * psy;
            var pIdx = ix + nx * (iy + ny * iz);
            if(_insideSolid(V, px, py, pz)){ solidProbe[pIdx] = 1; continue; }

            var rng = _mulberry32((pIdx * 2654435761) ^ 0x9e3779b9);
            var o = pIdx * PROBE_STRIDE;

            //(a) DIRECT from the bake-only emitters: an area light / GI source is visible
            //from here, so it belongs in this probe's radiance. Point/spot are excluded —
            //the runtime already lights the object standing at this probe.
            for(i = 0; i < emitters.length; i++){
              var e = emitters[i];
              if(e.mode !== 'full') continue;
              var ex = e.x - px, ey = e.y - py, ez = e.z - pz;
              var ed = Math.sqrt(ex * ex + ey * ey + ez * ez);
              if(ed < 1e-4 || (e.cull > 0 && ed > e.cull)) continue;
              ex /= ed; ey /= ed; ez /= ed;
              //A probe has no normal: gather the emitter's irradiance on a surface FACING
              //it, then deposit that radiance as a lobe along its direction.
              _direct(V, [e], px, py, pz, ex, ey, ez, rng, P, acc, true, false, eps);
              if(acc[0] + acc[1] + acc[2] <= 0) continue;
              _shBasis(ex, ey, ez, sh);
              for(var c = 0; c < SH_COEFFS; c++){
                probes[o + c * 3]     += acc[0] * sh[c];
                probes[o + c * 3 + 1] += acc[1] * sh[c];
                probes[o + c * 3 + 2] += acc[2] * sh[c];
              }
            }

            //(b) BOUNCE — the SAME VPLs the terrain's indirect uses, so a wall and the ground
            //it stands on agree about where the bounce came from. Each VPL is deposited as a
            //lobe along its own direction, which is what gives an object bounce light on the
            //side that faces the lit ground (an ambient scalar cannot do that).
            //
            //A probe grid is 200k+ points, so probes walk a stratified SUBSET (vplProbeSamples)
            //rather than the whole set. Offsetting the stride per probe decorrelates the
            //subsets, and the estimator is aimed at real sources either way — this is a far
            //quieter thing than the sphere fan it replaces, which had to FIND the lit ground.
            for(var vs = 0; vs < VPLS.length; vs++){
              var VP = VPLS[vs];
              var vStride = Math.max(1, Math.ceil(VP.n / Math.max(1, P.vplProbeSamples | 0)));
              var vOff = (pIdx * 7919 + vs) % vStride;
              for(var vi = vOff; vi < VP.n; vi += vStride){
                var vx = VP.x[vi] - px, vy = VP.y[vi] - py, vz = VP.z[vi] - pz;
                var vd2 = vx * vx + vy * vy + vz * vz;
                if(vd2 < 1e-6) continue;
                var vd = Math.sqrt(vd2);
                vx /= vd; vy /= vd; vz /= vd;
                //Does the patch face this probe? (A probe has no normal of its own — the
                //receiver cosine is 1, and the lobe direction carries the geometry instead.)
                var vCosS = -(VP.nx[vi] * vx + VP.ny[vi] * vy + VP.nz[vi] * vz);
                if(vCosS <= 0) continue;
                var vVis = _transmit(V, px, py, pz, vx, vy, vz, vd - eps);
                if(vVis <= 0) continue;
                var vg = VP.K * vStride * vCosS * vVis / Math.max(vd2, VPL_MIN_D2);
                _shBasis(vx, vy, vz, sh);
                for(var c2 = 0; c2 < SH_COEFFS; c2++){
                  probes[o + c2 * 3]     += VP.r[vi] * vg * sh[c2];
                  probes[o + c2 * 3 + 1] += VP.g[vi] * vg * sh[c2];
                  probes[o + c2 * 3 + 2] += VP.b[vi] * vg * sh[c2];
                }
              }
            }
          }
        }
        progress(0.6 + 0.4 * (iz + 1) / nz, 'probes');
      }

      //Probes buried in solid copy the nearest air probe in their column (above, then
      //below) so the runtime's trilerp near the ground never blends against a black void.
      for(iz = 0; iz < nz; iz++) for(ix = 0; ix < nx; ix++){
        for(iy = 0; iy < ny; iy++){
          var idx = ix + nx * (iy + ny * iz);
          if(!solidProbe[idx]) continue;
          var src = -1, uy, dyi;
          for(uy = iy + 1; uy < ny; uy++){ var ui = ix + nx * (uy + ny * iz); if(!solidProbe[ui]){ src = ui; break; } }
          if(src < 0) for(dyi = iy - 1; dyi >= 0; dyi--){ var di = ix + nx * (dyi + ny * iz); if(!solidProbe[di]){ src = di; break; } }
          if(src < 0) continue;                    //fully solid column: stays black, correctly
          var oD = idx * PROBE_STRIDE, oS = src * PROBE_STRIDE;
          for(var f = 0; f < PROBE_STRIDE; f++) probes[oD + f] = probes[oS + f];
        }
      }

      progress(1, 'done');

      //AUTO-EXPOSE the encode range. The tiles (and the editor's live lightmap texture)
      //sqrt-encode irradiance into a byte over `irradianceRange` — anything brighter CLIPS.
      //A fixed default is a trap: a candle peaks under 1 lx and a bright GI source peaks in
      //the thousands, and clipping the latter doesn't just lose detail, it flat-tops the
      //hotspot AND skews its hue (ACES turns a blown saturated red into orange/yellow). So
      //unless the caller pins a range explicitly, we fit it to what this bake actually
      //measured. sqrt encoding keeps the dim tail alive even when the ceiling is high: at a
      //2771 lx range the smallest step is still ~0.04 lx.
      //
      //ROUNDED, and rounded HERE. The raw fit (peak × 1.02) is a float that moves a little
      //on every bake — a lamp nudged a metre re-scales every GI byte on disk, so re-baking a
      //world rewrites tiles that are visually identical. Worse, the exporter and the editor's
      //live texture would each carry their own copy of the number and drift apart. Snapping
      //to a 1-2-5 ladder means small authoring changes land on the SAME range and the tiles
      //stay byte-stable, and doing it inside the bake means live and disk agree by
      //construction rather than by two call sites remembering to round the same way.
      //A LADDER, not a linear ceiling: irradiance spans four decades (a candle to a sunlit
      //panel), so the friendly-number trick water plays with maxDepth is the wrong shape.
      var range = (opts.params && opts.params.irradianceRange != null)
        ? P.irradianceRange
        : _friendlyRange(peakIrr);

      return {
        version: VERSION,
        bounds: bounds,
        //[lo, hi] metres of GROUND, distinct from bounds.min.y/max.y above.
        relief: [reliefLo, reliefHi],
        dims: {nx: nx, ny: ny, nz: nz},
        //'terrain' → probe (ix,iy,iz) sits at base[ix + nx*iz] + probeLayerHeight(iy, layers).
        layout: terrainLayout ? 'terrain' : 'box',
        layers: LADDER,
        base: probeBase,
        probes: probes,
        stride: PROBE_STRIDE,
        //Per placed object, aligned with the `objects` input (null with none): see the OBJECT SKY
        //pass. {heights, rays, vis: n×3 (bottom/mid/top samples), bottom, height, ids}.
        objectSky: objSky,
        //The same sky on a terrain-following grid, for moving receivers (see the SKY VOLUME pass):
        //{nx, nz, heights, rays, worldX, worldZ, vis: layer-major (layer, z, x), base: ground per column}.
        skyVolume: skyVol,
        surface: {
          n: sN, worldX: worldX, worldZ: worldZ,
          irrR: irrR, irrG: irrG, irrB: irrB,
          ao: aoF, bentX: bentX, bentZ: bentZ, skyVis: skyV,
          irradianceRange: range
        },
        //The world's MEAN ground albedo (linear RGB). The albedo grid is a bake input and
        //never ships, but objects' analytic sun ground-bounce (ObjectMaterial
        //alandGroundBounce) needs SOME colour for the ground it bounces off — without this it
        //was the default grey on every world, so a red-rock canyon never warmed its props.
        groundAlbedo: _meanAlbedo(A),
        emitters: emitters,
        stats: {
          probes: nx * ny * nz,
          statics: _countMode(emitters, 'bounce'),
          gi: _countMode(emitters, 'full'),
          surfaceTexels: sN * sN,
          peakIrradiance: peakIrr,
          irradianceRange: range,
          //The real resolution of the traced terrain — the number that used to be voxelSize,
          //and the one to look at when a shadow edge is coarser than you wanted.
          terrainCellM: Math.max(V.H.cw, V.H.ch),
          heightGrid: w + '×' + h,
          //Objects are exact oriented boxes now (③h) — no voxel grid, so no size to report.
          objectCount: V.obj ? V.obj.list.length : 0
        }
      };
    }
  };

  function _countMode(emitters, mode){
    var n = 0;
    for(var i = 0; i < emitters.length; i++) if(emitters[i].mode === mode) n++;
    return n;
  }

  //Peak irradiance (lux) → a STABLE encode ceiling: the smallest rung of the 1-2-5-10 ladder
  //that is ≥ the peak. Rounding UP is the whole trick, and it replaces the old 2% headroom
  //rather than adding to it — at lx == range the sqrt encode yields byte 255 exactly, which
  //is representable, so a peak sitting precisely on the ceiling does not clip and needs no
  //slack. Keeping the slack would have cost idempotency: ×1.02 turns 100 into 200, then 200
  //into 500, so any path that ever fed a range back through would ratchet it upward a decade
  //at a time. As written, a rung maps to itself, the function is monotonic, and it never
  //returns less than 1 (a world lit only by sky peaks at 0).
  function _friendlyRange(peakIrr){
    var v = Math.max(1, +peakIrr || 0);
    var e = Math.pow(10, Math.floor(Math.log10(v)));
    var m = v / e;
    //m === 10 is reachable when log10 lands a hair low on an exact decade (log10(1000) can
    //floor to 2); the final rung catches it and yields the decade itself. Do not "fix".
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * e;
  }

  //Placed boxes → world-space solids. y omitted → the box sits on the terrain at (x,z).
  function _normObjects(list, grid, w, h, worldX, worldZ, yLo, yScale){
    var out = [];
    for(var i = 0; i < (list || []).length; i++){
      var o = list[i];
      if(!o) continue;
      //HOW THIS OBJECT BLOCKS LIGHT. A bounding box is a fine model of a shed and a terrible
      //model of a tree — a tree's box is mostly air. Baking a scattered forest as opaque
      //bricks collapses the ground's AO and sky visibility to nothing, and since those two
      //occlude the AMBIENT term, the forest floor goes black while the canopy stays lit. So
      //an asset declares what it is:
      //  'solid'   (default) an opaque brick — rays stop at its surface.
      //  'foliage' a PARTICIPATING MEDIUM — rays cross it and are attenuated (Beer–Lambert,
      //            `foliageDensity` per metre of path). A canopy dapples the light instead
      //            of sealing the sky, which is the difference between a wood and a bunker.
      //  'none'    invisible to light (grass, pebbles, small dressing).
      var occ = (o.occlusion === 'foliage' || o.occlusion === 'none') ? o.occlusion : 'solid';
      //'none' stays in the list: it blocks no light (_buildObjectVoxels skips it) but it still
      //RECEIVES light, so the object sky pass samples it like any other object.
      var sx = Math.max(0.01, +o.sx || 0), sy = Math.max(0.01, +o.sy || 0), sz = Math.max(0.01, +o.sz || 0);
      var x = +o.x || 0, z = +o.z || 0;
      var y = (o.y != null) ? +o.y : (yLo + _heightAt(grid, w, h, worldX, worldZ, x, z) * yScale);
      out.push({x: x, y: y, z: z, yaw: +o.yaw || 0, sx: sx, sy: sy, sz: sz,
                albedo: o.albedo || null, occlusion: occ, id: o.id != null ? o.id : null});
    }
    return out;
  }

  if(typeof module !== 'undefined' && module.exports) module.exports = T.LightBake;
})();
