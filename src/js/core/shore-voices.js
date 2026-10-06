//core/shore-voices — where STILL WATER meets the land near the listener, as a bounded list of
//spatialised sources. water-voices' sibling, for the water the solve calls still:
//  the SEA    cls 'surf' — breakers. Wet = terrain below the ocean's level (no tiles needed).
//  LAKES      cls 'lap'  — wind chop lapping the bank. Wet = the water tiles say this is a lake
//             body (getWaterAt), and only where that answer is KNOWN: a tile still streaming in
//             is not a shoreline. Each voice carries its lake's fetch (√area), so echo can size
//             the chop from the wind.
//
//WHY NOT BAKED. The coastline is the terrain crossing sea level, and the runtime already has the
//terrain: a ring of rays from the listener finds it wherever the camera is, in any world with a
//sea, without a ⌘B. What the shore SOUNDS like (how big the waves are, how often they break)
//is not the land's to say: a-water owns the sea state, echo combines the two. This file only
//says WHERE the beach is, how much of it there is, and which way it faces.
//
//THE SCAN. `rays` rays, evenly spaced. Each marches out from the listener and stops at the
//FIRST crossing of sea level (bisected to ~0.2 m). That is the shore you can hear in that
//direction: the far side of a headland is behind land, and its surf is the land's to block.
//Standing in the sea it is the beach you are facing, the same way.
//  · each hit stands for the shoreline its ray covers: the arc r·Δθ, longer when the shore runs
//    along the ray (÷ |cos| of the angle between ray and shore normal, capped)
//  · hits are binned by (ray sector × distance ring), one voice at each bin's length-weighted
//    centroid, carrying the summed LENGTH (driver `A`, metres of beach) and the mean SEAWARD
//    normal (nx, nz): the direction the beach faces. echo turns that into exposure to the waves.
//
//⚠ THE KEYS ARE STABLE BY CONSTRUCTION: a ray's sector never changes (rays are fixed angles),
//and its ring sticks until the hit is binMarginM past the edge. A re-keyed voice restarts.
//
//⚠ getHeightAt MISSES ARE NaN, never 0 — 0 IS SEA LEVEL in most worlds, and an unstreamed tile
//read as 0 would put a beach at the edge of every tile. A ray that runs into unknown ground
//stops there, unheard.
//
//Pure: no THREE, no director, no echo, no DOM. Node-testable (tests/test-water-sound).

ALand.core = ALand.core || {};

