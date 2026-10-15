//core/hull-section — the outline of a hull where the water meets it, for the water mask.
//
//A floating boat wants no sea INSIDE it. a-water hides water above a flat mask surface (its
//layer-30 exclusion atlas: everything above the topmost mask surface at that x,z is discarded),
//so the mask a-land builds for a hull is a flat CAP: the hull's outline at the WATERLINE, laid at
//the KEEL. Outline at the waterline because that is where the sea surface crosses the hull; laid
//at the keel because water below the cap would show (troughs, a heeling boat), and the keel is
//as low as the inside of a hull goes.
//
//This file is the pure half: slice the hull's triangles at a height, chain the cut into closed
//loops, keep the biggest, and pull it in by a margin so the cap never reaches past the hull's
//skin (the atlas is ~0.5 m per texel, so a cap flush with the skin bleeds onto the open sea).
//A section that will not chain (an open, non-manifold mesh) falls back to the convex hull of the
//cut — right for every monohull, generous for a catamaran.
//
//Coordinates are the asset's own frame (x,z plan, y up). Pure ES5, no THREE, Node-testable.

ALand.core = ALand.core || {};

(function(){
  var HS = {};

  //Cut every triangle of a flat position list (x,y,z per vertex, three vertices per triangle)
  //with the plane y = h. Returns [x0,z0,x1,z1, …], one segment per triangle that straddles it.
  HS.slice = function(tri, h){
    var out = [];
    for(var t = 0; t + 8 < tri.length; t += 9){
      var pts = [];
      for(var e = 0; e < 3; e++){
        var a = t + e * 3, b = t + ((e + 1) % 3) * 3;
        var ya = tri[a + 1] - h, yb = tri[b + 1] - h;
        if((ya < 0 && yb >= 0) || (ya >= 0 && yb < 0)){
          var k = ya / (ya - yb);
          pts.push(tri[a] + (tri[b] - tri[a]) * k, tri[a + 2] + (tri[b + 2] - tri[a + 2]) * k);
        }
      }
      if(pts.length === 4) out.push(pts[0], pts[1], pts[2], pts[3]);
    }
    return out;
  };

  //Chain segments into closed loops by matching endpoints within eps. Returns [[[x,z],…],…].
  HS.loops = function(seg, eps){
    var q = 1 / (eps || 1e-4), ends = {}, used = new Uint8Array(seg.length / 4), i;
    function key(x, z){ return Math.round(x * q) + ',' + Math.round(z * q); }
    for(i = 0; i < used.length; i++){
      var k0 = key(seg[i * 4], seg[i * 4 + 1]), k1 = key(seg[i * 4 + 2], seg[i * 4 + 3]);
      (ends[k0] = ends[k0] || []).push(i);
      (ends[k1] = ends[k1] || []).push(i);
    }
    var loops = [];
    for(i = 0; i < used.length; i++){
      if(used[i]) continue;
      used[i] = 1;
      var start = key(seg[i * 4], seg[i * 4 + 1]);
      var poly = [[seg[i * 4], seg[i * 4 + 1]]];
      var cx = seg[i * 4 + 2], cz = seg[i * 4 + 3], guard = used.length + 1, closed = false;
      while(guard-- > 0){
        var kc = key(cx, cz);
        if(kc === start){ closed = true; break; }
        poly.push([cx, cz]);
        var next = -1, list = ends[kc] || [];
        for(var j = 0; j < list.length; j++) if(!used[list[j]]){ next = list[j]; break; }
        if(next < 0) break;
        used[next] = 1;
        //Walk on through whichever end of the next segment is not the one we arrived at.
        if(key(seg[next * 4], seg[next * 4 + 1]) === kc){ cx = seg[next * 4 + 2]; cz = seg[next * 4 + 3]; }
        else { cx = seg[next * 4]; cz = seg[next * 4 + 1]; }
      }
      if(closed && poly.length >= 3) loops.push(poly);
    }
    return loops;
  };

  //Signed area (positive = counter-clockwise in x,z).
  HS.area = function(p){
    var a = 0;
    for(var i = 0, n = p.length; i < n; i++){
      var j = (i + 1) % n;
      a += p[i][0] * p[j][1] - p[j][0] * p[i][1];
    }
    return a / 2;
  };

  //Convex hull (monotone chain), counter-clockwise.
  HS.convexHull = function(points){
    var p = points.slice().sort(function(a, b){ return a[0] - b[0] || a[1] - b[1]; });
    if(p.length < 3) return p;
    function cross(o, a, b){ return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
    var lo = [], hi = [], i;
    for(i = 0; i < p.length; i++){
      while(lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p[i]) <= 0) lo.pop();
      lo.push(p[i]);
    }
    for(i = p.length - 1; i >= 0; i--){
      while(hi.length >= 2 && cross(hi[hi.length - 2], hi[hi.length - 1], p[i]) <= 0) hi.pop();
      hi.push(p[i]);
    }
    lo.pop(); hi.pop();
    return lo.concat(hi);
  };

  //Drop near-duplicate and collinear vertices (a finely tessellated hull cuts into hundreds of
  //tiny segments; the cap needs its corners, not every one of them).
  HS.simplify = function(p, eps){
    var out = [], n = p.length, e = eps || 1e-3;
    for(var i = 0; i < n; i++){
      var a = out.length ? out[out.length - 1] : p[(i + n - 1) % n], b = p[i], c = p[(i + 1) % n];
      var cr = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      var len = Math.hypot(c[0] - a[0], c[1] - a[1]) || 1;
      if(Math.abs(cr) / len < e) continue;           //on the line a→c: not a corner
      out.push(b);
    }
    return out.length >= 3 ? out : p;
  };

  //Pull a counter-clockwise polygon IN by d along each corner's bisector (mitre capped at 3d).
  HS.inset = function(p, d){
    var n = p.length, out = [];
    for(var i = 0; i < n; i++){
      var a = p[(i + n - 1) % n], b = p[i], c = p[(i + 1) % n];
      var e1x = b[0] - a[0], e1z = b[1] - a[1], l1 = Math.hypot(e1x, e1z) || 1;
      var e2x = c[0] - b[0], e2z = c[1] - b[1], l2 = Math.hypot(e2x, e2z) || 1;
      //Inward normals of a CCW polygon: the edge direction turned left.
      var n1x = -e1z / l1, n1z = e1x / l1, n2x = -e2z / l2, n2z = e2x / l2;
      var bx = n1x + n2x, bz = n1z + n2z, bl = Math.hypot(bx, bz);
      if(bl < 1e-9){ bx = n1x; bz = n1z; bl = 1; }
      bx /= bl; bz /= bl;
      var cosHalf = bx * n1x + bz * n1z;
      var m = Math.min(3 * d, d / Math.max(cosHalf, 1e-3));
      out.push([b[0] + bx * m, b[1] + bz * m]);
    }
    return out;
  };

  //The cap outline: the biggest closed loop of the cut at height h, counter-clockwise,
  //simplified and pulled in by marginM. Null when the hull does not reach h at all.
  HS.outline = function(tri, h, marginM, eps){
    var seg = HS.slice(tri, h);
    if(seg.length < 12) return null;
    var best = null, bestA = 0, loops = HS.loops(seg, eps);
    for(var i = 0; i < loops.length; i++){
      var a = Math.abs(HS.area(loops[i]));
      if(a > bestA){ bestA = a; best = loops[i]; }
    }
    var pts = [];
    for(i = 0; i < seg.length; i += 2) pts.push([seg[i], seg[i + 1]]);
    var hull = HS.convexHull(pts);
    //A loop much smaller than the cut's hull is an inner skin or a fitting, not the hull: a
    //mesh that did not chain cleanly. The convex hull is then the honest answer.
    if(!best || bestA < 0.5 * Math.abs(HS.area(hull))) best = hull;
    if(HS.area(best) < 0) best = best.slice().reverse();
    best = HS.simplify(best, (eps || 1e-4) * 10);
    return marginM > 0 ? HS.inset(best, marginM) : best;
  };

  ALand.core.hullSection = HS;
})();
