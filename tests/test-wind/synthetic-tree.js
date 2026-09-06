//A tree with a shape we KNOW, so the skeleton extractor can be checked against the answer.
//
//Real assets cannot test an extractor: you can see that it produced something, not that it
//produced the right thing. This builds tubes along a polyline skeleton that the test wrote
//itself, so every branch's true pivot, length and order is known in advance.
//
//Tubes rather than lines, because the extractor walks the SURFACE — a mesh's connectivity is
//the whole input, and a test on degenerate geometry would exercise none of it.

//One ring of `sides` vertices around `c`, in the plane perpendicular to `dir`.
function ring(c, dir, radius, sides, out){
  var up = Math.abs(dir[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
  var ax = [dir[1] * up[2] - dir[2] * up[1], dir[2] * up[0] - dir[0] * up[2], dir[0] * up[1] - dir[1] * up[0]];
  var al = Math.hypot(ax[0], ax[1], ax[2]); ax = [ax[0] / al, ax[1] / al, ax[2] / al];
  var ay = [dir[1] * ax[2] - dir[2] * ax[1], dir[2] * ax[0] - dir[0] * ax[2], dir[0] * ax[1] - dir[1] * ax[0]];
  var base = out.length / 3;
  for(var i = 0; i < sides; i++){
    var t = (i / sides) * Math.PI * 2, ca = Math.cos(t) * radius, sa = Math.sin(t) * radius;
    out.push(c[0] + ax[0] * ca + ay[0] * sa,
             c[1] + ax[1] * ca + ay[1] * sa,
             c[2] + ax[2] * ca + ay[2] * sa);
  }
  return base;
}

//`limbs` is a list of { from:[x,y,z], to:[x,y,z], radius, attachTo }, where attachTo is the
//index of the limb this one grows out of (-1 for the trunk). Tubes are welded to their parent
//by a bridging quad ring so the surface is CONNECTED — without that the extractor sees separate
//islands, which is a different (and also worth knowing) failure.
function build(limbs, opts){
  opts = opts || {};
  var sides = opts.sides || 8, steps = opts.steps || 6;
  var pos = [], idx = [], meta = [];
  for(var L = 0; L < limbs.length; L++){
    var lm = limbs[L];
    var d = [lm.to[0] - lm.from[0], lm.to[1] - lm.from[1], lm.to[2] - lm.from[2]];
    var len = Math.hypot(d[0], d[1], d[2]);
    var dir = [d[0] / len, d[1] / len, d[2] / len];
    var rings = [];
    for(var s = 0; s <= steps; s++){
      var t = s / steps;
      var c = [lm.from[0] + d[0] * t, lm.from[1] + d[1] * t, lm.from[2] + d[2] * t];
      rings.push(ring(c, dir, lm.radius, sides, pos));
    }
    for(var s2 = 0; s2 < steps; s2++){
      var a = rings[s2], b = rings[s2 + 1];
      for(var i = 0; i < sides; i++){
        var j = (i + 1) % sides;
        idx.push(a + i, a + j, b + i);
        idx.push(b + i, a + j, b + j);
      }
    }
    meta.push({ limb: L, firstRing: rings[0], lastRing: rings[rings.length - 1],
                length: len, from: lm.from.slice(), to: lm.to.slice(), attachTo: lm.attachTo });
    //Bridge this limb's first ring to its parent's nearest ring, so the surface is one piece.
    if(lm.attachTo >= 0){
      var pm = meta[lm.attachTo];
      //Nearest parent ring to this limb's origin, by centre distance.
      var best = pm.firstRing, bestD = Infinity;
      var pl = limbs[lm.attachTo];
      var pd = [pl.to[0] - pl.from[0], pl.to[1] - pl.from[1], pl.to[2] - pl.from[2]];
      for(var s3 = 0; s3 <= steps; s3++){
        var tt = s3 / steps;
        var pc = [pl.from[0] + pd[0] * tt, pl.from[1] + pd[1] * tt, pl.from[2] + pd[2] * tt];
        var dd = Math.hypot(pc[0] - lm.from[0], pc[1] - lm.from[1], pc[2] - lm.from[2]);
        if(dd < bestD){ bestD = dd; best = pm.firstRing + s3 * sides; }
      }
      for(var i2 = 0; i2 < sides; i2++){
        var j2 = (i2 + 1) % sides;
        idx.push(best + i2, best + j2, rings[0] + i2);
        idx.push(rings[0] + i2, best + j2, rings[0] + j2);
      }
    }
  }
  return { positions: new Float32Array(pos), index: new Uint32Array(idx), meta: meta };
}

module.exports = { build: build };
