//ObjectScatter — the packing kernel behind the Scatter brush.
//
//Scatter paints a blue-noise field of instances under the brush: each dab throws darts into its
//footprint and keeps the ones that clear a minimum spacing from everything already there. This
//file owns that packing — the geometry of "where do things go", with none of the editor's asset
//palette, tilt jitter or op filing. Pure arrays and numbers: no DOM, no THREE, Node-testable.
//
//THREE PROPERTIES THAT MAKE IT FEEL LIKE PAINTING, and each one is a rule below:
//
//  · It SATURATES. The rejection grid is seeded with the instances that are ALREADY on the
//    ground, not just the ones this stroke placed, so painting over a full patch adds nothing and
//    painting over a sparse one fills only the gaps. Without the seeding you get a second layer
//    of grass stacked on the first, which is what "scatter" used to do.
//  · It FILLS GRADUALLY. Repeated dabs at one spot keep finding room until there is none, so the
//    caller can hold the brush still and watch a clearing thicken. `dab()` reports how many darts
//    landed precisely so the caller can stop when a whole dab comes back empty.
//  · Spacing comes from the ASSET, not the brush. A bigger brush must cover more ground, not
//    spread the same grass further apart.
//
//The rejection test is a spatial hash on a minSpacing-sized grid, so each dart checks the 3×3
//cells around it — O(1) per dart no matter how much is already planted.
//
//Classic ES5. Pure data + pure functions; the caller owns randomness (pass an rng for a
//deterministic test, omit it for Math.random).

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  //Spacing (metres) between neighbouring instances of an asset whose footprint is footprintM
  //across. Density is the UI's 0..100: 100 packs them touching, 0 spreads them four footprints
  //apart. The floor keeps a degenerate/unmeasured asset from asking for infinite instances.
  function spacingFor(footprintM, densityPct){
    var f = (footprintM > 0) ? footprintM : 1;
    var d = Math.max(0, Math.min(100, (typeof densityPct === 'number') ? densityPct : 45)) / 100;
    //4× footprint at density 0 → 0.75× at density 100 (a little overlap reads as a thicket).
    return Math.max(0.05, f * (4 - 3.25 * d));
  }

  function newSession(opts){
    opts = opts || {};
    var ms = +opts.minSpacing;
    return {
      minSpacing: (isFinite(ms) && ms > 0) ? ms : 1,
      grid: {},                                   //'gx,gz' -> [[x,z], ...]
      count: 0,                                   //accepted THIS session (seeded points don't count)
      cap: opts.cap != null ? opts.cap : 20000,
      accept: opts.accept || null,                //fn(x,z) -> bool: brush shape, mask, whatever
      rng: opts.rng || Math.random
    };
  }

  function _key(sess, x, z){
    return Math.floor(x / sess.minSpacing) + ',' + Math.floor(z / sess.minSpacing);
  }

  function _add(sess, x, z){
    var k = _key(sess, x, z);
    (sess.grid[k] = sess.grid[k] || []).push([x, z]);
  }

  //Is (x,z) inside another point's exclusion disc? Only the 3×3 cells around it can hold one,
  //because the cell size IS the spacing.
  function tooClose(sess, x, z){
    var ms = sess.minSpacing, ms2 = ms * ms;
    var cx = Math.floor(x / ms), cz = Math.floor(z / ms);
    for(var gx = cx - 1; gx <= cx + 1; gx++){
      for(var gz = cz - 1; gz <= cz + 1; gz++){
        var cell = sess.grid[gx + ',' + gz];
        if(!cell) continue;
        for(var i = 0; i < cell.length; i++){
          var dx = cell[i][0] - x, dz = cell[i][1] - z;
          if(dx * dx + dz * dz < ms2) return true;
        }
      }
    }
    return false;
  }

  //Pre-load the grid with points that already exist on the ground. THIS is what makes a second
  //pass fill gaps instead of stacking. Points far outside the stroke are harmless (they just
  //occupy cells nothing will ever test), so the caller can seed generously.
  function seed(sess, points){
    if(!points) return sess;
    for(var i = 0; i < points.length; i++){
      var p = points[i];
      if(!p) continue;
      var x = (p.x != null) ? p.x : p[0], z = (p.z != null) ? p.z : p[1];
      if(typeof x !== 'number' || typeof z !== 'number') continue;
      _add(sess, x, z);
    }
    return sess;
  }

  //Throw darts into the disc of `radius` at (cx,cz) and keep the ones that fit. Returns the
  //accepted points; an EMPTY result means the area under the brush is saturated, which is the
  //caller's cue to stop a hold-to-fill timer.
  //
  //Dart budget: enough tries to cover the disc at the current spacing, so a wide brush over
  //tight grass still makes progress per dab, with a ceiling so one dab can't stall a frame.
  function dab(sess, cx, cz, opts){
    opts = opts || {};
    var radius = +opts.radius || 1;
    var ms = sess.minSpacing;
    var darts = opts.darts;
    if(!(darts > 0)) darts = Math.min(512, Math.max(8, Math.round((radius * radius) / (ms * ms))));
    var out = [], rng = sess.rng;
    for(var i = 0; i < darts && sess.count < sess.cap; i++){
      //sqrt() of a uniform gives a uniform AREA density; without it darts pile up at the centre.
      var a = rng() * Math.PI * 2, rr = Math.sqrt(rng()) * radius;
      var x = cx + Math.cos(a) * rr, z = cz + Math.sin(a) * rr;
      if(sess.accept && !sess.accept(x, z)) continue;
      if(tooClose(sess, x, z)) continue;
      _add(sess, x, z);
      sess.count++;
      out.push({ x: x, z: z });
    }
    return out;
  }

  L.ObjectScatter = {
    //Variation controls for a scatter layer. density = how tightly instances pack (0..100);
    //height/slope gate where they may land; jitters add natural variety.
    PARAMS: {
      density:        { label: 'Density',        min: 0,   max: 100, default: 45 },
      heightMin:      { label: 'Min height',     min: 0,   max: 1,   default: 0 },
      heightMax:      { label: 'Max height',     min: 0,   max: 1,   default: 1 },
      slopeMax:       { label: 'Max slope (deg)',min: 0,   max: 90,  default: 35 },
      scaleJitter:    { label: 'Scale jitter',   min: 0,   max: 1,   default: 0.2 },
      rotationJitter: { label: 'Rotation jitter',min: 0,   max: 1,   default: 1 },
      seed:           { label: 'Seed',           min: 0,   max: 65535, default: 1337 }
    },

    //A fresh default scatter config for a new object layer.
    defaults: function(){
      return { density: 45, heightMin: 0, heightMax: 1, slopeMax: 35,
               scaleJitter: 0.2, rotationJitter: 1, seed: 1337 };
    },

    spacingFor: spacingFor,
    newSession: newSession,
    seed: seed,
    dab: dab,
    tooClose: tooClose
  };

  if(typeof module !== 'undefined' && module.exports) module.exports = L.ObjectScatter;
})();
