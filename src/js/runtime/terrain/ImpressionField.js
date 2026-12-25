//terrain/ImpressionField — REAL footprints: what a visitor's body presses into the ground. Not
//decals — the terrain vertex shader SUBTRACTS the field from the displaced surface
//(terrain.vert, behind u_impressionOn) and the fragment side shades it, so a walk across mud
//leaves actual pressed prints that deepen under a heavier body and relax at the material's
//own rebound rate (snow holds, grass springs back in seconds).
//
//A LIST OF PRINTS, DRAWN ON THE GPU (2026-11-17, second cut). The first cut was a 1024² CPU
//grid at 2 cm, relaxed texel by texel and uploaded whole a few times a second: 2 cm was too
//coarse to carry a sole (every print came out a slab with one dark wall and one bright one),
//and the window dropped the trail 10 m behind the visitor. Now each contact is ONE RECORD —
//where, which way, which sole, how deep, when — so thousands cost a few hundred KB and a
//print walked away from is still there when you come back. Every frame something changed
//(a stamp, a window move, or the slow fade, ~10 Hz), the live prints are drawn as instanced
//quads into TWO WINDOWS that follow the visitor, MAX-blended per channel:
//Every print has a LIFETIME (5 rebounds, or maxHoldS when shorter) over which it eases to
//exactly nothing, on top of the material's relaxation: no print pops out at the end.
//    near  2048² at 5 mm  ≈ 10 m   the print's shape: heel, ball, toes, tread, the rim
//    far   2048² at 3 cm  ≈ 61 m   the trail behind you
//The terrain reads near where it is inside it, far beyond (feathered between). Fading is
//analytic per print (depth·exp(−age/rebound)), worked out in the shader: nothing is uploaded.
//
//WHAT ONE PRINT PRESSES (the CPU twin, valuesAt(), is the GPU shader's math line for line;
//check-impression drives it and tests/test-impression-gpu holds the two together):
//  depth  = sinkFor(movement, profile) · squish            (the PLASTIC part of the sink)
//  a SOLE with relief (the avatar's own, a-loveable-avatar FootprintBake): the underside's
//         shape pressed in, depth − relief under each cell (heel and ball deepest, the arch
//         and the toe spring shallow, modelled tread cut in), inside the outline (cover)
//  a SOLE without relief: press, with the outline sinking in deep ground (60 % by 8 cm)
//  else an ELLIPSE by kind: step footLen × footWidth · land craters by impact · sit wide
//         and shallow · slide / tumble a streak along the velocity
//  WALLS  the floor keeps the sole's shape; the wall slumps OUT from its edge to the surface
//         at the slope the ground holds (wallK by animTag, WALL_K: dry sand ~55 degrees flares
//         a little, snow and mud stand crisp), at most REACH_MAX out
//  RIM    the displaced ground heaped round it, rimK = 0.3 · squish of the depth, rising from
//         where the wall meets the surface to a crest 1.75 cm on, gone by RIM_M (sand, snow, mud)
//  WET    a wet sole leaves water where it bears, rock included, drying in wetDryS
//         (×1.6 on soft ground): the G channel, shaded with the bank's wet look
//  ON AN OBJECT a wet sole leaves water too (David, 2026-11-27: "when running on rock or wood
//         and our feet are wet, we should leave dark footprints"): a step whose footing is a
//         placed object or a deck (surfaceId not 'terrain': a rock's shoulder, a bridge) presses
//         nothing and writes its water to the A channel, which ObjectMaterial reads on the tops
//         of objects (alandObjectPrintWet); the terrain under a bridge stays dry. The window is
//         2D: an object's top directly under a deck that was walked on would read the deck's
//         prints too, which the upward-facing gate makes rare (and they dry within a minute).
//Channels: R = dent (m, down), G = water on the terrain (0..1), B = rim (m, up), A = water on
//an object's top (0..1). The ground moves by
//dent − rim, the rim only where nothing is dented (a later print cuts through an old rim).
//Several prints over one spot take the MAX per channel: a heavier press deepens a print,
//a lighter one never un-presses it.
//
//Contact schema: a-loveable-avatar docs/a-land-avatar-contract.md §5a (`print`).

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  var RIM_M = 0.05;                  //how far the heaped rim reaches past the wall's top
  var REACH_MAX = 0.035;             //the farthest a slumped wall flares out from the outline
  //HOW STEEP A PRINT'S WALL STANDS (rise over run), by the ground's animTag: pressed ground
  //holds more than its angle of repose (a footprint in dry sand stands at ~55 degrees, not the
  //33 of a poured heap; 2026-11-17, at 33 the flared walls ran prints into each other), and
  //cohesive ground holds a crisp wall (snow, mud).
  var WALL_K = { sand: 1.4, gravel: 1.5, leaves: 1.2, soil: 2.0, moss: 1.8, grass: 2.0, foliage: 1.5,
                 ice: 3.0, mud: 2.5, snow: 3.0, 'default': 1.8 };
  //Below these a print is gone (and pruned). Small: the lifetime envelope takes a print to
  //exactly zero, so the cut is never a visible step (a 2 mm cut popped deep prints out).
  var DENT_EPS = 0.0005, WET_EPS = 0.003;
  //A sole at least this wet leaves a full-strength wet print (wetAmt 1); below, in proportion.
  var PRINT_FULL_WET = 0.35;
  var RIM_HIDE = 0.002;              //a dent this deep hides any rim under it
  //HOW HARD A STEP CAME DOWN: evt.forceN over the body's weight, against a walking step's (WALK_LOAD x its weight,
  //the reference every material's depth is tuned at): settling the weight standing still presses ~0.8 of a walking
  //step, a run's push-off up to ~1.9, clamped LOAD_MIN..LOAD_MAX. A contact without forceN presses as a walking step.
  var WALK_LOAD = 1.25, LOAD_MIN = 0.5, LOAD_MAX = 2.2;
  //print.lean (-1 heel .. +1 toe: a runner pushes off the ball) tips the floor along the foot by up to LEAN_K
  var LEAN_K = 0.4;
  function loadOf(evt){
    var m = evt.profile && evt.profile.massKg, f = +evt.forceN;
    if(!(m > 0) || !(f > 0)) return 1;
    return Math.max(LOAD_MIN, Math.min(LOAD_MAX, f / (m * 9.81) / WALK_LOAD));
  }
  var KIND = { RELIEF: 0, PRESS: 1, ELLIPSE: 2 };

  function smooth(t){ t = t < 0 ? 0 : (t > 1 ? 1 : t); return t * t * (3 - 2 * t); }
  function smoothstep(a, b, x){ return smooth((x - a) / (b - a)); }

  //Bilinear read of a sole grid at fractional (col, row); 0 off the grid. The GPU reads the
  //same grid as a texture with clamp-to-edge, which is what the clamp below reproduces.
  function soleAt(arr, cols, rows, c, r){
    if(!arr || c < -0.5 || r < -0.5 || c > cols - 0.5 || r > rows - 0.5) return 0;
    c = Math.max(0, Math.min(cols - 1, c)); r = Math.max(0, Math.min(rows - 1, r));
    var c0 = Math.floor(c), r0 = Math.floor(r);
    var c1 = c0 + 1 < cols ? c0 + 1 : c0, r1 = r0 + 1 < rows ? r0 + 1 : r0;
    var fc = c - c0, fr = r - r0;
    var a = arr[r0 * cols + c0], b = arr[r0 * cols + c1], d = arr[r1 * cols + c0], e = arr[r1 * cols + c1];
    return (a + (b - a) * fc) * (1 - fr) + (d + (e - d) * fc) * fr;
  }

  //A sole as printed, once per sole object (shared by the CPU law and the GPU texture): its
  //relief and press SPREAD OUT past the outline (what the floor's edge holds, which the
  //slumped wall starts from; left at "1 m: nothing here", relief stepped a metre at the edge
  //and a filtered read a hair off a cell centre swung the dent by centimetres), and the
  //outline as a signed distance.
  var _prep = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  function prepared(S){
    var P = _prep && _prep.get(S);
    if(P) return P;
    var cols = S.cols, rows = S.rows, n = cols * rows, cover = S.cover || S.press;
    //spread a grid's values from the covered cells outward (each empty cell takes the mean of
    //its already-filled neighbours, ring by ring): what the floor's edge holds, out to the grid's
    function spread(src, valid){
      var out = new Float32Array(n), have = new Uint8Array(n), any = false;
      for(var i = 0; i < n; i++){ if(valid(i)){ out[i] = src[i]; have[i] = 1; any = true; } }
      for(var pass = 0; any && pass < cols + rows; pass++){
        var next = have.slice(), grew = false;
        for(var r = 0; r < rows; r++) for(var c = 0; c < cols; c++){
          var j = r * cols + c;
          if(have[j]) continue;
          var sum = 0, k = 0;
          if(c > 0 && have[j - 1]){ sum += out[j - 1]; k++; }
          if(c < cols - 1 && have[j + 1]){ sum += out[j + 1]; k++; }
          if(r > 0 && have[j - cols]){ sum += out[j - cols]; k++; }
          if(r < rows - 1 && have[j + cols]){ sum += out[j + cols]; k++; }
          if(k){ out[j] = sum / k; next[j] = 1; grew = true; }
        }
        have = next;
        if(!grew) break;
      }
      return out;
    }
    var rel = S.relief ? spread(S.relief, function(i){ return cover[i] >= 0.5 && S.relief[i] < 0.5; }) : null;
    var pressOut = spread(S.press, function(i){ return cover[i] >= 0.5; });
    //THE OUTLINE AS A SIGNED DISTANCE (m, negative inside: cover >= 0.5), cell centre to the
    //nearest cell centre across the outline, less half a cell (the outline lies between them).
    //Walls slump by it, the rim heaps by it. Brute force against the boundary cells, once.
    var inside = new Uint8Array(n), edge = [], sdf = new Float32Array(n), cm = S.cellM;
    for(var i2 = 0; i2 < n; i2++) inside[i2] = cover[i2] >= 0.5 ? 1 : 0;
    for(var r2 = 0; r2 < rows; r2++) for(var c2 = 0; c2 < cols; c2++){
      var j2 = r2 * cols + c2, v = inside[j2];
      if((c2 > 0 && inside[j2 - 1] !== v) || (c2 < cols - 1 && inside[j2 + 1] !== v) ||
         (r2 > 0 && inside[j2 - cols] !== v) || (r2 < rows - 1 && inside[j2 + cols] !== v)) edge.push(c2, r2, v);
    }
    for(var r3 = 0; r3 < rows; r3++) for(var c3 = 0; c3 < cols; c3++){
      var j3 = r3 * cols + c3, me = inside[j3], best = Infinity;
      //past the grid is outside: its own edge closes an outline that runs off it
      if(me){ var bx = Math.min(c3 + 1, cols - c3, r3 + 1, rows - r3); best = bx * bx; }
      for(var e = 0; e < edge.length; e += 3){
        if(edge[e + 2] === me) continue;
        var dc = edge[e] - c3, dr = edge[e + 1] - r3, dd = dc * dc + dr * dr;
        if(dd < best) best = dd;
      }
      var dist = isFinite(best) ? (Math.sqrt(best) - 0.5) * cm : (cols + rows) * cm;
      sdf[j3] = me ? -dist : dist;
    }
    P = { relief: rel, press: S.press, pressOut: pressOut, cover: cover, sdf: sdf };
    if(_prep) _prep.set(S, P);
    return P;
  }

  function ImpressionField(opts){
    opts = opts || {};
    this.n = opts.n | 0 || 2048;
    this.cellM = +opts.cellM || 0.005;
    this.extentM = this.n * this.cellM;
    this.farN = opts.farN != null ? opts.farN | 0 : 2048;          //0 = no far window
    this.farCellM = +opts.farCellM || 0.03;
    this.farExtentM = this.farN * this.farCellM;
    this.originX = 0; this.originZ = 0;              //near window's corner (world XZ)
    this.farOriginX = 0; this.farOriginZ = 0;
    //The longest a print holds, s (0, the default here = the material's own rebound,
    //uncapped). Snow keeps a print for an hour by its table; land-terrain caps a live trail
    //(its `footprint-hold`) so it fades out behind a walker.
    this.maxHoldS = Math.max(0, +opts.maxHoldS || 0);
    this.wetDryS = +opts.wetDryS > 0 ? +opts.wetDryS : 60;   //sealed ground (stone); porous ×1.6 (25 s was gone before you looked back)
    this.maxPrints = opts.maxPrints | 0 || 4096;
    this.prints = [];
    this.now = 0;                                    //the field's own clock, s (tick advances it)
    this.texture = null;                             //near window (THREE texture, browser)
    this.farTexture = null;
    this._rev = 0;                                   //bumps on every change to the list or windows
    this._gpu = null;
    this._pruneAcc = 0;
  }
  ImpressionField.KIND = KIND;
  ImpressionField.RIM_M = RIM_M;
  ImpressionField.WALL_K = WALL_K;
  ImpressionField.soleAt = soleAt;

  function snap(v, cell){ return Math.round(v / cell) * cell; }

  //Centre both windows on a point (first placement, a teleport). Prints are kept: they are
  //drawn wherever a window covers them.
  ImpressionField.prototype.center = function(x, z){
    this.originX = snap(x - this.extentM / 2, this.cellM);
    this.originZ = snap(z - this.extentM / 2, this.cellM);
    if(this.farN){
      this.farOriginX = snap(x - this.farExtentM / 2, this.farCellM);
      this.farOriginZ = snap(z - this.farExtentM / 2, this.farCellM);
    }
    this._rev++;
  };

  //Follow the visitor: a window recentres (by whole texels, so nothing shimmers) when the
  //point leaves its middle half. True when the near window moved.
  ImpressionField.prototype.follow = function(x, z){
    var moved = false;
    var q = this.extentM / 4, cx = this.originX + this.extentM / 2, cz = this.originZ + this.extentM / 2;
    if(Math.abs(x - cx) >= q || Math.abs(z - cz) >= q){
      this.originX = snap(x - this.extentM / 2, this.cellM);
      this.originZ = snap(z - this.extentM / 2, this.cellM);
      moved = true; this._rev++;
    }
    if(this.farN){
      var fq = this.farExtentM / 4, fx = this.farOriginX + this.farExtentM / 2, fz = this.farOriginZ + this.farExtentM / 2;
      if(Math.abs(x - fx) >= fq || Math.abs(z - fz) >= fq){
        this.farOriginX = snap(x - this.farExtentM / 2, this.farCellM);
        this.farOriginZ = snap(z - this.farExtentM / 2, this.farCellM);
        this._rev++;
      }
    }
    return moved;
  };

  //A print's LIFETIME, s: it fades smoothly to nothing over it (lifeFade), on top of the
  //material's own relaxation. 5 rebounds (the relaxation has all but finished), or maxHoldS
  //when that is shorter: snow's hour-long rebound fades over the hold instead of holding
  //full depth and then dropping out.
  ImpressionField.prototype._life = function(reboundS){
    var life = 5 * reboundS;
    return this.maxHoldS > 0 && life > this.maxHoldS ? this.maxHoldS : life;
  };

  //Stamp one contact event: it becomes one print record (or none). Needs evt.profile and,
  //for a dent, evt.movement (the resolved surface movement the ground query carried); kinds
  //without a print (rise/wade) no-op. True when anything was printed (a dent, water, or both).
  ImpressionField.prototype.stamp = function(evt){
    var MV = ALand.core && ALand.core.movement;
    if(!evt || !evt.profile) return false;
    var kind = evt.kind;
    var print = evt.print && typeof evt.print === 'object' ? evt.print : null;
    if((kind === 'step' || kind === 'land') && evt.print === false) return false;   //the avatar's feet print themselves ('footprint')
    if(kind === 'footprint'){
      if(!print) return false;
      kind = 'step';
    }
    var mov = evt.movement;
    //footing on a placed object or a deck (not the terrain): it takes water, never a dent
    var onObject = !!(evt.surfaceId && evt.surfaceId !== 'terrain' && evt.surfaceId !== 'flat');
    var soft = !onObject && !!(MV && mov && mov.squish > 0 && mov.reboundTimeS > 0);
    //profile.printScale: the visitor's own say over how deep its prints go (a-loveable-avatar's
    //Footprint depth, 0..2; absent = 1). Prints only: the ground's drag stays the world's law.
    var ps = evt.profile.printScale, pScale = ps != null && isFinite(+ps) ? Math.max(0, Math.min(2, +ps)) : 1;
    var depth0 = soft ? MV.sinkFor(mov, evt.profile) * mov.squish * pScale : 0;
    if(!(depth0 > DENT_EPS)) soft = false;

    //A wet sole leaves water where it bears, rigid ground included — but not in water (the
    //ground is wet already) nor where the ground soaks the feet itself (mud, a puddle row).
    var wetAmt = 0;
    //(a sole barely damp, under 10 %, leaves no mark: on sealed stone the faintest water
    //reads as a glossy footprint)
    if(print && kind === 'step' && print.sole && +print.wet > 0.1){
      var inWater = evt.water && evt.water.depth > 0.005;
      var groundWet = mov && mov.wetnessRate >= 0.3;
      //how much water it leaves, seen: a sole wetter than PRINT_FULL_WET leaves a FULL print (the grain
      //is just as full under a damp foot as a soaked one), and only below that does the trail fade, to
      //the last print at 0.1 (David, 2026-11-27: "I *barely* see them, but not for long and not that well")
      if(!inWater && !groundWet) wetAmt = Math.min(1, +print.wet / PRINT_FULL_WET);
      //WHY A WET SOLE LEFT NO WATER (ALand.debug.prints()): the last few, for "my feet did not wet the ground"
      else this._skip(inWater ? 'in water (' + (+evt.water.depth).toFixed(3) + ' m deep here)'
                              : 'the ground is wet already (wetnessRate ' + mov.wetnessRate.toFixed(2) + ')', evt, print);
    } else if(print && kind === 'step' && print.sole && print.wet != null){
      this._skip('sole too dry to print (' + (+print.wet || 0).toFixed(3) + ' of 0.1)', evt, print);
    }
    if(!soft && !(wetAmt > 0)) return false;

    var prof = evt.profile;
    var depth = soft ? Math.min(depth0, (mov && mov.maxSinkM) || depth0) : 0;
    var rec = {
      kind: KIND.ELLIPSE, x: evt.x, z: evt.z, yaw: evt.yawRad || 0,
      depth: depth, rebound: soft ? mov.reboundTimeS : 0, life: soft ? this._life(mov.reboundTimeS) : 0,
      kindName: evt.kind, tag: (mov && mov.animTag) || null, massKg: prof.massKg || null,
      soleWet: print && isFinite(+print.wet) ? +print.wet : 0,
      rimK: soft ? 0.3 * mov.squish : 0,
      wallK: (mov && WALL_K[mov.animTag]) || WALL_K['default'], reach: 0,
      wet: 0, dryS: this.wetDryS, wetLife: 4 * this.wetDryS, t0: this.now,
      sole: null, halfW: 0, halfL: 0, lean: 0, obj: onObject ? 1 : 0
    };

    if(kind === 'step' && print && print.sole && print.sole.press){
      var sole = print.sole;
      if(!((sole.cols | 0) > 0 && (sole.rows | 0) > 0 && +sole.cellM > 0)) return false;
      rec.kind = sole.relief ? KIND.RELIEF : KIND.PRESS;
      rec.sole = sole;
      rec.x = isFinite(print.x) ? +print.x : evt.x;
      rec.z = isFinite(print.z) ? +print.z : evt.z;
      rec.yaw = isFinite(print.yawRad) ? +print.yawRad : (evt.yawRad || 0);
      //the step's own force (a weight shift barely presses, a run's push-off presses hard), or the old stealth cut
      rec.depth *= evt.forceN > 0 ? loadOf(evt) : (evt.stealth ? 0.8 : 1);
      if(mov && mov.maxSinkM > 0) rec.depth = Math.min(rec.depth, mov.maxSinkM * mov.squish * pScale);
      rec.lean = isFinite(+print.lean) ? Math.max(-1, Math.min(1, +print.lean)) : 0;
      rec.wet = wetAmt;
      //how far out the slumped wall reaches before it meets the surface
      rec.reach = Math.min(REACH_MAX, rec.depth / rec.wallK);
      //porous ground (it dents) drinks the water in and stays dark longer than stone
      rec.dryS = this.wetDryS * (soft ? 1.6 : 1);
      rec.wetLife = 4 * rec.dryS;
      return this._add(rec);
    }
    if(!soft) return false;

    var lenM, widM;
    if(kind === 'step'){
      lenM = prof.footLenM || 0.26; widM = prof.footWidthM || 0.10;
      rec.depth *= loadOf(evt);
    } else if(kind === 'land'){
      //both feet coming down side by side, a little deeper for a hard landing (up to twice a
      //step's at 8 m/s). An avatar whose planted feet print themselves sends land with
      //print: false (handled above) unless it came down hard. It used to be the whole body's
      //width and up to three times as deep: a jump left a crater.
      lenM = (prof.footLenM || 0.26) * 1.3; widM = (prof.footWidthM || 0.10) * 3.5;
      rec.depth *= Math.min(2, Math.max(1, (evt.impactMS || 4) / 4));
    } else if(kind === 'sit'){
      lenM = 0.45; widM = 0.35; rec.depth *= 0.5;
    } else if(kind === 'slide' || kind === 'tumble'){
      //A tumble churns wider and deeper than a feet-first slide — the whole body hits.
      var sp = evt.velocity ? Math.hypot(evt.velocity.x, evt.velocity.z) : 1;
      lenM = Math.min(2.5, 0.6 + sp * 0.3);
      widM = (prof.capsuleRadiusM || 0.3) * (kind === 'tumble' ? 2.4 : 1.6);
      rec.depth *= kind === 'tumble' ? 0.9 : 0.6;
    } else return false;
    rec.depth = Math.min(rec.depth, mov.maxSinkM || rec.depth);
    rec.halfL = lenM / 2; rec.halfW = widM / 2;
    return this._add(rec);
  };

  ImpressionField.prototype._skip = function(why, evt, print){
    var L = this.skipped || (this.skipped = []);
    L.unshift({ why: why, t: +this.now.toFixed(1), x: +(+evt.x).toFixed(2), z: +(+evt.z).toFixed(2),
                soleWet: +(+print.wet || 0).toFixed(3), surfaceId: evt.surfaceId || null });
    if(L.length > 12) L.length = 12;
  };

  ImpressionField.prototype._add = function(rec){
    this.prints.push(rec);
    if(this.prints.length > this.maxPrints) this.prints.splice(0, this.prints.length - this.maxPrints);
    this._rev++;
    return true;
  };

  //The lifetime envelope: 1 when made, easing to exactly 0 at the end of its life.
  function lifeFade(age, life){ return life > 0 ? 1 - smooth(age / life) : 0; }

  //What a print still holds at an age: { d: dent depth m, w: water 0..1 } (0 under the eps):
  //the material's relaxation (exp over its rebound / drying time) times the lifetime envelope.
  function live(p, age, out){
    var d = p.rebound > 0 ? p.depth * Math.exp(-age / p.rebound) * lifeFade(age, p.life) : 0;
    var w = p.wet > 0 ? p.wet * Math.exp(-age / p.dryS) * lifeFade(age, p.wetLife) : 0;
    out.d = d < DENT_EPS ? 0 : d;
    out.w = w < WET_EPS ? 0 : w;
    return out;
  }

  //The print's local frame: (right, forward) metres of a world point (yaw 0 faces −Z).
  function local(p, x, z, out){
    var dx = x - p.x, dz = z - p.z, s = Math.sin(p.yaw), c = Math.cos(p.yaw);
    out.r = dx * c - dz * s;          //right   = ( cos, −sin)
    out.f = -dx * s - dz * c;         //forward = (−sin, −cos)
    return out;
  }

  //The rim's profile over the signed distance outside the outline (m): rising from the edge
  //(no cliff where the dent has run out), peaking 0.35 RIM_M out, gone by RIM_M.
  function rimBump(m){
    return m <= 0 ? 0 : smooth(m / (0.35 * RIM_M)) * (1 - smooth((m - 0.35 * RIM_M) / (0.65 * RIM_M)));
  }
  //A sole's signed distance at fractional (col, row): the grid's, clamped, plus how far the
  //point lies past the grid (whose border is outside the outline).
  function sdfAt(P, cols, rows, cm, c, r){
    var cc = Math.max(0, Math.min(cols - 1, c)), rr = Math.max(0, Math.min(rows - 1, r));
    var c0 = Math.floor(cc), r0 = Math.floor(rr), c1 = Math.min(cols - 1, c0 + 1), r1 = Math.min(rows - 1, r0 + 1);
    var fc = cc - c0, fr = rr - r0, A = P.sdf;
    var v = (A[r0 * cols + c0] * (1 - fc) + A[r0 * cols + c1] * fc) * (1 - fr) + (A[r1 * cols + c0] * (1 - fc) + A[r1 * cols + c1] * fc) * fr;
    return v + Math.hypot(c - cc, r - rr) * cm;
  }

  //One print's (dent, wet, rim) at a world point and time — THE LAW, mirrored by the GPU
  //shader (FRAG below) line for line. sd is the signed distance to the print's outline (m,
  //negative inside). Inside, the floor is the pressed shape; outside, the wall slumps OUT
  //from the floor's edge to the surface over reach = depth / wallK (dry sand's flares wide,
  //snow's stands), and the rim heaps just beyond it (rimBump).
  var _l = { r: 0, f: 0 }, _v = { d: 0, w: 0 };
  function printAt(p, x, z, now, out){
    out.dent = 0; out.wet = 0; out.rim = 0; out.objWet = 0;
    live(p, now - p.t0, _v);
    var w = _v.w;
    if(!(_v.d > 0) && !(w > 0)) return out;
    //the shape is pressed at the stamp depth and relaxes as a whole
    var d = _v.d > 0 ? p.depth : 0, fade = _v.d > 0 ? _v.d / p.depth : 0;
    local(p, x, z, _l);
    var base = 0, sd, reach = p.reach;
    if(p.kind === KIND.ELLIPSE){
      var q = (_l.r / p.halfW) * (_l.r / p.halfW) + (_l.f / p.halfL) * (_l.f / p.halfL);
      var e = Math.sqrt(q);
      sd = e > 1e-6 ? Math.hypot(_l.r, _l.f) * (1 - 1 / e) : -Math.min(p.halfW, p.halfL);
      if(q < 1) base = d * smooth(1 - q);
      out.dent = base;
    } else {
      var S = p.sole, P = prepared(S), cols = S.cols, rows = S.rows, cm = S.cellM;
      var c = (_l.r - S.originRightM) / cm - 0.5, r = (_l.f - S.originFwdM) / cm - 0.5;
      var cc = Math.max(0, Math.min(cols - 1, c)), rc = Math.max(0, Math.min(rows - 1, r));
      sd = sdfAt(P, cols, rows, cm, c, r);
      //the floor: the sole's shape pressed in (read at the nearest grid point: outside the
      //outline, what the floor's edge holds, for the wall to start from)
      //the lean tips the floor: deeper toward the toe for a runner's push-off (fn: -1 heel .. +1 toe)
      var fn = 2 * Math.max(0, Math.min(1, (_l.f - S.originFwdM) / (rows * cm))) - 1, dl = d * (1 + LEAN_K * p.lean * fn);
      if(p.kind === KIND.RELIEF) base = Math.max(0, dl - soleAt(P.relief, cols, rows, cc, rc));
      else{ var floor = 0.6 * Math.min(1, dl / 0.08); base = dl * (floor + (1 - floor) * soleAt(P.pressOut, cols, rows, cc, rc)); }
      //inside, the floor; outside, the wall slumps out from its edge to the surface over reach
      out.dent = sd <= 0 ? base : (reach > 0 ? base * (1 - smooth(sd / reach)) : 0);
      out.wet = w * smoothstep(0.3, 0.75, soleAt(P.press, cols, rows, c, r));
    }
    out.dent *= fade;
    if(out.dent < 1e-6) out.dent = 0;
    //the rim crests just past where the wall meets the surface
    out.rim = fade * p.rimK * d * rimBump(sd - reach);
    if(p.obj){ out.objWet = out.wet; out.wet = 0; }      //water on an object's top, not on the ground
    return out;
  }

  //The field at a world point, now (or at time t): { dent, wet, rim, height } — MAX of every
  //print per channel; height = how far the ground moves DOWN (dent, or −rim where undented).
  //The CPU twin of the GPU windows (tests, and anything that wants to ask one point).
  var _o = { dent: 0, wet: 0, rim: 0, objWet: 0 };
  ImpressionField.prototype.valuesAt = function(x, z, t){
    var now = t != null ? t : this.now, res = { dent: 0, wet: 0, rim: 0, objWet: 0, height: 0 };
    for(var i = 0; i < this.prints.length; i++){
      printAt(this.prints[i], x, z, now, _o);
      if(_o.dent > res.dent) res.dent = _o.dent;
      if(_o.wet > res.wet) res.wet = _o.wet;
      if(_o.rim > res.rim) res.rim = _o.rim;
      if(_o.objWet > res.objWet) res.objWet = _o.objWet;
    }
    res.height = res.dent - res.rim * (1 - smoothstep(0, RIM_HIDE, res.dent));
    return res;
  };
  ImpressionField.prototype.depthAt = function(x, z){ return this.valuesAt(x, z).dent; };

  //The last n prints, newest first, as a person would ask about them (land-terrain's
  //api.footprints()): what pressed them, on what ground, how deep then and now.
  ImpressionField.prototype.recent = function(n){
    var out = [], now = this.now;
    for(var i = this.prints.length - 1; i >= 0 && out.length < (n || 10); i--){
      var p = this.prints[i];
      live(p, now - p.t0, _v);
      out.push({ kind: p.kindName, ground: p.tag, massKg: p.massKg, sole: p.kind !== KIND.ELLIPSE,
        depthCm: +(p.depth * 100).toFixed(2), nowCm: +(_v.d * 100).toFixed(2),
        soleWet: +p.soleWet.toFixed(2), wet: +_v.w.toFixed(2), onObject: !!p.obj,
        ageS: +(now - p.t0).toFixed(1), lifeS: +p.life.toFixed(0) });
    }
    return out;
  };
  ImpressionField.prototype.wetAt = function(x, z){ return this.valuesAt(x, z).wet; };

  //Advance the clock (wall-clock dt, any cadence). Prints that have faded to nothing are
  //dropped about once a second.
  ImpressionField.prototype.tick = function(dt){
    if(!(dt > 0)) return false;
    this.now += dt;
    this._pruneAcc += dt;
    if(this._pruneAcc < 1) return false;
    this._pruneAcc = 0;
    var before = this.prints.length, keep = [];
    for(var i = 0; i < before; i++){
      var p = this.prints[i];
      live(p, this.now - p.t0, _v);
      if(_v.d > 0 || _v.w > 0) keep.push(p);
    }
    if(keep.length !== before){ this.prints = keep; this._rev++; return true; }
    return false;
  };

  //Is anything still fading (the windows need redrawing as time passes)?
  ImpressionField.prototype._fading = function(){ return this.prints.length > 0; };

  //--- browser: the GPU windows ---------------------------------------------------------------

  var VERT = [
    'precision highp float;',
    'in vec3 position;',
    'in vec4 iA;   // x, z, yaw, kind',
    'in vec4 iB;   // the quad in the print frame: right0, fwd0, right1, fwd1 (m)',
    'in vec4 iC;   // depth, rebound, t0, rimK',
    'in vec4 iD;   // wet, dryS, halfW, halfL',
    'in vec4 iE;   // wallK, reach, life, wet life',
    'in vec4 iF;   // lean, on an object (1: its water goes to A)',
    'uniform vec2 u_origin;',
    'uniform float u_extent;',
    'out vec2 vLocal;',
    'out vec4 vA; out vec4 vC; out vec4 vD; out vec4 vE; out vec4 vF;',
    'void main() {',
    '  vec2 lf = mix(iB.xy, iB.zw, position.xy);',
    '  float s = sin(iA.z), c = cos(iA.z);',
    '  // relative to the window first: world metres in the thousands lose the centimetres',
    '  vec2 w = (iA.xy - u_origin) + vec2(c, -s) * lf.x + vec2(-s, -c) * lf.y;',
    '  vLocal = lf; vA = iA; vC = iC; vD = iD; vE = iE; vF = iF;',
    '  gl_Position = vec4(w / u_extent * 2.0 - 1.0, 0.0, 1.0);',
    '}'
  ].join('\n');

  var FRAG = [
    'precision highp float;',
    'uniform sampler2D u_sole;   // r relief (m), g press (both spread past the outline), b cover, a signed distance (m)',
    'uniform sampler2D u_sole2;  // r press as baked (where the sole bears: the wet print)',
    'uniform vec4 u_soleGrid;    // cols, rows, cellM, has a sole',
    'uniform vec2 u_soleOrigin;  // originRightM, originFwdM',
    'uniform float u_now;',
    'in vec2 vLocal;',
    'in vec4 vA; in vec4 vC; in vec4 vD; in vec4 vE; in vec4 vF;',
    'out vec4 fragColor;',
    'const float RIM_M = ' + RIM_M.toFixed(4) + ';',
    'float rimBump(float m) {',
    '  return m <= 0.0 ? 0.0 : smoothstep(0.0, 1.0, m / (0.35 * RIM_M)) * (1.0 - smoothstep(0.0, 1.0, (m - 0.35 * RIM_M) / (0.65 * RIM_M)));',
    '}',
    'vec2 soleUV(vec2 cr) { return (cr + 0.5) / u_soleGrid.xy; }',
    'bool onGrid(vec2 cr) { return !(cr.x < -0.5 || cr.y < -0.5 || cr.x > u_soleGrid.x - 0.5 || cr.y > u_soleGrid.y - 0.5); }',
    'void main() {',
    '  float age = u_now - vC.z;',
    '  float d = vC.y > 0.0 ? vC.x * exp(-age / vC.y) * (vE.z > 0.0 ? 1.0 - smoothstep(0.0, 1.0, age / vE.z) : 0.0) : 0.0;',
    '  float w = vD.x > 0.0 ? vD.x * exp(-age / vD.y) * (vE.w > 0.0 ? 1.0 - smoothstep(0.0, 1.0, age / vE.w) : 0.0) : 0.0;',
    '  d = d < ' + DENT_EPS.toFixed(4) + ' ? 0.0 : d;',
    '  w = w < ' + WET_EPS.toFixed(4) + ' ? 0.0 : w;',
    '  if (d <= 0.0 && w <= 0.0) discard;',
    '  float fade = d > 0.0 ? d / vC.x : 0.0;',
    '  d = d > 0.0 ? vC.x : 0.0;',
    '  float base = 0.0, wet = 0.0, sd, dent, reach = vE.y;',
    '  if (vA.w > 1.5) {',
    '    vec2 e2 = vLocal / vD.zw;',
    '    float q = dot(e2, e2), e = sqrt(q);',
    '    sd = e > 1e-6 ? length(vLocal) * (1.0 - 1.0 / e) : -min(vD.z, vD.w);',
    '    if (q < 1.0) base = d * smoothstep(0.0, 1.0, 1.0 - q);',
    '    dent = base;',
    '  } else {',
    '    vec2 cr = (vLocal - u_soleOrigin) / u_soleGrid.z - 0.5;',
    '    vec2 cc = clamp(cr, vec2(0.0), u_soleGrid.xy - 1.0);',
    '    vec4 s = texture(u_sole, soleUV(cc));',
    '    sd = s.a + length(cr - cc) * u_soleGrid.z;',
    '    float fn = 2.0 * clamp((vLocal.y - u_soleOrigin.y) / (u_soleGrid.y * u_soleGrid.z), 0.0, 1.0) - 1.0;',
    '    float dl = d * (1.0 + ' + LEAN_K.toFixed(3) + ' * vF.x * fn);',
    '    if (vA.w < 0.5) base = max(0.0, dl - s.r);',
    '    else { float fl = 0.6 * min(1.0, dl / 0.08); base = dl * (fl + (1.0 - fl) * s.g); }',
    '    dent = sd <= 0.0 ? base : (reach > 0.0 ? base * (1.0 - smoothstep(0.0, 1.0, sd / reach)) : 0.0);',
    '    float pr = onGrid(cr) ? texture(u_sole2, soleUV(cc)).r : 0.0;',
    '    wet = w * smoothstep(0.3, 0.75, pr);',
    '  }',
    '  dent *= fade;',
    '  dent = dent < 1e-6 ? 0.0 : dent;',
    '  float rim = fade * vC.w * d * rimBump(sd - reach);',
    '  if (dent <= 0.0 && wet <= 0.0 && rim < 1e-6) discard;',
    '  fragColor = vec4(dent, wet * (1.0 - vF.y), rim, wet * vF.y);',
    '}'
  ].join('\n');

  //The quad a print covers in its own frame (rim margin included): right0, fwd0, right1, fwd1.
  function quadOf(p){
    if(p.kind === KIND.ELLIPSE) return [-p.halfW - RIM_M, -p.halfL - RIM_M, p.halfW + RIM_M, p.halfL + RIM_M];
    var S = p.sole, m = RIM_M + p.reach;
    return [S.originRightM - m, S.originFwdM - m, S.originRightM + S.cols * S.cellM + m, S.originFwdM + S.rows * S.cellM + m];
  }

  //A sole's grid as a texture (relief, press, cover), made once per sole object. HALF floats:
  //every WebGL2 device filters them, where 32-bit floats need OES_texture_float_linear and
  //three quietly falls back to NEAREST without it (tests/test-impression-gpu caught it).
  function soleTexture(gpu, S){
    var t = gpu.soleTex.get(S);
    if(t) return t;
    var P = prepared(S), n = S.cols * S.rows, H = THREE.DataUtils.toHalfFloat;
    var data = new Uint16Array(n * 4), data2 = new Uint16Array(n * 4);
    for(var i = 0; i < n; i++){
      data[i * 4] = H(P.relief ? P.relief[i] : 0);
      data[i * 4 + 1] = H(P.pressOut[i]);
      data[i * 4 + 2] = H(P.cover[i]);
      data[i * 4 + 3] = H(P.sdf[i]);
      data2[i * 4] = H(P.press[i]);
    }
    var mk = function(d){
      var x = new THREE.DataTexture(d, S.cols, S.rows, THREE.RGBAFormat, THREE.HalfFloatType);
      x.minFilter = x.magFilter = THREE.LinearFilter;
      x.wrapS = x.wrapT = THREE.ClampToEdgeWrapping;
      x.needsUpdate = true;
      return x;
    };
    t = { a: mk(data), b: mk(data2), dispose: function(){ this.a.dispose(); this.b.dispose(); } };
    gpu.soleTex.set(S, t);
    return t;
  }

  ImpressionField.prototype._ensureGpu = function(){
    if(this._gpu) return this._gpu;
    var mk = function(n){
      var rt = new THREE.WebGLRenderTarget(n, n, {
        type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false, stencilBuffer: false,
        minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false
      });
      rt.texture.wrapS = rt.texture.wrapT = THREE.ClampToEdgeWrapping;
      return rt;
    };
    this._gpu = {
      near: mk(this.n), far: this.farN ? mk(this.farN) : null,
      scene: new THREE.Scene(), camera: new THREE.Camera(),
      groups: new Map(), soleTex: new Map(), drawnRev: -1, drawnAt: -1,
      clear: new THREE.Color(), vp: new THREE.Vector4(), sc: new THREE.Vector4()
    };
    this._gpu.scene.matrixWorldAutoUpdate = false;
    this.texture = this._gpu.near.texture;
    this.farTexture = this._gpu.far ? this._gpu.far.texture : null;
    return this._gpu;
  };

  function quadGeometry(){
    var g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    return g;
  }

  //One draw per sole (its texture; ellipses share one), its material kept for as long as the
  //sole is printed: a new material per stamp would free and recompile the program every step.
  function makeGroup(gpu, S){
    var tex = S ? soleTexture(gpu, S) : null;
    var mat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: VERT, fragmentShader: FRAG,
      uniforms: {
        u_origin: { value: new THREE.Vector2() }, u_extent: { value: 1 }, u_now: { value: 0 },
        u_sole: { value: tex ? tex.a : null }, u_sole2: { value: tex ? tex.b : null },
        u_soleGrid: { value: new THREE.Vector4(S ? S.cols : 1, S ? S.rows : 1, S ? S.cellM : 1, S ? 1 : 0) },
        u_soleOrigin: { value: new THREE.Vector2(S ? S.originRightM : 0, S ? S.originFwdM : 0) }
      },
      depthTest: false, depthWrite: false, side: THREE.DoubleSide,
      blending: THREE.CustomBlending, blendEquation: THREE.MaxEquation, blendEquationAlpha: THREE.MaxEquation,
      blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor
    });
    var mesh = new THREE.Mesh(quadGeometry(), mat);
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    gpu.scene.add(mesh);
    return { mesh: mesh, sole: S };
  }

  //Rebuild the instanced draws from the list.
  ImpressionField.prototype._rebuild = function(gpu){
    var lists = new Map(), i;
    for(i = 0; i < this.prints.length; i++){
      var p = this.prints[i], key = p.sole || 'ellipse';
      var L = lists.get(key);
      if(!L){ L = []; lists.set(key, L); }
      L.push(p);
    }
    //groups whose sole is no longer printed go, with their texture
    gpu.groups.forEach(function(g, key){
      if(lists.has(key)) return;
      gpu.scene.remove(g.mesh); g.mesh.geometry.dispose(); g.mesh.material.dispose();
      if(g.sole && gpu.soleTex.has(g.sole)){ gpu.soleTex.get(g.sole).dispose(); gpu.soleTex.delete(g.sole); }
      gpu.groups.delete(key);
    });
    lists.forEach(function(items, key){
      var g = gpu.groups.get(key);
      if(!g){ g = makeGroup(gpu, key === 'ellipse' ? null : key); gpu.groups.set(key, g); }
      var n = items.length;
      var A = new Float32Array(n * 4), B = new Float32Array(n * 4), C = new Float32Array(n * 4), D = new Float32Array(n * 4);
      var E = new Float32Array(n * 4), F = new Float32Array(n * 4);
      for(var j = 0; j < n; j++){
        var q = items[j], b = quadOf(q);
        A[j * 4] = q.x; A[j * 4 + 1] = q.z; A[j * 4 + 2] = q.yaw; A[j * 4 + 3] = q.kind;
        B[j * 4] = b[0]; B[j * 4 + 1] = b[1]; B[j * 4 + 2] = b[2]; B[j * 4 + 3] = b[3];
        C[j * 4] = q.depth; C[j * 4 + 1] = q.rebound; C[j * 4 + 2] = q.t0; C[j * 4 + 3] = q.rimK;
        D[j * 4] = q.wet; D[j * 4 + 1] = q.dryS; D[j * 4 + 2] = q.halfW || 1; D[j * 4 + 3] = q.halfL || 1;
        E[j * 4] = q.wallK; F[j * 4] = q.lean || 0; F[j * 4 + 1] = q.obj || 0;
        E[j * 4 + 1] = q.reach; E[j * 4 + 2] = q.life; E[j * 4 + 3] = q.wetLife;
      }
      var geo = quadGeometry();
      geo.setAttribute('iA', new THREE.InstancedBufferAttribute(A, 4));
      geo.setAttribute('iB', new THREE.InstancedBufferAttribute(B, 4));
      geo.setAttribute('iC', new THREE.InstancedBufferAttribute(C, 4));
      geo.setAttribute('iD', new THREE.InstancedBufferAttribute(D, 4));
      geo.setAttribute('iE', new THREE.InstancedBufferAttribute(E, 4));
      geo.setAttribute('iF', new THREE.InstancedBufferAttribute(F, 4));
      geo.instanceCount = n;
      g.mesh.geometry.dispose();
      g.mesh.geometry = geo;
    });
  };

  ImpressionField.prototype._draw = function(renderer, gpu, rt, ox, oz, extent){
    var now = this.now;
    gpu.groups.forEach(function(g){
      var u = g.mesh.material.uniforms;
      u.u_origin.value.set(ox, oz); u.u_extent.value = extent; u.u_now.value = now;
    });
    renderer.setRenderTarget(rt);
    renderer.clear(true, false, false);
    if(gpu.groups.size) renderer.render(gpu.scene, gpu.camera);
  };

  //Keep the windows drawn and hand them out: { near, far } (far null without one), or null
  //headless. Redraws when a print or a window changed, and ~10 Hz while anything fades; any
  //number of calls in one frame cost one comparison after the first.
  ImpressionField.prototype.ensureTextures = function(renderer){
    if(typeof THREE === 'undefined' || !renderer) return null;
    var gpu = this._ensureGpu();
    var changed = gpu.drawnRev !== this._rev;
    var fade = this._fading() && this.now - gpu.drawnAt >= 0.1;
    if(changed || fade){
      if(changed) this._rebuild(gpu);
      var prevTarget = renderer.getRenderTarget(), prevScissor = renderer.getScissorTest();
      var prevAlpha = renderer.getClearAlpha(), prevAuto = renderer.autoClear;
      renderer.getClearColor(gpu.clear);
      renderer.getViewport(gpu.vp); renderer.getScissor(gpu.sc);
      var xr = renderer.xr && renderer.xr.enabled;
      if(renderer.xr) renderer.xr.enabled = false;
      renderer.autoClear = false;
      renderer.setClearColor(0x000000, 0);
      this._draw(renderer, gpu, gpu.near, this.originX, this.originZ, this.extentM);
      if(gpu.far) this._draw(renderer, gpu, gpu.far, this.farOriginX, this.farOriginZ, this.farExtentM);
      renderer.setRenderTarget(prevTarget);
      renderer.setViewport(gpu.vp); renderer.setScissor(gpu.sc); renderer.setScissorTest(prevScissor);
      renderer.setClearColor(gpu.clear, prevAlpha);
      renderer.autoClear = prevAuto;
      if(renderer.xr) renderer.xr.enabled = xr;
      gpu.drawnRev = this._rev; gpu.drawnAt = this.now;
    }
    //The shaders read both windows out of the field atlas (shading/FieldAtlas.js).
    var FA = ALand.runtime.FieldAtlas;
    if(FA){
      FA.H.put('IMP_NEAR', gpu.near.texture, {dirty: changed || fade});
      FA.H.put('IMP_FAR', gpu.far ? gpu.far.texture : null, {dirty: changed || fade});
    }
    return { near: gpu.near.texture, far: gpu.far ? gpu.far.texture : null };
  };
  //Back-compat: the near window alone.
  ImpressionField.prototype.ensureTexture = function(renderer){
    var t = this.ensureTextures(renderer);
    return t ? t.near : null;
  };

  ImpressionField.prototype.dispose = function(){
    var gpu = this._gpu, FA = ALand.runtime.FieldAtlas;
    if(!gpu) return;
    if(FA){ FA.H.put('IMP_NEAR', null); FA.H.put('IMP_FAR', null); }
    gpu.groups.forEach(function(g){ g.mesh.geometry.dispose(); g.mesh.material.dispose(); });
    gpu.soleTex.forEach(function(t){ t.dispose(); });
    gpu.near.dispose(); if(gpu.far) gpu.far.dispose();
    this._gpu = null; this.texture = this.farTexture = null;
  };

  ImpressionField.VERT = VERT;
  ImpressionField.FRAG = FRAG;
  ALand.runtime.terrain.ImpressionField = ImpressionField;
  if(typeof module !== 'undefined' && module.exports) module.exports = ImpressionField;
})();
