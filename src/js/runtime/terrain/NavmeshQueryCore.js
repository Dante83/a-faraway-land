//NavmeshQueryCore — the pure heart of the avatar ground queries (a-land-avatar-contract
//§3): given samplers over the world (height/normal/movement/water + optionally a baked
//navmesh field or decoded tiles), answer "what is under this body here".
//
//ONE LAW, TWO DATA SOURCES. Where a baked field/tile exists we read it; where it
//doesn't we derive the same numbers live from slope × movement × water through
//core/movement.js — the identical functions the bake ran. A missing tile is never
//"unknown".
//
//PROFILE SCALING. Baked values are expressed against the bake's reference profile; the
//per-avatar answer rescales: sink by ground pressure (movement.sinkFor when the raw
//movement struct is available, pressure-ratio on the baked scalar otherwise), wade/swim
//by the caller's height, step-up by the caller's legs. Friction is mass-independent —
//the kid and the big man rest on the same slope, but sink and swim differently.
//
//Everything here is director-agnostic and Node-testable: `ctx` carries plain functions.
//  ctx = {
//    getHeightAt(x,z)        → world Y                     (required)
//    getNormalAt(x,z)        → {x,y,z}                     (required)
//    getMovementAt(x,z)      → resolved movement | null
//    getMaterialMaskAt(x,z)  → {name: weight} | null
//    getWaterAt(x,z)         → {depth, level, …} | null
//    navAt(x,z)              → {traction, slideMag, sinkM, zone, flags} | null
//                              (baked field/tile read; null → derive live)
//    surfaces                → [] object walkable patches (the multi-level pass)
//    refProfile              → the bake's reference profile
//  }

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  var ZONE = { WALK: 0, WADE: 1, SWIM: 2, BLOCKED: 3, DEEPSINK: 4 };
  var MIN_WADE_DEPTH = 0.02;

  function _MV(){ return ALand.core && ALand.core.movement; }

  //Derive the navmesh texel live — the missing-tile path. Mirrors NavmeshBake's cell
  //derivation (steps 1-6) minus paint/paths/objects (those only exist baked; painted
  //overrides without a bake simply aren't visible, which the contract documents).
  function deriveLive(ctx, x, z, profile){
    var MV = _MV();
    if(!MV) return null;
    var ref = profile || ctx.refProfile || MV.REFERENCE;
    var nm = ctx.getNormalAt(x, z);
    var tanT = (nm.y > 1e-6) ? Math.sqrt(nm.x * nm.x + nm.z * nm.z) / nm.y : 1e9;
    var mov = ctx.getMovementAt ? ctx.getMovementAt(x, z) : null;
    if(!mov) mov = MV.resolveMovement({});
    var muS = mov.staticFriction, muK = mov.kineticFriction;

    var water = ctx.getWaterAt ? ctx.getWaterAt(x, z) : null;
    var depth = water ? water.depth : 0;
    var swimDepth = MV.swimDepthFor(ref);
    var zone = ZONE.WALK;
    if(depth >= swimDepth){
      return { traction: 0, slideMag: 0, slideX: 0, slideZ: 0,
               sinkM: 0, zone: ZONE.SWIM, flags: 0, movement: mov, water: water };
    }
    if(depth > MIN_WADE_DEPTH){
      zone = ZONE.WADE;
      var unload = 1 - 0.5 * (depth / swimDepth);
      muS *= unload; muK *= unload;
    }

    var sink = MV.sinkFor(mov, ref);
    var traction = MV.traction(tanT, muS);
    var slide = MV.slideAccelG(tanT, muK);
    var sx = 0, sz = 0;
    if(slide > 0){
      var hl = Math.sqrt(nm.x * nm.x + nm.z * nm.z);
      if(hl > 1e-9){ sx = nm.x / hl * slide; sz = nm.z / hl * slide; }
    }
    if(zone === ZONE.WALK && sink > 0.12 * ref.heightM && traction > 0) zone = ZONE.DEEPSINK;
    return { traction: traction, slideMag: slide, slideX: sx, slideZ: sz,
             sinkM: sink, zone: zone, flags: 0, movement: mov, water: water,
             slideKind: MV.slideKindFor ? MV.slideKindFor(tanT, slide) : undefined };
  }

  //Bilinear sampler over a live NavmeshBake result (the editor's freshest data, and the
  //oracle the tile path must agree with). Scalars bilerp; zone/flags nearest.
  function fieldSampler(field){
    var n = field.n, worldX = field.worldX, worldZ = field.worldZ;
    return function(x, z){
      if(x < 0 || z < 0 || x > worldX || z > worldZ) return null;
      var fx = x / worldX * n - 0.5, fz = z / worldZ * n - 0.5;
      if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
      if(fz < 0) fz = 0; else if(fz > n - 1) fz = n - 1;
      var ax = fx | 0, az = fz | 0;
      var bx = ax < n - 1 ? ax + 1 : ax, bz = az < n - 1 ? az + 1 : az;
      var tx = fx - ax, tz = fz - az;
      var i00 = az * n + ax, i10 = az * n + bx, i01 = bz * n + ax, i11 = bz * n + bx;
      var w00 = (1 - tx) * (1 - tz), w10 = tx * (1 - tz), w01 = (1 - tx) * tz, w11 = tx * tz;
      var ni = Math.round(fz) * n + Math.round(fx);
      return {
        traction: field.traction[i00] * w00 + field.traction[i10] * w10 + field.traction[i01] * w01 + field.traction[i11] * w11,
        slideMag: field.slideMag[i00] * w00 + field.slideMag[i10] * w10 + field.slideMag[i01] * w01 + field.slideMag[i11] * w11,
        slideX: field.slideX[i00] * w00 + field.slideX[i10] * w10 + field.slideX[i01] * w01 + field.slideX[i11] * w11,
        slideZ: field.slideZ[i00] * w00 + field.slideZ[i10] * w10 + field.slideZ[i01] * w01 + field.slideZ[i11] * w11,
        sinkM: field.sinkM[i00] * w00 + field.sinkM[i10] * w10 + field.sinkM[i01] * w01 + field.sinkM[i11] * w11,
        zone: field.zone[ni], flags: field.flags[ni]
      };
    };
  }

  //The navmesh read at a point: baked (ctx.navAt) or derived, profile-rescaled.
  function navmeshAt(ctx, x, z, profile){
    var MV = _MV();
    var ref = ctx.refProfile || (MV && MV.REFERENCE);
    var prof = profile || ref;
    var t = ctx.navAt ? ctx.navAt(x, z) : null;
    var mov = null, water = null;
    if(!t){
      t = deriveLive(ctx, x, z, ref);            //derive against the REFERENCE first —
      if(!t) return null;                        //tile-agreement — then rescale below
      mov = t.movement; water = t.water;
    }
    var out = { traction: t.traction, slideMag: t.slideMag,
                slide: { x: t.slideX || 0, z: t.slideZ || 0, mag: t.slideMag },
                sinkM: t.sinkM, zone: t.zone, flags: t.flags };
    //Baked slide direction is carried in the field; a tile read (which stores only the
    //magnitude) reconstructs direction from the live normal — the contract's clause.
    if(t.slideX == null && t.slideMag > 0 && ctx.getNormalAt){
      var nm = ctx.getNormalAt(x, z);
      var hl = Math.sqrt(nm.x * nm.x + nm.z * nm.z);
      if(hl > 1e-9){ out.slide.x = nm.x / hl * t.slideMag; out.slide.z = nm.z / hl * t.slideMag; }
    }
    //Slide REGIME from the live slope (none/slide/tumble/fall — §4). Engineered footing
    //(painted rescue, path roadbeds, stairs) never tumbles: it is built to be walked,
    //however steep the raw ground reads.
    if(t.slideKind != null){
      out.slideKind = t.slideKind;
    } else if(MV && MV.slideKindFor){
      var engineered = !!(out.flags & 56);       //PAINTED(8) | PATH(16) | STAIRS(32)
      if(out.zone === ZONE.BLOCKED) out.slideKind = 'none';
      else if(engineered) out.slideKind = out.slideMag > 0.01 ? 'slide' : 'none';
      else if(ctx.getNormalAt){
        var nmK = ctx.getNormalAt(x, z);
        var tanK = (nmK && nmK.y > 1e-6) ? Math.sqrt(nmK.x * nmK.x + nmK.z * nmK.z) / nmK.y : 0;
        out.slideKind = MV.slideKindFor(tanK, out.slideMag);
      } else out.slideKind = out.slideMag > 0.01 ? 'slide' : 'none';
    }
    //── per-profile rescale ──
    if(MV && prof !== ref){
      if(!mov && ctx.getMovementAt) mov = ctx.getMovementAt(x, z);
      if(mov){
        //Rescale the MATERIAL part of the sink to this body; painted extra sink (the
        //part beyond the material's reference sink) rides along unscaled.
        var refSink = MV.sinkFor(mov, ref), profSink = MV.sinkFor(mov, prof);
        out.sinkM = profSink + Math.max(0, out.sinkM - refSink);
      } else if(ref && prof.massKg && prof.footAreaM2){
        var pRatio = (prof.massKg / prof.footAreaM2) / (ref.massKg / ref.footAreaM2);
        out.sinkM = out.sinkM * pRatio;
      }
      //Wade/swim re-derive by the caller's height when water depth is known.
      if(!water && ctx.getWaterAt) water = ctx.getWaterAt(x, z);
      if(water && (out.zone === ZONE.WADE || out.zone === ZONE.SWIM || out.zone === ZONE.WALK)){
        var sd = MV.swimDepthFor(prof);
        if(water.depth >= sd) out.zone = ZONE.SWIM;
        else if(water.depth > MIN_WADE_DEPTH && out.zone !== ZONE.BLOCKED) out.zone = ZONE.WADE;
      }
    }
    out.movement = mov || (ctx.getMovementAt ? ctx.getMovementAt(x, z) : null);
    out.water = water || (ctx.getWaterAt ? ctx.getWaterAt(x, z) : null);
    return out;
  }

  //THE ground query. opts = { profile?, fromY? }: candidates are the terrain plus every
  //walkable surface patch covering (x,z); pick the HIGHEST whose y is reachable from
  //fromY (y ≤ fromY + stepUp). fromY omitted → topmost surface (you are dropped in).
  function groundAt(ctx, x, z, opts){
    opts = opts || {};
    var MV = _MV();
    var prof = opts.profile || ctx.refProfile || (MV && MV.REFERENCE) || { stepUpM: 0.45 };
    var terrainY = ctx.getHeightAt(x, z);
    var bestY = terrainY, bestId = 'terrain', bestSurf = null;
    var surfaces = ctx.surfaces || [];
    var limit = (opts.fromY != null) ? opts.fromY + prof.stepUpM : Infinity;
    for(var i = 0; i < surfaces.length; i++){
      var sf = surfaces[i];
      var sy = sf.sampleY ? sf.sampleY(x, z) : null;
      if(sy == null || sy !== sy) continue;      //outside / NaN hole
      if(sy > limit) continue;
      if(sy > bestY || (opts.fromY != null && Math.abs(sy - opts.fromY) < Math.abs(bestY - opts.fromY))){
        if(sy >= bestY || sy > terrainY){ bestY = sy; bestId = sf.id; bestSurf = sf; }
      }
    }
    var out;
    if(bestSurf){
      //On an object surface: flat-ish engineered footing; material = the surface's tag.
      var mov = (MV && MV.resolveMovement) ? MV.resolveMovement({ surfaceType: bestSurf.tag }) : null;
      out = { y: bestY, normal: { x: 0, y: 1, z: 0 }, surfaceId: bestId,
              zone: ZONE.WALK, flags: 0, slideKind: 'none',
              traction: bestSurf.traction != null ? bestSurf.traction : 1,
              slide: { x: 0, z: 0, mag: 0 }, sinkM: 0,
              movement: mov, materialMask: null, water: null,
              animTag: mov ? mov.animTag : (bestSurf.tag || 'default') };
    } else {
      var nv = navmeshAt(ctx, x, z, opts.profile);
      if(!nv) return null;
      out = { y: terrainY, normal: ctx.getNormalAt(x, z), surfaceId: 'terrain',
              zone: nv.zone, flags: nv.flags || 0, slideKind: nv.slideKind || 'none',
              traction: nv.traction, slide: nv.slide, sinkM: nv.sinkM,
              movement: nv.movement,
              materialMask: ctx.getMaterialMaskAt ? ctx.getMaterialMaskAt(x, z) : null,
              water: nv.water,
              animTag: nv.movement ? nv.movement.animTag : 'default' };
      //Swimming: the support surface is the water plane, not the bed.
      if(nv.zone === ZONE.SWIM && nv.water && nv.water.level != null) out.y = nv.water.level;
    }
    return out;
  }

  //Ring search for the nearest restful spot: zone WALK and traction ≥ minTraction.
  //1 m ring steps out to maxRadiusM, 16 probes per ring (denser as rings grow).
  //Returns {x, y, z} or null — the recovery QUERY the avatar chooses to use.
  function nearestSafePoint(ctx, x, z, opts){
    opts = opts || {};
    var maxR = opts.maxRadiusM || 64;
    var minT = opts.minTraction != null ? opts.minTraction : 0.3;
    var probe = function(px, pz){
      var nv = navmeshAt(ctx, px, pz, opts.profile);
      if(nv && nv.zone === ZONE.WALK && nv.traction >= minT){
        return { x: px, y: ctx.getHeightAt(px, pz), z: pz };
      }
      return null;
    };
    var hit = probe(x, z);
    if(hit) return hit;
    for(var r = 1; r <= maxR; r++){
      var count = Math.max(8, Math.ceil(2 * Math.PI * r));
      for(var k = 0; k < count; k++){
        var a = (k / count) * 2 * Math.PI;
        hit = probe(x + Math.cos(a) * r, z + Math.sin(a) * r);
        if(hit) return hit;
      }
    }
    return null;
  }

  ALand.runtime.terrain.NavmeshQueryCore = {
    ZONE: ZONE,
    deriveLive: deriveLive,
    fieldSampler: fieldSampler,
    navmeshAt: navmeshAt,
    groundAt: groundAt,
    nearestSafePoint: nearestSafePoint
  };

  if(typeof module !== 'undefined' && module.exports) module.exports = ALand.runtime.terrain.NavmeshQueryCore;
})();