(function(){

  var SV = {};

  SV.DEFAULTS = {
    rays: 48,
    sectors: 8,                  //must divide rays
    radiusM: 420,
    ringEdgesM: [30, 110, 420],  //on the beach / just inland / across the island
    stepMinM: 2,                 //march step near the listener…
    stepFrac: 0.04,              //…growing with distance (a 400 m ray is ~70 samples)
    maxStretch: 4,               //a shore running along a ray counts at most this many arcs
    binMarginM: 4,
    maxVoices: 4,
    minLengthM: 2,
    //Lakes: lapping is quiet and close, so a shorter reach, a finer near ring, a small budget,
    //and no voice for a puddle (sholes has 24 auto-lakes of 4–100 m²).
    lakeRadiusM: 150,
    lakeRingEdgesM: [15, 50, 150],
    maxLakeVoices: 3,
    minLakeAreaM2: 200
  };

  SV.create = function(opts){
    var o = {}, k;
    for(k in SV.DEFAULTS) o[k] = SV.DEFAULTS[k];
    for(k in (opts || {})) if(opts.hasOwnProperty(k)) o[k] = opts[k];
    return new Shore(o);
  };

  //Sea level for a map.json: the ocean body's level, else simulation.seaLevel. null = no sea
  //(lakes have shores too, but their waves are wind × fetch: a later phase).
  SV.seaLevelOf = function(mapJson){
    var sim = mapJson && mapJson.simulation;
    if(!sim) return null;
    var B = sim.bodies || [];
    for(var i = 0; i < B.length; i++) if(B[i] && B[i].kind === 'ocean' && isFinite(+B[i].level)) return +B[i].level;
    return null;
  };

  function Shore(o){
    this.options = o;
    this._ring = [];     //per ray: ring of the last sea hit, or -1
    this._lakeRing = []; //per ray: ring of the last lake hit, or -1
    this._wetHit = -1;   //what the last cast's far side was (lake body index)
  }

  //One ray: the first crossing of the wet/dry edge from (lx, lz) along (dx, dz), or null.
  //wetAt(x, z) → a wet id ≥ 0 (which water), -1 dry, or NaN unknown (stop: never guess an edge).
  //A change of wet id with no dry between (two lakes touching) is not a shore.
  Shore.prototype._cast = function(wetAt, radius, lx, lz, dx, dz){
    var o = this.options;
    var w0 = wetAt(lx, lz);
    if(w0 !== w0) return null;
    var wet0 = w0 >= 0, r0 = 0, r = 0;
    while(r < radius){
      r = Math.min(radius, r0 + Math.max(o.stepMinM, r0 * o.stepFrac));
      var w = wetAt(lx + dx * r, lz + dz * r);
      if(w !== w) return null;
      if((w >= 0) !== wet0){
        this._wetHit = wet0 ? w0 : w;
        //Bisect [r0, r] to the waterline.
        var a = r0, b = r;
        for(var it = 0; it < 6; it++){
          var m = (a + b) * 0.5, wm = wetAt(lx + dx * m, lz + dz * m);
          if(wm !== wm) break;
          if((wm >= 0) === wet0) a = m; else b = m;
        }
        return (a + b) * 0.5;
      }
      r0 = r;
    }
    return null;
  };

  //Seaward normal at a shore point: down the terrain gradient (the sea is downhill of a beach).
  function seaward(heightAt, x, z, out){
    var e = 2;
    var gx = heightAt(x + e, z) - heightAt(x - e, z);
    var gz = heightAt(x, z + e) - heightAt(x, z - e);
    var l = Math.sqrt(gx * gx + gz * gz);
    if(!(l > 1e-6)){ out.nx = 0; out.nz = 0; return out; }
    out.nx = -gx / l; out.nz = -gz / l;
    return out;
  }

  //args: { listener: {x, z}, heightAt(x, z) → y or NaN, seaLevel,
  //        lakeAt?(x, z) → lake body index ≥ 0 | -1 dry | NaN unknown, lakes? [{ areaM2 }] }
  //Returns [{ key, cls: 'surf'|'lap', tier, x, y, z, gain, A (metres of shore), nx, nz
  //(seaward/lakeward, unit; 0,0 if unknown), dist }], laps also { fetch (m), body }.
  Shore.prototype.update = function(args){
    var o = this.options, out = [];
    var heightAt = args.heightAt;
    if(typeof heightAt !== 'function') return out;
    var sea = +args.seaLevel;
    if(isFinite(sea)){
      var seaWet = function(x, z){ var h = heightAt(x, z); return h === h ? (h < sea ? 0 : -1) : NaN; };
      this._scan(args, seaWet, o.radiusM, o.ringEdgesM, this._ring, 's:', 'surf', o.maxVoices, sea, out);
    }
    if(typeof args.lakeAt === 'function'){
      var lakes = args.lakes || [], minA = o.minLakeAreaM2, lakeAt = args.lakeAt;
      var lakeWet = function(x, z){
        var b = lakeAt(x, z);
        if(b !== b) return NaN;
        return (b >= 0 && lakes[b] && !(+lakes[b].areaM2 < minA)) ? b : -1;
      };
      this._scan(args, lakeWet, o.lakeRadiusM, o.lakeRingEdgesM, this._lakeRing, 'l:', 'lap', o.maxLakeVoices, null, out);
    }
    return out;
  };

  Shore.prototype._scan = function(args, wetAt, radius, edges, rings, prefix, cls, budget, surfaceY, out){
    var o = this.options, heightAt = args.heightAt, lakes = args.lakes || [];
    var lx = args.listener.x, lz = args.listener.z;
    var R = o.rays, S = o.sectors, per = Math.max(1, Math.round(R / S)), dth = Math.PI * 2 / R;
    var bins = Object.create(null), keys = [], nrm = { nx: 0, nz: 0 };
    for(var i = 0; i < R; i++){
      var th = (i + 0.5) * dth, dx = Math.sin(th), dz = -Math.cos(th);
      var r = this._cast(wetAt, radius, lx, lz, dx, dz);
      if(r === null){ rings[i] = -1; continue; }
      var body = this._wetHit;
      var ring = 0; while(ring < edges.length - 1 && r > edges[ring]) ring++;
      var pr = rings[i];
      if(pr >= 0 && pr !== ring && Math.abs(pr - ring) === 1 && Math.abs(r - edges[Math.min(pr, ring)]) < o.binMarginM) ring = pr;
      rings[i] = ring;
      var x = lx + dx * r, z = lz + dz * r;
      seaward(heightAt, x, z, nrm);
      //The shoreline this ray stands for: its arc, stretched where the shore runs along the ray.
      var c = Math.abs(nrm.nx * dx + nrm.nz * dz);
      var len = Math.max(r, o.stepMinM) * dth / Math.max(c, 1 / o.maxStretch);
      var sec = Math.floor(i / per) % S;
      var key = prefix + sec + ':' + ring;
      var bn = bins[key];
      if(!bn){ bn = bins[key] = { key: key, ring: ring, L: 0, x: 0, z: 0, nx: 0, nz: 0, body: body, bodyL: 0 }; keys.push(key); }
      bn.L += len; bn.x += len * x; bn.z += len * z; bn.nx += len * nrm.nx; bn.nz += len * nrm.nz;
      if(body !== bn.body && len > bn.bodyL){ bn.body = body; }
      if(body === bn.body) bn.bodyL += len;
    }
    //Nearest first (rings), then longest: the budget keeps what is loudest at the ear.
    keys.sort(function(a, b){
      var A = bins[a], B = bins[b];
      return (A.ring - B.ring) || (B.L - A.L) || (a < b ? -1 : 1);
    });
    for(var k = 0, kept = 0; k < keys.length && kept < budget; k++){
      var bb = bins[keys[k]];
      if(!(bb.L >= o.minLengthM)) continue;
      var sx = bb.x / bb.L, sz = bb.z / bb.L, nl = Math.sqrt(bb.nx * bb.nx + bb.nz * bb.nz);
      var v = { key: bb.key, cls: cls, tier: bb.ring === 0 ? 'near' : 'cluster',
                x: sx, y: 0, z: sz, gain: 1, A: bb.L,
                nx: nl > 1e-6 ? bb.nx / nl : 0, nz: nl > 1e-6 ? bb.nz / nl : 0,
                dist: Math.sqrt((sx - lx) * (sx - lx) + (sz - lz) * (sz - lz)) };
      if(surfaceY !== null) v.y = surfaceY;
      else {
        var lk = lakes[bb.body];
        v.y = lk && isFinite(+lk.level) ? +lk.level : heightAt(sx, sz);
        v.fetch = lk ? Math.sqrt(Math.max(0, +lk.areaM2 || 0)) : 30;
        v.body = bb.body;
      }
      out.push(v);
      kept++;
    }
  };

  ALand.core.ShoreVoices = SV;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = ALand.core.ShoreVoices; }
