//LightBake — the round-2 lighting solver: static lights + GI sources → an SH-L2 probe
//grid (for objects) and a terrain surface field (irradiance lightmap + AO + bent normal
//+ sky visibility). The lighting analogue of SoundProbeBake, and deliberately built on
//the same bones: voxelize the world once, then march Amanatides–Woo DDA rays through it.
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
    probeSpacing:     16,     //m between probes horizontally
    probeSpacingY:    8,      //m between probe layers
    maxProbesPerAxis: 96,     //hard cap on nx/nz
    maxProbeLayers:   10,     //hard cap on ny
    headroom:         24,     //m of probed air above the highest solid
    probeRays:        48,     //Fibonacci-sphere directions per probe
    probeRayDist:     128,    //m — beyond this a probe ray has left the scene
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
    areaSamples:      8,      //shadow/area samples per panel or sphere emitter
    voxelSize:        2,      //m — solid/air resolution the rays march
    maxVoxels:        64e6,   //voxel budget; voxelSize grows to fit
    albedoGridN:      256,    //surface-albedo sample resolution per axis
    irradianceRange:  64,     //lx — the encode ceiling for tiles (sqrt-encoded); also the clamp
    emitterCutoff:    0.02    //lx — an emitter stops mattering below this; sets its cull radius
  };

  //--- small pure helpers -------------------------------------------------------------

  function _clamp(v, lo, hi){ return v < lo ? lo : (v > hi ? hi : v); }

  function _fibonacciSphere(n){
    var dirs = new Float32Array(n * 3), golden = Math.PI * (3 - Math.sqrt(5));
    for(var i = 0; i < n; i++){
      var y = 1 - (i + 0.5) * 2 / n;
      var r = Math.sqrt(1 - y * y), th = golden * i;
      dirs[i * 3] = Math.cos(th) * r; dirs[i * 3 + 1] = y; dirs[i * 3 + 2] = Math.sin(th) * r;
    }
    return dirs;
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

  //Terrain normal by central differences on the world-space heightfield.
  function _normalAt(grid, w, h, worldX, worldZ, yScale, wx, wz){
    var ex = worldX / (w - 1), ez = worldZ / (h - 1);
    var hL = _heightAt(grid, w, h, worldX, worldZ, wx - ex, wz) * yScale;
    var hR = _heightAt(grid, w, h, worldX, worldZ, wx + ex, wz) * yScale;
    var hD = _heightAt(grid, w, h, worldX, worldZ, wx, wz - ez) * yScale;
    var hU = _heightAt(grid, w, h, worldX, worldZ, wx, wz + ez) * yScale;
    var nx = (hL - hR) / (2 * ex), nz = (hD - hU) / (2 * ez);
    var l = Math.sqrt(nx * nx + 1 + nz * nz) || 1;
    return [nx / l, 1 / l, nz / l];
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

  //--- voxel field --------------------------------------------------------------------
  //Solid/air over [0,worldX]×[minY,maxY]×[0,worldZ]. Value 0 = air, 1 = terrain,
  //2+k = objects[k] (so a hit can look up whose albedo it just bounced off).
  //Layout matches SoundProbeBake: idx = (cz * vy + cy) * vx + cx.
  function _buildVoxels(V, grid, w, h, worldX, worldZ, yLo, yScale, objects, minY, maxY, P, progress){
    var vs = P.voxelSize;
    var vx, vy, vz;
    for(;;){
      vx = Math.max(2, Math.ceil(worldX / vs));
      vy = Math.max(2, Math.ceil((maxY - minY) / vs));
      vz = Math.max(2, Math.ceil(worldZ / vs));
      if(vx * vy * vz <= P.maxVoxels) break;
      vs *= 1.26;
    }
    var solid = new Uint8Array(vx * vy * vz);
    var cx, cy, cz, i;
    for(cz = 0; cz < vz; cz++){
      for(cx = 0; cx < vx; cx++){
        var wxc = (cx + 0.5) * vs, wzc = (cz + 0.5) * vs;
        var ty = yLo + _heightAt(grid, w, h, worldX, worldZ, wxc, wzc) * yScale;
        var top = Math.min(vy, Math.ceil((ty - minY) / vs));
        var base = cz * vy * vx;
        for(cy = 0; cy < top; cy++) solid[base + cy * vx + cx] = 1;
      }
      if((cz & 31) === 0) progress(0.02 + 0.10 * cz / vz, 'voxelize');
    }
    for(i = 0; i < objects.length; i++) _fillObject(solid, vx, vy, vz, vs, minY, objects[i], Math.min(255, 2 + i));
    V.solid = solid; V.vx = vx; V.vy = vy; V.vz = vz; V.vs = vs; V.minY = minY;
    return V;
  }

  //Yaw-rotated OBB fill, tested at voxel centres inside the box's AABB.
  function _fillObject(solid, vx, vy, vz, vs, minY, o, value){
    var c = Math.cos(-o.yaw), s = Math.sin(-o.yaw);
    var hx = o.sx / 2, hy = o.sy / 2, hz = o.sz / 2;
    var cx0 = o.x, cy0 = o.y + hy, cz0 = o.z;
    var r = Math.sqrt(hx * hx + hz * hz);
    var i0 = Math.max(0, Math.floor((cx0 - r) / vs)), i1 = Math.min(vx - 1, Math.ceil((cx0 + r) / vs));
    var k0 = Math.max(0, Math.floor((cz0 - r) / vs)), k1 = Math.min(vz - 1, Math.ceil((cz0 + r) / vs));
    var j0 = Math.max(0, Math.floor((o.y - minY) / vs)), j1 = Math.min(vy - 1, Math.ceil((o.y + o.sy - minY) / vs));
    for(var k = k0; k <= k1; k++) for(var j = j0; j <= j1; j++) for(var i = i0; i <= i1; i++){
      var px = (i + 0.5) * vs - cx0, py = minY + (j + 0.5) * vs - cy0, pz = (k + 0.5) * vs - cz0;
      var lx = px * c - pz * s, lz = px * s + pz * c;
      if(Math.abs(lx) <= hx && Math.abs(py) <= hy && Math.abs(lz) <= hz) solid[(k * vy + j) * vx + i] = value;
    }
  }

  //Amanatides–Woo DDA. Returns the distance to the first solid voxel, or -1 if the ray
  //escapes (leaves the field or outruns maxDist). Hit details land on the field object
  //(hitValue / hitAxis / hitSign / hitX / hitZ) — one scratch record, no allocation.
  function _march(V, ox, oy, oz, dx, dy, dz, maxDist){
    var vs = V.vs, vx = V.vx, vy = V.vy, vz = V.vz, solid = V.solid, minY = V.minY;
    //Reject non-finite inputs up front. NaN indices defeat EVERY bounds test below
    //(NaN < 0 and NaN >= vx are both false), so a single NaN would march forever.
    if(!(ox === ox && oy === oy && oz === oz && dx === dx && dy === dy && dz === dz)) return -1;
    var ix = Math.floor(ox / vs), iy = Math.floor((oy - minY) / vs), iz = Math.floor(oz / vs);
    if(ix < 0 || iy < 0 || iz < 0 || ix >= vx || iy >= vy || iz >= vz) return -1;
    var stepX = dx > 0 ? 1 : -1, stepY = dy > 0 ? 1 : -1, stepZ = dz > 0 ? 1 : -1;
    var nextX = (dx > 0 ? (ix + 1) * vs - ox : ox - ix * vs);
    var nextY = (dy > 0 ? minY + (iy + 1) * vs - oy : oy - (minY + iy * vs));
    var nextZ = (dz > 0 ? (iz + 1) * vs - oz : oz - iz * vs);
    //A ray parallel to an axis never crosses that axis's planes: tMax/tDelta are +∞.
    //Computing them as nextX·(1/|dx|) instead would hand back 0·∞ = NaN whenever the
    //origin sits EXACTLY on a voxel plane — which probes do constantly, since they land on
    //round world coordinates. That NaN then loses every `<` comparison, so the else-branch
    //fires, a hit gets recorded at t = NaN, and the bounce origin turns to NaN. Hence the
    //explicit zero test: no 0·∞ anywhere on this path.
    var tMaxX = dx !== 0 ? nextX / Math.abs(dx) : Infinity;
    var tMaxY = dy !== 0 ? nextY / Math.abs(dy) : Infinity;
    var tMaxZ = dz !== 0 ? nextZ / Math.abs(dz) : Infinity;
    var tDeltaX = dx !== 0 ? vs / Math.abs(dx) : Infinity;
    var tDeltaY = dy !== 0 ? vs / Math.abs(dy) : Infinity;
    var tDeltaZ = dz !== 0 ? vs / Math.abs(dz) : Infinity;
    //A zero direction vector (degenerate relaunch) crosses nothing: it can only escape.
    if(tMaxX === Infinity && tMaxY === Infinity && tMaxZ === Infinity) return -1;
    var t = 0, axis = 0, sign = 0;
    for(;;){
      if(tMaxX < tMaxY && tMaxX < tMaxZ){ ix += stepX; t = tMaxX; tMaxX += tDeltaX; axis = 0; sign = -stepX; }
      else if(tMaxY < tMaxZ){            iy += stepY; t = tMaxY; tMaxY += tDeltaY; axis = 1; sign = -stepY; }
      else {                             iz += stepZ; t = tMaxZ; tMaxZ += tDeltaZ; axis = 2; sign = -stepZ; }
      if(t > maxDist) return -1;
      if(ix < 0 || iy < 0 || iz < 0 || ix >= vx || iy >= vy || iz >= vz) return -1;
      var val = solid[(iz * vy + iy) * vx + ix];
      if(val){
        V.hitValue = val; V.hitAxis = axis; V.hitSign = sign;
        V.hitX = ox + dx * t; V.hitY = oy + dy * t; V.hitZ = oz + dz * t;
        return t;
      }
    }
  }

  //Shadow ray: is anything solid between p and a point `dist` away along (dx,dy,dz)?
  //Both endpoints are nudged off their surfaces by the caller; we only need occluded/not.
  function _occluded(V, ox, oy, oz, dx, dy, dz, dist){
    return _march(V, ox, oy, oz, dx, dy, dz, dist) >= 0;
  }

  //--- emitters ------------------------------------------------------------------------
  //Turn placed light records (with world Y already resolved by the caller) into the flat
  //emitter list the tracer walks. This is THE place the bake/runtime split is decided —
  //see the header. `lights` are core/lights.normalizeLight records plus a resolved `y`;
  //`meshInstances` resolves a GI 'mesh' source into its placed object boxes.
  //
  //Skipped: non-static 'rt' lights (they are purely real-time) and anything carrying a
  //`condition` (v1 — a conditional light has no single baked truth).
  function _buildEmitters(lights, resolveColor, meshInstances, P){
    var out = [];
    for(var i = 0; i < (lights || []).length; i++){
      var L = lights[i];
      if(!L || L.condition) continue;
      var gi = L.lightKind === 'gi';
      if(!gi && !L.static) continue;                 //dynamic rt light: real-time only
      var col = resolveColor(L);
      var bounce = L.bounce != null ? L.bounce : 1;
      var e;
      if(gi){
        var g = L.gi || {}, ge = _hexRGB(g.emissive || '#ffffff'), gL = g.emissiveIntensity || 0;
        var gcol = [ge[0] * gL, ge[1] * gL, ge[2] * gL];       //nits, per channel
        if(g.shape === 'mesh'){
          //A tagged asset: EVERY placed instance of it is an emissive surface. v1 treats
          //each instance's box as a uniform-radiance sphere at its centre — coarse, but a
          //bounce source's job is colour and falloff, not silhouette.
          var insts = (meshInstances && meshInstances(g.assetId)) || [];
          for(var m = 0; m < insts.length; m++){
            var b = insts[m];
            var rr = 0.5 * ((b.sx + b.sy + b.sz) / 3);
            out.push(_emitter('sphere', b.x, b.y + b.sy / 2, b.z, gcol, bounce, L.id + ':' + m, {radius: Math.max(0.05, rr)}, P));
          }
          continue;
        }
        if(g.shape === 'rect' || g.shape === 'disc'){
          e = _panel(L, g.shape === 'disc' ? 'disc' : 'quad', gcol, bounce, P);
        } else {
          e = _emitter('sphere', L.x, L.y, L.z, gcol, bounce, L.id, {radius: Math.max(0.05, g.radius || 1)}, P);
        }
        out.push(e);
        continue;
      }
      //Static real-time light: point/spot bake as BOUNCE ONLY (their direct is live);
      //an area light bakes FULL (direct + bounce) unless the author kept it live.
      var icol = [col[0] * L.intensity, col[1] * L.intensity, col[2] * L.intensity];
      if(L.kind === 'area'){
        if(L.keepLive) continue;                     //author opted back into live LTC: don't double it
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
    return e;
  }

  function _emitter(type, x, y, z, col, bounce, id, extra, P){
    var e = {id: id, type: type, mode: 'full', x: x, y: y, z: z,
             r: col[0], g: col[1], b: col[2], bounce: bounce};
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

  function _hexRGB(hex){
    var h = String(hex || '').replace('#', '');
    if(h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    if(h.length !== 6 || /[^0-9a-fA-F]/.test(h)) return [1, 1, 1];
    return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255];
  }

  //--- direct lighting -----------------------------------------------------------------
  //Irradiance (lx, per channel) arriving at point p with normal n from ONE emitter,
  //shadow-rayed. `wantMode` filters the bake/runtime split: pass 'full' to gather only
  //what the runtime does NOT already light (area + GI direct), or null to gather every
  //emitter (what a BOUNCE point sees — the wall doesn't care which light hit it).
  //`scaleBounce` applies the light's GI multiplier (indirect gathers only).
  //
  //Accumulates into `acc` [r,g,b]; returns nothing.
  function _directFrom(V, e, px, py, pz, nx, ny, nz, rng, P, acc, scaleBounce){
    var eps = V.vs * 0.5 + 1e-3;
    var k = scaleBounce ? e.bounce : 1;
    if(k <= 0) return;
    var dx, dy, dz, d2, d, ndl, atten, i, samples, contrib;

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
      if(_occluded(V, px + nx * eps, py + ny * eps, pz + nz * eps, dx, dy, dz, d - eps * 2)) return;
      contrib = ndl * atten * k;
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
      if(_occluded(V, px + nx * eps, py + ny * eps, pz + nz * eps, dx, dy, dz, Math.max(0, d - e.radius - eps))) return;
      contrib = ndl * omega * k;
      acc[0] += e.r * contrib; acc[1] += e.g * contrib; acc[2] += e.b * contrib;
      return;
    }

    //Panel (quad / disc): stratified Monte-Carlo over the emitting surface. THIS is the
    //shadow the runtime can never draw — every sample carries its own shadow ray, so the
    //penumbra width comes out of the panel's real size, for free.
    samples = P.areaSamples | 0;
    if(samples < 1) samples = 1;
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
      if(_occluded(V, px + nx * eps, py + ny * eps, pz + nz * eps, dx, dy, dz, d - eps * 2)) continue;
      s = ndl * cosE / d2;
      sr += s; sg += s; sb += s;
    }
    acc[0] += e.r * sr * perSample;
    acc[1] += e.g * sg * perSample;
    acc[2] += e.b * sb * perSample;
  }

  //Total direct irradiance at (p, n). mode 'full' = only the emitters the runtime does not
  //light (area + GI); mode null = every emitter (a bounce surface sees them all).
  function _direct(V, emitters, px, py, pz, nx, ny, nz, rng, P, acc, wantFullOnly, scaleBounce){
    acc[0] = 0; acc[1] = 0; acc[2] = 0;
    for(var i = 0; i < emitters.length; i++){
      var e = emitters[i];
      if(wantFullOnly && e.mode !== 'full') continue;
      _directFrom(V, e, px, py, pz, nx, ny, nz, rng, P, acc, scaleBounce);
    }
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

  //Voxel face normal of the last hit (axis-aligned — coarse, but a bounce is diffuse).
  function _hitNormal(V, out){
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
    SURFACE_FIELDS: SURFACE_FIELDS,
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
    //→ {version, bounds, dims, probes, surface, emitters, stats} | null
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
      var minY = yLo + minH * yScale - 2;
      var maxY = yLo + maxH * yScale;
      for(i = 0; i < objects.length; i++){ var ot = objects[i].y + objects[i].sy; if(ot > maxY) maxY = ot; }
      //Lights live in the air too — a lamp above the highest ridge must be inside the field.
      var lights = opts.lights || [];
      for(i = 0; i < lights.length; i++){ if(lights[i] && lights[i].y > maxY) maxY = lights[i].y; }
      maxY += P.headroom;

      var V = _buildVoxels({}, grid, w, h, worldX, worldZ, yLo, yScale, objects, minY, maxY, P, progress);

      var objAlbedo = [DEFAULT_ALBEDO, DEFAULT_ALBEDO];
      for(i = 0; i < objects.length; i++) objAlbedo.push(objects[i].albedo || DEFAULT_ALBEDO);

      //--- painted albedo -------------------------------------------------------------
      var A = opts.albedoGrid && opts.albedoGrid.n >= 2 ? opts.albedoGrid
            : this.sampleAlbedoGrid(opts.albedoAt, Math.min(P.albedoGridN, V.vx, V.vz), worldX, worldZ);

      //--- emitters -------------------------------------------------------------------
      var CL = ALand.core.lights;
      var emitters = _buildEmitters(lights, function(L){ return CL.resolveColor(L); }, opts.meshInstances, P);
      progress(0.14, 'emitters');

      var acc = [0, 0, 0], acc2 = [0, 0, 0], alb = [0, 0, 0], hitN = [0, 0, 0], dir = [0, 0, 0], sh = new Float32Array(SH_COEFFS);
      var eps = V.vs * 0.5 + 1e-3;

      //--- PROBE PASS ------------------------------------------------------------------
      var nx = _clamp(Math.round(worldX / P.probeSpacing) + 1, 2, P.maxProbesPerAxis) | 0;
      var nz = _clamp(Math.round(worldZ / P.probeSpacing) + 1, 2, P.maxProbesPerAxis) | 0;
      var ny = _clamp(Math.round((maxY - minY) / P.probeSpacingY) + 1, 2, P.maxProbeLayers) | 0;
      var bounds = {min: {x: 0, y: minY, z: 0}, max: {x: worldX, y: maxY, z: worldZ}};
      var probes = new Float32Array(nx * ny * nz * PROBE_STRIDE);
      var solidProbe = new Uint8Array(nx * ny * nz);
      var psx = nx > 1 ? worldX / (nx - 1) : 0, psy = ny > 1 ? (maxY - minY) / (ny - 1) : 0, psz = nz > 1 ? worldZ / (nz - 1) : 0;
      var dirs = _fibonacciSphere(P.probeRays | 0), N = P.probeRays | 0;
      var wSH = 4 * Math.PI / N;                  //Monte-Carlo weight for a uniform sphere fan
      var maxBounce = Math.max(0, P.bounces | 0);

      for(iz = 0; iz < nz; iz++){
        for(iy = 0; iy < ny; iy++){
          for(ix = 0; ix < nx; ix++){
            var px = ix * psx, py = minY + iy * psy, pz = iz * psz;
            var pIdx = ix + nx * (iy + ny * iz);
            var pvx = _clamp((px / V.vs) | 0, 0, V.vx - 1),
                pvy = _clamp(((py - minY) / V.vs) | 0, 0, V.vy - 1),
                pvz = _clamp((pz / V.vs) | 0, 0, V.vz - 1);
            if(V.solid[(pvz * V.vy + pvy) * V.vx + pvx]){ solidProbe[pIdx] = 1; continue; }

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
              _direct(V, [e], px, py, pz, ex, ey, ez, rng, P, acc, true, false);
              if(acc[0] + acc[1] + acc[2] <= 0) continue;
              _shBasis(ex, ey, ez, sh);
              for(var c = 0; c < SH_COEFFS; c++){
                probes[o + c * 3]     += acc[0] * sh[c];
                probes[o + c * 3 + 1] += acc[1] * sh[c];
                probes[o + c * 3 + 2] += acc[2] * sh[c];
              }
            }

            //(b) BOUNCE: fan the sphere, and every surface a ray lands on re-radiates what
            //IT sees (from every emitter, point/spot included — that is the whole bounce).
            for(var r = 0; r < N; r++){
              var ox = px, oy = py, oz = pz;
              var dx = dirs[r * 3], dy = dirs[r * 3 + 1], dz = dirs[r * 3 + 2];
              var tr = 1, rr2, rg2, rb2;
              var radR = 0, radG = 0, radB = 0;
              for(var b = 0; b < maxBounce; b++){
                var dist = _march(V, ox, oy, oz, dx, dy, dz, P.probeRayDist);
                if(dist < 0) break;                        //escaped: the sky is the runtime's job
                _hitNormal(V, hitN);
                _albedoAtHit(V, A, worldX, worldZ, objAlbedo, alb);
                var hx = V.hitX + hitN[0] * eps, hy = V.hitY + hitN[1] * eps, hz = V.hitZ + hitN[2] * eps;
                //What this patch of ground is lit by (all emitters, GI-scaled) → what it
                //re-radiates (Lambert: E·albedo/π).
                _direct(V, emitters, hx, hy, hz, hitN[0], hitN[1], hitN[2], rng, P, acc2, false, true);
                rr2 = acc2[0] * alb[0] / Math.PI;
                rg2 = acc2[1] * alb[1] / Math.PI;
                rb2 = acc2[2] * alb[2] / Math.PI;
                radR += tr * rr2; radG += tr * rg2; radB += tr * rb2;
                tr *= (alb[0] + alb[1] + alb[2]) / 3;
                if(tr < 0.02) break;
                //Relaunch, cosine-weighted about the face we hit.
                _cosineHemi(hitN[0], hitN[1], hitN[2], rng(), rng(), dir);
                ox = hx; oy = hy; oz = hz;
                dx = dir[0]; dy = dir[1]; dz = dir[2];
              }
              if(radR + radG + radB <= 0) continue;
              _shBasis(dirs[r * 3], dirs[r * 3 + 1], dirs[r * 3 + 2], sh);
              for(var c2 = 0; c2 < SH_COEFFS; c2++){
                probes[o + c2 * 3]     += radR * sh[c2] * wSH;
                probes[o + c2 * 3 + 1] += radG * sh[c2] * wSH;
                probes[o + c2 * 3 + 2] += radB * sh[c2] * wSH;
              }
            }
          }
        }
        progress(0.15 + 0.45 * (iz + 1) / nz, 'probes');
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

      //--- SURFACE PASS ----------------------------------------------------------------
      //The terrain's own lightmap. Direct here is the sharp shadow an area light throws;
      //the hemisphere fan doubles as AO, bent normal, sky visibility AND the bounce gather
      //(one set of rays, four answers — they are all the same integral).
      var sN = _clamp(Math.round(Math.max(worldX, worldZ) / P.surfaceTexelM), 16, P.maxSurfaceN) | 0;
      var sw = sN, shN = sN;
      var irrR = new Float32Array(sw * shN), irrG = new Float32Array(sw * shN), irrB = new Float32Array(sw * shN);
      var aoF = new Float32Array(sw * shN), bentX = new Float32Array(sw * shN), bentZ = new Float32Array(sw * shN);
      var skyV = new Float32Array(sw * shN);
      var M = P.surfaceRays | 0;
      var giR = P.giRadius, aoR = P.aoRadius;
      //Peak irradiance we actually saw — reported so the editor can suggest a sane
      //irradianceRange instead of the author guessing at an exposure.
      var peakIrr = 0;

      for(iz = 0; iz < shN; iz++){
        for(ix = 0; ix < sw; ix++){
          var si = iz * sw + ix;
          var wx = (ix + 0.5) / sw * worldX, wz = (iz + 0.5) / shN * worldZ;
          var wy = yLo + _heightAt(grid, w, h, worldX, worldZ, wx, wz) * yScale;
          var n = _normalAt(grid, w, h, worldX, worldZ, yScale, wx, wz);
          var sRng = _mulberry32((si * 2246822519) ^ 0x85ebca6b);
          //Lift off the surface by a voxel: the voxelized ground is a staircase and the
          //true heightfield point can sit just inside it — self-shadowing acne, otherwise.
          var ppx = wx + n[0] * eps, ppy = wy + n[1] * eps + V.vs * 0.5, ppz = wz + n[2] * eps;

          //(a) direct — bake-only emitters (area + GI). Real shadow rays, real penumbrae.
          _direct(V, emitters, ppx, ppy, ppz, n[0], n[1], n[2], sRng, P, acc, true, false);
          var dR = acc[0], dG = acc[1], dB = acc[2];

          //(b) hemisphere fan — AO / skyVis / bent normal / bounce, from ONE set of rays.
          var open = 0, aoOpen = 0, bx = 0, bz = 0, by = 0;
          var giR2 = 0, giG2 = 0, giB2 = 0;
          var hjx = sRng(), hjy = sRng(), huv = _uvScratch;
          for(var m = 0; m < M; m++){
            _r2(m, hjx, hjy, huv);
            _cosineHemi(n[0], n[1], n[2], huv[0], huv[1], dir);
            var hd = _march(V, ppx, ppy, ppz, dir[0], dir[1], dir[2], giR);
            if(hd < 0){
              //Nothing within the GI radius: this ray sees open sky.
              open++; aoOpen++;
              bx += dir[0]; by += dir[1]; bz += dir[2];
              continue;
            }
            //Occluded. AO only counts CONTACT occlusion (inside aoRadius) — a distant ridge
            //should darken the sky term, not smear a dirt shadow across the whole valley.
            if(hd > aoR) aoOpen++;
            _hitNormal(V, hitN);
            _albedoAtHit(V, A, worldX, worldZ, objAlbedo, alb);
            var qx = V.hitX + hitN[0] * eps, qy = V.hitY + hitN[1] * eps, qz = V.hitZ + hitN[2] * eps;
            _direct(V, emitters, qx, qy, qz, hitN[0], hitN[1], hitN[2], sRng, P, acc2, false, true);
            giR2 += acc2[0] * alb[0] / Math.PI;
            giG2 += acc2[1] * alb[1] / Math.PI;
            giB2 += acc2[2] * alb[2] / Math.PI;
          }
          //Cosine-weighted estimator: E = π · mean(radiance). skyVis/AO are plain fractions
          //(the cosine weighting is exactly what a diffuse surface wants).
          var invM = 1 / M;
          irrR[si] = dR + Math.PI * giR2 * invM;
          irrG[si] = dG + Math.PI * giG2 * invM;
          irrB[si] = dB + Math.PI * giB2 * invM;
          skyV[si] = open * invM;
          aoF[si]  = aoOpen * invM;
          var bl = Math.sqrt(bx * bx + by * by + bz * bz);
          if(bl > 1e-5){ bentX[si] = bx / bl; bentZ[si] = bz / bl; }
          else { bentX[si] = n[0]; bentZ[si] = n[2]; }     //fully enclosed: fall back to the geometric normal
          var pk = Math.max(irrR[si], irrG[si], irrB[si]);
          if(pk > peakIrr) peakIrr = pk;
        }
        progress(0.6 + 0.4 * (iz + 1) / shN, 'surface');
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
      var range = (opts.params && opts.params.irradianceRange != null)
        ? P.irradianceRange
        : Math.max(1, peakIrr * 1.02);   //2% headroom so the very peak texel doesn't clip

      return {
        version: VERSION,
        bounds: bounds,
        dims: {nx: nx, ny: ny, nz: nz},
        probes: probes,
        stride: PROBE_STRIDE,
        surface: {
          n: sN, worldX: worldX, worldZ: worldZ,
          irrR: irrR, irrG: irrG, irrB: irrB,
          ao: aoF, bentX: bentX, bentZ: bentZ, skyVis: skyV,
          irradianceRange: range
        },
        emitters: emitters,
        stats: {
          probes: nx * ny * nz,
          statics: _countMode(emitters, 'bounce'),
          gi: _countMode(emitters, 'full'),
          surfaceTexels: sN * sN,
          peakIrradiance: peakIrr,
          irradianceRange: range,
          voxelSize: V.vs,
          voxels: V.vx * V.vy * V.vz
        }
      };
    }
  };

  function _countMode(emitters, mode){
    var n = 0;
    for(var i = 0; i < emitters.length; i++) if(emitters[i].mode === mode) n++;
    return n;
  }

  //Placed boxes → world-space solids. y omitted → the box sits on the terrain at (x,z).
  function _normObjects(list, grid, w, h, worldX, worldZ, yLo, yScale){
    var out = [];
    for(var i = 0; i < (list || []).length; i++){
      var o = list[i];
      if(!o) continue;
      var sx = Math.max(0.01, +o.sx || 0), sy = Math.max(0.01, +o.sy || 0), sz = Math.max(0.01, +o.sz || 0);
      var x = +o.x || 0, z = +o.z || 0;
      var y = (o.y != null) ? +o.y : (yLo + _heightAt(grid, w, h, worldX, worldZ, x, z) * yScale);
      out.push({x: x, y: y, z: z, yaw: +o.yaw || 0, sx: sx, sy: sy, sz: sz, albedo: o.albedo || null});
    }
    return out;
  }

  if(typeof module !== 'undefined' && module.exports) module.exports = T.LightBake;
})();
