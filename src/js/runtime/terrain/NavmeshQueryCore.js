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
//    getRoadAt(x,z)          → {tag, mov, w, state} | null  the road underfoot: its foley tag and
//                              footing (navmeshAt takes `mov` over the terrain's where dominant)
//    refProfile             → the bake's reference profile
//  }

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  var ZONE = { WALK: 0, WADE: 1, SWIM: 2, BLOCKED: 3, DEEPSINK: 4 };
  //Flag bits, mirroring NavmeshBake's FLAG (they ride the same packed byte through the
  //tiles, so the two must not drift).
  var FLAG_PAINTED = 8, FLAG_PATH = 16, FLAG_STAIRS = 32;
  //"Someone built this to be walked on" — the footing that never tumbles you.
  var FLAG_ENGINEERED = FLAG_PAINTED | FLAG_PATH | FLAG_STAIRS;
  var MIN_WADE_DEPTH = 0.02;

  function _MV(){ return ALand.core && ALand.core.movement; }

  //THE ROAD AS GROUND. A road sample (PathNav.pointSampler) whose route names a footing (`mov`,
  //RouteMeshBuilder.footTagsFor) is the material underfoot wherever the road is the dominant
  //footing — w ≥ ½, the same max-weight rule as the foley tag — and never under a deck. Null
  //everywhere else, which leaves the terrain's movement exactly as it was.
  function _roadMov(sample){
    if(!sample || !sample.mov || sample.state === 3) return null;
    return (sample.w == null || sample.w >= 0.5) ? sample.mov : null;
  }

  //A PAINTED ROAD IS WALKED ON THE GROUND UNDER ITS PAINT (PathNav._paintOnly): nothing is drawn
  //above the terrain, so the footing's height is the terrain's and its GRADE is the terrain's along
  //the road — level across, the way a trail is engineered — not the solved profile's. Where the carve
  //landed the two agree; where it is stale the profile is a road that is not there (sunken-shores'
  //route-8 read a 39 degree climb the ground does not have). Returns the sample unchanged for any
  //drawn road, a deck, stairs (their treads are the carve's), and a junction disc (no tangent).
  function paintFooting(ctx, s, x, z){
    if(!s || !s.paint || s.state === 3 || s.state === 2 || s.tx == null || !ctx.getNormalAt) return s;
    var nm = ctx.getNormalAt(x, z);
    if(!nm || !(nm.y > 1e-6)) return s;
    var along = (-nm.x / nm.y) * s.tx + (-nm.z / nm.y) * s.tz;   //dh/ds along the road
    var o = {}, k;
    for(k in s) o[k] = s[k];
    o.tanT = Math.abs(along);
    o.gx = along * s.tx; o.gz = along * s.tz;
    o.y = null;                                                    //stand on the terrain
    return o;
  }

  //Path friction floor — the same number NavmeshBake applies to a baked path cell. A road is
  //engineered footing whatever it was cut through.
  var PATH_MU = 0.9;

  //Derive the navmesh texel live — the missing-tile path. Mirrors NavmeshBake's cell
  //derivation (steps 1-6) minus paint and objects (those only exist baked; painted
  //overrides without a bake simply aren't visible, which the contract documents).
  //
  //PATHS ARE THE EXCEPTION, and deliberately so. They used to be in that "baked only" list,
  //which meant a build shipped without a navmesh bake derived every road from the TERRAIN
  //normal it was cut into — a switchback benched flat across a 50° hillside reported the
  //hillside's traction and slid you off a road you were standing squarely on. A build does
  //ship its routes' solved roadbeds (objects.json → RouteScene → NavmeshRuntime.setRoutes),
  //so unlike paint there is real data here to answer from; ctx.getPathAt exposes it and
  //stays null wherever there is none.
  function deriveLive(ctx, x, z, profile){
    var MV = _MV();
    if(!MV) return null;
    var ref = profile || ctx.refProfile || MV.REFERENCE;
    var nm = ctx.getNormalAt(x, z);
    var tanT = (nm.y > 1e-6) ? Math.sqrt(nm.x * nm.x + nm.z * nm.z) / nm.y : 1e9;
    var mov = ctx.getMovementAt ? ctx.getMovementAt(x, z) : null;
    if(!mov) mov = MV.resolveMovement({});
    var muS = mov.staticFriction, muK = mov.kineticFriction;

    //On a road: ITS grade is the walk surface, not the ground's. Bridge cells are skipped —
    //a deck is elevated, so the ground beneath keeps its own hostile character and the deck
    //itself answers through a surface patch in groundAt.
    var pFlags = 0, onPath = null;
    if(ctx.getPathAt){
      onPath = paintFooting(ctx, ctx.getPathAt(x, z), x, z);
      if(onPath && onPath.state !== 3){
        //Stairs are their treads: flat (see NavmeshBake — the profile between samples is the
        //average climb, not the steps).
        tanT = onPath.state === 2 ? 0 : onPath.tanT;
        pFlags = FLAG_PATH | (onPath.state === 2 ? FLAG_STAIRS : 0);
        if(muS < PATH_MU) muS = PATH_MU;
        if(muK < PATH_MU * 0.8) muK = PATH_MU * 0.8;
        //...and the foot meets the ROAD, not the bog it was laid over (NavmeshBake does the same
        //from the grids' sink layer). Friction above is already settled from the terrain and the
        //floor, so the bake and this agree on it; from here on `mov` is the road's: its sink, and
        //the struct the footprints stamp from.
        var rmv = _roadMov(onPath);
        if(rmv) mov = rmv;
      }
    }

    var water = ctx.getWaterAt ? ctx.getWaterAt(x, z) : null;
    var depth = water ? water.depth : 0;
    var swimDepth = MV.swimDepthFor(ref);
    var zone = ZONE.WALK;
    if(depth >= swimDepth){
      return { traction: 0, slideMag: 0, slideX: 0, slideZ: 0,
               sinkM: 0, zone: ZONE.SWIM, flags: pFlags, movement: mov, water: water };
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
      //Direction still comes from the terrain normal even on a road: the roadbed grid has no
      //stored gradient direction, only a magnitude, and downhill on a road runs the same way
      //downhill on the ground it was cut into. The MAGNITUDE above is the road's, which is
      //the part that decides whether you slide at all.
      //…unless the road knows its own downhill (PathNav's gradient): on a switchback the ground's
      //downhill runs off the SIDE of the road, and that is the one direction the road is level.
      var pgl = (onPath && onPath.state !== 3 && onPath.gx != null) ? Math.sqrt(onPath.gx * onPath.gx + onPath.gz * onPath.gz) : 0;
      if(pgl > 1e-9){ sx = -onPath.gx / pgl * slide; sz = -onPath.gz / pgl * slide; }
      else {
        var hl = Math.sqrt(nm.x * nm.x + nm.z * nm.z);
        if(hl > 1e-9){ sx = nm.x / hl * slide; sz = nm.z / hl * slide; }
      }
    }
    if(zone === ZONE.WALK && sink > 0.12 * ref.heightM && traction > 0) zone = ZONE.DEEPSINK;
    //`pathY` rides out with the rest: the height of the road's own SURFACE here, which is not
    //the terrain's. groundAt puts the avatar on it — see there for why it is not optional.
    return { pathY: (onPath && onPath.state !== 3 && onPath.y != null) ? onPath.y : null,
             //How much of this ground is road: 1 across the top, easing to 0 as the strip
             //buries its edge. groundAt blends by it so a road has no kerb of its own.
             pathW: (onPath && onPath.state !== 3) ? (onPath.w != null ? onPath.w : 1) : 0,
             traction: traction, slideMag: slide, slideX: sx, slideZ: sz,
             sinkM: sink, zone: zone, flags: pFlags, movement: mov, water: water,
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
    //A BAKE THAT NEVER HEARD OF THE ROAD UNDERFOOT DOES NOT GET THE LAST WORD (David, 2026-11-29,
    //sunken-shores: "on roads drawn along cliffs, the original cliff angle seems to hold"). Its
    //navmesh.json was baked on Nov 27 and its roads painted on the 29th; ⌘B reused the old tiles
    //and Compile shipped them, so all sixteen held ZERO path cells and every road answered with
    //the cliff it was cut into. The routes ship with the build and are never older than the world,
    //so where one is underfoot and the tile carries no PATH flag, the tile predates it: derive
    //live, road included. A cell the bake DID mark as road, a painted override, and a blocked
    //cell (an object's footprint) still answer from the bake.
    if(t && ctx.getPathAt && !(t.flags & (FLAG_PATH | FLAG_PAINTED)) && t.zone !== ZONE.BLOCKED){
      var op = ctx.getPathAt(x, z);
      if(op && op.state !== 3) t = null;
    }
    var mov = null, water = null;
    if(!t){
      t = deriveLive(ctx, x, z, ref);            //derive against the REFERENCE first —
      if(!t) return null;                        //tile-agreement — then rescale below
      mov = t.movement; water = t.water;
    }
    //A TILE KNOWS A ROAD'S SINK BUT NOT ITS MATERIAL, so the per-profile rescale below would
    //re-derive the sink from the TERRAIN's movement and hand a heavier body the bog back through
    //the road. The road's footing comes from the routes, which a bake never needed to record.
    if(!mov && ctx.getRoadAt) mov = _roadMov(ctx.getRoadAt(x, z));
    var out = { traction: t.traction, slideMag: t.slideMag,
                slide: { x: t.slideX || 0, z: t.slideZ || 0, mag: t.slideMag },
                sinkM: t.sinkM, zone: t.zone, flags: t.flags,
                //The road's own surface height, where a live derivation found one, and how
                //much of this ground is road. Null off a road and null from a tile read — a
                //bake folds the roadbed into the height it writes, so there is nothing to
                //carry there.
                pathY: (t.pathY != null ? t.pathY : null),
                pathW: (t.pathW != null ? t.pathW : 0) };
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
      var engineered = !!(out.flags & FLAG_ENGINEERED);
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

  //THE ground query. opts = { profile?, fromY?, supportM? }: candidates are the terrain plus every
  //walkable surface patch covering (x,z); pick the HIGHEST whose y is reachable from
  //fromY (y ≤ fromY + stepUp). fromY omitted → topmost surface (you are dropped in).
  //supportM: a BODY asking, with its support radius: a placed object's face then carries it only where
  //it is broad enough (ObjectPhysics.groundAt: a rail head carries a foot, not a body). A foot omits it.
  //
  //How far above the terrain a road's drawn surface may be and still be treated as footing you
  //stand on rather than a structure you walk under.
  //
  //A road whose carve landed sits within PathNav.LIFT_M (0.3) of the ground; one standing clearly
  //proud earns a surface patch, which is checked first and against the step-up. This is the
  //belt-and-braces for the gap between those two — and it must be roomy, because an EMBANKED
  //road is the normal case and not an exotic one: measured on Dante's world the drawn surface
  //stood 0.73 m over the terrain, a cap of 0.6 m rejected it, and he stood in the road again.
  //A stride and a half is generous for footing and still refuses to hoist anyone onto a chord
  //flying metres over a gully — that is a structure, and structures answer through patches.
  var PATH_FOOTING_M = 1.25;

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
    //PLACED OBJECTS' OWN SHAPES (ObjectPhysics, when the page has it): a rock's walkable
    //shoulder is footing exactly like a surface patch — under the same Step Up limit — but read
    //live off the collision shape, so nothing has to be baked for it. Only when higher than
    //what the terrain and patches already offer; null-safe for contexts without the hook
    //(workers, bakes).
    var objNormal = null;
    if(ctx.objectGroundAt && opts.fromY != null){
      var og = ctx.objectGroundAt(x, z, limit, opts.supportM > 0 ? opts.supportM : 0);
      if(og && og.y > bestY){
        bestY = og.y; bestId = 'object:' + og.assetId;
        bestSurf = { tag: og.tag, flags: 0, traction: 1 };
        objNormal = og.normal;
      }
    }
    var out;
    if(bestSurf){
      //On an object surface: flat-ish engineered footing; material = the surface's tag.
      var mov = (MV && MV.resolveMovement) ? MV.resolveMovement({ surfaceType: bestSurf.tag }) : null;
      //flags come from the patch, not a constant. A route's raised stretches carry PATH
      //(and STAIRS on a terraced one) so they get the same engineered-footing treatment as
      //the same road does where it lies on the ground — the capsule's no-tumble exemption
      //reads exactly these bits, and a hardcoded 0 made a sidewalk on an embankment behave
      //like a bare rooftop. Object patches still report 0.
      out = { y: bestY, normal: objNormal || { x: 0, y: 1, z: 0 }, surfaceId: bestId,
              zone: ZONE.WALK, flags: bestSurf.flags || 0, slideKind: 'none',
              traction: bestSurf.traction != null ? bestSurf.traction : 1,
              slide: { x: 0, z: 0, mag: 0 }, sinkM: 0,
              movement: mov, materialMask: null, water: null,
              animTag: mov ? mov.animTag : (bestSurf.tag || 'default') };
      //⚠ AN OBJECT UNDER WATER IS A BED, NOT A FLOOR (David, 2026-11-27: "when I hit an object
      //under the water I switched momentarily to walking before teleporting back to the
      //surface"). A swimmer asks from the water's surface, so a submerged rock's top passed the
      //step-up test and came back as dry WALK footing: the avatar stood up on it under water,
      //then bobbed back up the moment it left it. Footing below the water's surface now carries
      //that water, its depth measured from the object's top, and the zone it makes for this
      //body: a shallow ledge is a wade, a deep one is swimming over it (y = the water plane, as
      //on the terrain). A deck clear of the water (a bridge) is untouched: still dry.
      var ow = ctx.getWaterAt ? ctx.getWaterAt(x, z) : null;
      if(ow && isFinite(ow.level) && ow.level > bestY + MIN_WADE_DEPTH){
        var oww = {}, wk;
        for(wk in ow) oww[wk] = ow[wk];
        oww.depth = ow.level - bestY;
        out.water = oww;
        if(MV && MV.swimDepthFor && oww.depth >= MV.swimDepthFor(prof)){ out.zone = ZONE.SWIM; out.y = ow.level; }
        else out.zone = ZONE.WADE;
      }
    } else {
      var nv = navmeshAt(ctx, x, z, opts.profile);
      if(!nv) return null;
      //⚠ STAND ON THE ROAD, NOT IN IT. A road's surface is DRAWN above the ground it is carved
      //into — the strip clears the terrain's GPU relief by half its amplitude, which on a 0.45
      //relief material is a quarter of a metre. deriveLive already reads the roadbed for slope
      //and friction; taking the terrain's height alongside it put the avatar knee-deep in a
      //road that looked perfectly solid, and the deeper the material's relief the worse it got.
      //
      //Bounded by the step-up the profile allows, so a deck far overhead is still a thing you
      //walk UNDER rather than something that teleports you onto it — that case is a surface
      //patch's job (see the bridge branch above), not this one.
      //Bounded, but NOT by the step-up: a road's surface is not a ledge you climb, it is the
      //footing you are already standing within the width of, and refusing it leaves you buried
      //in it — which is a deadlock, because from down there the road is further above you than
      //a step and you can never accept it. Bounded instead by what a road on the ground CAN be:
      //its bed sits within PathNav.LIFT_M of the terrain (past that it earns a real surface
      //patch, handled in the branch above) and its surface is drawn a little over that again.
      //Anything higher is a deck, and a deck is a patch's job, not this one.
      //
      //⚠ BLENDED BY pathW, NOT SWITCHED ON IT. Taking the road's height across a hard band and
      //the terrain's a millimetre outside builds a kerb the height of the road's draw-lift
      //around every road in the world: a wall you cannot step up on one side, and on the other
      //a drop into ground that still has road drawn over it — "I can't get onto the road but I
      //can fall through it". The strip's own edge dives into the dirt over its last 0.4 m;
      //this is that same dive, so the footing meets the terrain exactly where the road does.
      var footY = terrainY;
      if(nv.pathY != null && nv.pathY > terrainY && (nv.pathY - terrainY) <= PATH_FOOTING_M){
        var w = (nv.pathW != null) ? nv.pathW : 1;
        if(w > 0) footY = terrainY + (nv.pathY - terrainY) * w;
      }
      //⚠ ON A ROAD, THE ROAD'S NORMAL AND THE ROAD'S DOWNHILL (David, 2026-11-29: "a road on a
      //steep incline … throws me rapidly backwards as if it were the navmesh of the cliff"). The
      //terrain normal under a road is the hillside it was benched into — and near the bench's
      //edge, the bank above or below it — so a road climbing a cliff reported the cliff's slope
      //to the body walking it, and its slide pointed down the CLIFF (off the side of a switchback,
      //back down the fall line on a climb). The road sampler carries the road's own gradient
      //(PathNav: its grade along the tangent, level across); blend toward it by how much of this
      //ground is road, and point the slide down the ROAD. The slide's MAGNITUDE stays the
      //navmesh's — that part was already the road's grade, floored at PATH_MU friction.
      var rdG = ctx.getRoadAt ? paintFooting(ctx, ctx.getRoadAt(x, z), x, z) : null;
      var nTerr = ctx.getNormalAt(x, z), nFoot = nTerr;
      var onRoad = !!(rdG && rdG.state !== 3 && rdG.gx != null);
      if(onRoad){
        var wR = rdG.w == null ? 1 : Math.max(0, Math.min(1, rdG.w));
        if(wR > 0){
          var rl = Math.sqrt(rdG.gx * rdG.gx + 1 + rdG.gz * rdG.gz);
          var nx = nTerr.x + (-rdG.gx / rl - nTerr.x) * wR, ny = nTerr.y + (1 / rl - nTerr.y) * wR,
              nz = nTerr.z + (-rdG.gz / rl - nTerr.z) * wR, nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
          nFoot = { x: nx / nl, y: ny / nl, z: nz / nl };
        }
      }
      out = { y: footY, normal: nFoot, surfaceId: 'terrain',
              zone: nv.zone, flags: nv.flags || 0, slideKind: nv.slideKind || 'none',
              traction: nv.traction, slide: nv.slide, sinkM: nv.sinkM,
              movement: nv.movement,
              materialMask: ctx.getMaterialMaskAt ? ctx.getMaterialMaskAt(x, z) : null,
              water: nv.water,
              animTag: nv.movement ? nv.movement.animTag : 'default' };
      if(onRoad && (rdG.w == null || rdG.w >= 0.5) && nv.slide && nv.slide.mag > 0){
        var gl = Math.sqrt(rdG.gx * rdG.gx + rdG.gz * rdG.gz);
        if(gl > 1e-9) out.slide = { x: -rdG.gx / gl * nv.slide.mag, z: -rdG.gz / gl * nv.slide.mag, mag: nv.slide.mag };
      }
      //Swimming: the support surface is the water plane, not the bed.
      if(nv.zone === ZONE.SWIM && nv.water && nv.water.level != null) out.y = nv.water.level;
      //⚠ A ROAD SOUNDS LIKE THE ROAD, NOT THE FIELD IT WAS CUT THROUGH (David, 2026-11-26). The
      //terrain's paint under a cobbled street is often grass or dirt, and animTag came off that
      //paint alone, so every step on a hard road played soft ground. Where the road is the
      //dominant footing (w ≥ ½ — the same "max weight wins, never averaged" rule movement.blend
      //uses for the tag) it names the foley set. A deck (state 3) is NOT footing here: you are
      //under it, on the ground. The road's FOOTING (sink, the struct prints stamp from) was
      //already taken in navmeshAt where the route names one; this is the tag for a road that
      //names a sound and nothing more. Traction is the bake's either way.
      else if(ctx.getRoadAt){
        var rd = rdG;
        if(rd && rd.tag && rd.state !== 3 && (rd.w == null || rd.w >= 0.5)){
          var rmv = (MV && MV.resolveMovement) ? MV.resolveMovement({ surfaceType: rd.tag }) : null;
          out.animTag = rmv ? rmv.animTag : rd.tag;
          out.roadTag = rd.tag;
        }
      }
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
