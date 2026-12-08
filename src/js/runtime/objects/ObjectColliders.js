//ObjectColliders — the rocks and trees you can no longer walk through.
//
//Until 2026-10-14 NOTHING collided with a placed object. Both controllers (the editor's walk
//capsule and Liam) only stopped at a step-up too tall to climb, and getGroundAt answers the
//terrain under a rock that is out of step-up reach — so you walked straight through it. The
//navmesh's BLOCKED cells could not help either: cells are metres wide (a trunk never covers a
//cell centre), foliage is left out of them on purpose, and they only exist after a bake.
//
//So objects get a COLLISION PROXY each, answered by a query (this file) that a controller
//calls after it moves: "here is a body of radius r at (x,z) — push it out of anything solid".
//a-land answers, the avatar moves (contract §8); nothing here owns a body.
//
//THE PROXY, per asset (one rule — colliderKindOf — so the inspector and the runtime agree):
//  box   — the asset's bounding box, shrunk a little in plan (BOX_SHRINK) so a rounded boulder
//          does not feel padded. Rocks, walls, crates, anything that does not sway.
//  trunk — a vertical cylinder. Trees: a box round a whole canopy would wall off the forest,
//          so the radius is MEASURED from the vertices in a band just above the base (the
//          trunk), or taken from config.colliderRadiusM. Anything foliage (it sways) is a trunk.
//  none  — config.collider 'none', anything shorter than MIN_HEIGHT_M (flowers), or — on Auto —
//          something that sways but has no distinct trunk (grass, bushes: TRUNK_MAX_RATIO).
//
//THE TRANSFORM IS THE INSTANCER'S OWN. Each proxy is placed with the instance's cached matrix
//(ObjectInstancer entry.xf — ground drop, yaw, scale, sink and all), so the proxy is exactly
//where the drawn object is. Instances the instancer has not grounded yet have no matrix and no
//proxy; they are not drawn either. Tilt is ignored (proxies stand upright).
//
//VERTICAL: a proxy whose top is within stepUpM of your feet is something you step onto (that is
//getGroundAt's business, through walkable surfaces); one whose bottom is above your head is
//something you walk under. Only the rest pushes.
//
//Pure apart from reading entry.protos geometry (position attribute + the proto's .cl matrix),
//so the shape measuring and the push-out are Node-testable.

ALand.runtime.ObjectColliders = (function(){
  var MIN_HEIGHT_M = 0.5;    //shorter than this is undergrowth: brush through it
  var BOX_SHRINK = 0.85;     //plan-view shrink of a box proxy (rounded rocks, overhanging rims)
  var BAND_LO_M = 0.2;       //trunk band: metres above the base…
  var BAND_HI_M = 1.2;       //…to here (capped at 40% of the height for shrubs)
  var TRUNK_PCT = 0.8;       //trunk radius = this percentile of band distances from its centre
  var TRUNK_MAX_RATIO = 0.4; //Auto: a "trunk" wider than this × the plan half-width is no trunk
                             //at all — grass, bushes. Measured 2026-10-15: trees 0.10–0.12,
                             //grass tufts 0.71–1.05. Those are brushed through, not walled off.
  var CELL_M = 8;            //spatial hash cell
  var MAX_VERTS = 200000;    //measuring stride cap for very dense meshes
  var ITER = 4;              //push-out passes (two proxies pressing from both sides)

  //The asset's collides rule (ObjectLibrary.collidesOf), or the config's own when the library
  //is not loaded (Node checks).
  function ruleOf(asset, cfg){
    var OL = ALand.runtime.ObjectLibrary;
    if(OL && OL.collidesOf) return OL.collidesOf(asset, cfg);
    var c = cfg || (asset && asset.config) || {};
    if(c.collides === 'solid' || c.collides === 'phantom' || c.collides === 'auto') return c.collides;
    return c.collider === 'none' ? 'phantom' : 'auto';
  }

  //What collides, for one asset. `heightM` is its height at import scale (metres); `rule` its
  //collides rule — 'phantom' never collides, 'solid' always does (even undergrowth).
  function colliderKindOf(cfg, heightM, rule){
    var c = cfg || {};
    rule = rule || ruleOf(null, c);
    if(rule === 'phantom') return 'none';
    if(rule !== 'solid' && !(heightM >= MIN_HEIGHT_M)) return 'none';
    if(c.collider === 'trunk' || c.collider === 'capsule') return 'trunk';
    if(c.collider === 'parts' && partsOf(c)) return 'box';   //primitives placed on the Collision tab
    var OL = ALand.runtime.ObjectLibrary;
    var foliage = OL && OL.occlusionOf ? OL.occlusionOf(c) === 'foliage' : !!(c.wind || c.current);
    return foliage ? 'trunk' : 'box';
  }

  //PRIMITIVES (the Collision tab's list) — config.collider 'parts' + config.colliderParts:
  //  [{ type:   'box' | 'plane' | 'cylinder' | 'sphere' | 'capsule' | 'hull' | 'deck' | 'mesh',
  //     offset: [x, y, z]   part centre minus the model's bounds centre, METRES at import scale,
  //                         in the up-axis-corrected frame (the buoyancy box's convention)
  //     rot:    [x, y, z]   degrees, Euler XYZ (three's default order)
  //     size:   [x, y, z]   metres. box: full extents · plane: width, –, depth (always PLANE_M
  //                         thick, so it collides from both sides) · cylinder / capsule: diameter,
  //                         height, diameter · sphere: diameter
  //     points: [x,y,z,…]   hull: its points · deck: its CONTROL POINTS in order along the span ·
  //                         mesh: its vertices; metres, around the part centre, unrotated
  //     tris:   [a,b,c,…]   mesh only: its triangles, as indexes into points (a vertex is 3 numbers)
  //     segments: n         deck only: how many boxes the curve is cut into (default DECK_SEGS) }]
  //A DECK (a bridge's walking surface, arched or not) is a smooth curve (centripetal Catmull-Rom)
  //through its control points, collided as a chain of thin boxes whose TOP faces lie on the curve:
  //size = [width, thickness, width]. It resolves to ONE part (indexes match the stored list, for the
  //Collision tab's selection) carrying `segs` (its boxes, describe frame) and `ctrl` (its control
  //points, part-local, model units); flatParts() swaps it for its boxes where only boxes will do.
  //partsOf → that list resolved into the describe frame (model units = metres ÷ scale), given
  //the bounds centre `bc`: { type, c, q:[x,y,z,w], h:[hx,hy,hz] (the part's own half-extents),
  //r, hh (cylinder/capsule half-height of the straight bit), pts (hull/mesh, describe frame),
  //tris (mesh) }. A MESH collides as its triangles (a Rapier trimesh: a surface, hollow like the
  //exact-mesh kind) - Generate → Branches makes one out of a tree's own bark, simplified.
  //Without `bc` it only validates (returns the raw list or null).
  var PLANE_M = 0.06;
  var PART_TYPES = ['box', 'plane', 'cylinder', 'sphere', 'capsule', 'hull', 'deck', 'mesh'];
  var DECK_SEGS = 24, DECK_MAX_SEGS = 96;
  function eulerQuat(r){
    var x = (+r[0] || 0) * Math.PI / 360, y = (+r[1] || 0) * Math.PI / 360, z = (+r[2] || 0) * Math.PI / 360;
    var c1 = Math.cos(x), c2 = Math.cos(y), c3 = Math.cos(z), s1 = Math.sin(x), s2 = Math.sin(y), s3 = Math.sin(z);
    return [s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 + s1 * s2 * c3, c1 * c2 * c3 - s1 * s2 * s3];
  }
  function qRotate(q, v){
    var x = v[0], y = v[1], z = v[2], qx = q[0], qy = q[1], qz = q[2], qw = q[3];
    var ix = qw * x + qy * z - qz * y, iy = qw * y + qz * x - qx * z, iz = qw * z + qx * y - qy * x, iw = -qx * x - qy * y - qz * z;
    return [ix * qw + iw * -qx + iy * -qz - iz * -qy, iy * qw + iw * -qy + iz * -qx - ix * -qz, iz * qw + iw * -qz + ix * -qy - iy * -qx];
  }
  //`carry` (default 1): the stored metres were authored at another import scale, and ride along with
  //the model by this factor (partsCarry).
  function partsOf(cfg, bc, bs, carry){
    var list = cfg && cfg.collider === 'parts' && cfg.colliderParts;
    if(!list || !list.length) return null;
    list = list.filter(function(p){ return p && PART_TYPES.indexOf(p.type) >= 0 && (p.type !== 'hull' || (p.points && p.points.length >= 12))
                                           && (p.type !== 'deck' || (p.points && p.points.length >= 6))
                                           && (p.type !== 'mesh' || (p.points && p.points.length >= 9 && p.tris && p.tris.length >= 3)); });
    if(!list.length) return null;
    if(!bc) return list;
    bs = (bs || 1) / (carry > 0 ? carry : 1);         //metres x carry / bs, folded into one divisor
    return list.map(function(p){
      var o = p.offset || [0, 0, 0], sz = p.size || [1, 1, 1];
      var d = function(i){ return Math.max(0.01 / (carry > 0 ? carry : 1), +sz[i] || 0.01) / bs; };
      var out = { type: p.type, c: [bc[0] + (+o[0] || 0) / bs, bc[1] + (+o[1] || 0) / bs, bc[2] + (+o[2] || 0) / bs],
                  q: eulerQuat(p.rot || [0, 0, 0]) };
      if(p.type === 'box') out.h = [d(0) / 2, d(1) / 2, d(2) / 2];
      else if(p.type === 'plane') out.h = [d(0) / 2, PLANE_M / (bs * (carry > 0 ? carry : 1)) / 2, d(2) / 2];   //a fixed thickness, never carried
      else if(p.type === 'sphere'){ out.r = d(0) / 2; out.h = [out.r, out.r, out.r]; }
      else if(p.type === 'cylinder'){ out.r = d(0) / 2; out.hh = d(1) / 2; out.h = [out.r, out.hh, out.r]; }
      else if(p.type === 'capsule'){ out.r = d(0) / 2; out.hh = Math.max(0, d(1) / 2 - out.r); out.h = [out.r, out.hh + out.r, out.r]; }
      else if(p.type === 'deck'){
        var ctrl = [];
        for(var ci = 0; ci + 2 < p.points.length; ci += 3) ctrl.push([p.points[ci] / bs, p.points[ci + 1] / bs, p.points[ci + 2] / bs]);
        var dk = deckBoxes(ctrl, d(0), d(1), p.segments);
        out.ctrl = ctrl;
        out.width = d(0); out.thick = d(1);
        out.segs = dk.boxes.map(function(b){
          var wc = qRotate(out.q, b.c);
          return { type: 'box', c: [out.c[0] + wc[0], out.c[1] + wc[1], out.c[2] + wc[2]], q: qMul(out.q, b.q), h: b.h };
        });
        out.curve = dk.curve;                     //sampled curve, part-local (the preview draws it)
        out.h = dk.h;
      }
      else {
        var pts = new Float32Array(p.points.length), mx = [0, 0, 0];
        for(var i = 0; i + 2 < p.points.length; i += 3){
          var v = qRotate(out.q, [p.points[i] / bs, p.points[i + 1] / bs, p.points[i + 2] / bs]);
          pts[i] = v[0] + out.c[0]; pts[i + 1] = v[1] + out.c[1]; pts[i + 2] = v[2] + out.c[2];
          for(var k = 0; k < 3; k++) mx[k] = Math.max(mx[k], Math.abs(p.points[i + k] / bs));
        }
        out.pts = pts; out.h = mx;
        if(p.type === 'mesh'){                    //triangles naming a vertex that is not there are dropped
          var nv = pts.length / 3, tl = [];
          for(var ti = 0; ti + 2 < p.tris.length; ti += 3){
            var a = p.tris[ti] | 0, b = p.tris[ti + 1] | 0, c = p.tris[ti + 2] | 0;
            if(a >= 0 && b >= 0 && c >= 0 && a < nv && b < nv && c < nv) tl.push(a, b, c);
          }
          out.tris = Uint32Array.from(tl);
        }
      }
      return out;
    });
  }
  //Hamilton product a·b of [x, y, z, w] quaternions.
  function qMul(a, b){
    return [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
            a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
  }
  //Unit quaternion of the rotation whose columns are the orthonormal axes x, y, z.
  function basisQuat(x, y, z){
    var m00 = x[0], m10 = x[1], m20 = x[2], m01 = y[0], m11 = y[1], m21 = y[2], m02 = z[0], m12 = z[1], m22 = z[2];
    var tr = m00 + m11 + m22, s;
    if(tr > 0){ s = 0.5 / Math.sqrt(tr + 1); return [(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s]; }
    if(m00 > m11 && m00 > m22){ s = 2 * Math.sqrt(1 + m00 - m11 - m22); return [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]; }
    if(m11 > m22){ s = 2 * Math.sqrt(1 + m11 - m00 - m22); return [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]; }
    s = 2 * Math.sqrt(1 + m22 - m00 - m11); return [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
  }
  //A centripetal Catmull-Rom curve through `pts` ([[x,y,z],…], ≥ 2), sampled into `n` spans
  //(n + 1 points). Centripetal (α = ½) never loops or overshoots between close control points.
  function catmullRom(pts, n){
    var P = pts.length, out = [];
    if(P === 2){ for(var s0 = 0; s0 <= n; s0++){ var f = s0 / n; out.push([0, 1, 2].map(function(k){ return pts[0][k] + (pts[1][k] - pts[0][k]) * f; })); } return out; }
    var ext = function(a, b){ return [2 * a[0] - b[0], 2 * a[1] - b[1], 2 * a[2] - b[2]]; };
    var Q = [ext(pts[0], pts[1])].concat(pts, [ext(pts[P - 1], pts[P - 2])]);
    var td = function(a, b){ return Math.pow(Math.max(1e-9, Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])), 0.5); };
    //the samples shared out over the spans by their length, at least one each
    var lens = [], tot = 0, i;
    for(i = 0; i < P - 1; i++){ var L = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1], pts[i + 1][2] - pts[i][2]); lens.push(L); tot += L; }
    out.push(pts[0].slice());
    for(i = 0; i < P - 1; i++){
      var p0 = Q[i], p1 = Q[i + 1], p2 = Q[i + 2], p3 = Q[i + 3];
      var t0 = 0, t1 = t0 + td(p0, p1), t2 = t1 + td(p1, p2), t3 = t2 + td(p2, p3);
      var m = Math.max(1, Math.round(n * (tot > 0 ? lens[i] / tot : 1 / (P - 1))));
      for(var j = 1; j <= m; j++){
        var t = t1 + (t2 - t1) * j / m, v = [];
        for(var k = 0; k < 3; k++){
          var A1 = (t1 - t) / (t1 - t0) * p0[k] + (t - t0) / (t1 - t0) * p1[k];
          var A2 = (t2 - t) / (t2 - t1) * p1[k] + (t - t1) / (t2 - t1) * p2[k];
          var A3 = (t3 - t) / (t3 - t2) * p2[k] + (t - t2) / (t3 - t2) * p3[k];
          var B1 = (t2 - t) / (t2 - t0) * A1 + (t - t0) / (t2 - t0) * A2;
          var B2 = (t3 - t) / (t3 - t1) * A2 + (t - t1) / (t3 - t1) * A3;
          v.push((t2 - t) / (t2 - t1) * B1 + (t - t1) / (t2 - t1) * B2);
        }
        out.push(v);
      }
    }
    return out;
  }
  //A deck's boxes in its own frame: each joins two neighbouring curve samples, its TOP face on the
  //chord (so the collision top is the deck surface), `width` across it (horizontal, square to the
  //chord), `thick` below. Each is lengthened by a little overlap so a bend leaves no slot to catch a
  //foot. Returns { boxes:[{c, q, h}], curve:[[x,y,z]…], h: half-extents round them all }.
  function deckBoxes(ctrl, width, thick, segs){
    var n = Math.max(1, Math.min(DECK_MAX_SEGS, Math.round(+segs || DECK_SEGS)));
    var curve = catmullRom(ctrl, Math.max(n, ctrl.length - 1)), boxes = [], mx = [0, 0, 0];
    var lap = Math.min(thick, width) * 0.25;
    for(var i = 0; i + 1 < curve.length; i++){
      var a = curve[i], b = curve[i + 1], dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2], L = Math.hypot(dx, dy, dz);
      if(!(L > 1e-6)) continue;
      var x = [dx / L, dy / L, dz / L];
      //across = x × up, horizontal; a vertical chord (a cliff of a deck) borrows the span's own direction
      var z = [-x[2], 0, x[0]], zl = Math.hypot(z[0], z[2]);
      if(zl < 1e-4){ var s = [ctrl[ctrl.length - 1][0] - ctrl[0][0], 0, ctrl[ctrl.length - 1][2] - ctrl[0][2]], sl = Math.hypot(s[0], s[2]) || 1; z = [-s[2] / sl, 0, s[0] / sl]; zl = 1; }
      z = [z[0] / zl, 0, z[2] / zl];
      var y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];   //z × x: up-ish
      var c = [(a[0] + b[0]) / 2 - y[0] * thick / 2, (a[1] + b[1]) / 2 - y[1] * thick / 2, (a[2] + b[2]) / 2 - y[2] * thick / 2];
      var h = [L / 2 + lap, thick / 2, width / 2];
      boxes.push({ c: c, q: basisQuat(x, y, z), h: h });
      for(var sx = -1; sx <= 1; sx += 2) for(var sy = -1; sy <= 1; sy += 2) for(var sz = -1; sz <= 1; sz += 2)
        for(var k = 0; k < 3; k++) mx[k] = Math.max(mx[k], Math.abs(c[k] + sx * h[0] * x[k] + sy * h[1] * y[k] + sz * h[2] * z[k]));
    }
    return { boxes: boxes, curve: curve, h: mx };
  }
  //Resolved parts with every deck swapped for its boxes (consumers that only know single shapes).
  function flatParts(parts){
    if(!parts) return parts;
    var out = [];
    for(var i = 0; i < parts.length; i++){
      if(parts[i].segs) Array.prototype.push.apply(out, parts[i].segs); else out.push(parts[i]);
    }
    return out;
  }
  //PRIMITIVES AUTHORED AT ANOTHER IMPORT SCALE (David, 2026-11-27: an invisible wall 110 m from a
  //1.7 m bone - ALand.debug.instance showed obj-93's collider as a 180 x 257 x 266 m box). The parts
  //are METRES at import scale, but nothing said WHICH import scale: fitted to a model that imported
  //huge (centimetres read as metres) and then scaled down to fit, they stayed the huge size. The
  //buoyancy box solved this long ago (buoyancy.scale: "carry the box along with the model"); the
  //parts now record config.colliderPartsScale when the editor writes them, and ride along by
  //scale / colliderPartsScale. A list written before that (no colliderPartsScale) is judged by size:
  //where it fits the model at scale 1 far better (PARTS_LEGACY_K) than at the scale it has now, it
  //was authored at 1. Returns the factor (1 = as stored).
  var PARTS_LEGACY_K = 8;
  function partsCarry(cfg, bs, modelSpan){
    bs = bs || 1;
    var at = cfg && +cfg.colliderPartsScale;
    if(at > 0 && isFinite(at)) return bs / at;
    if(bs === 1 || !(modelSpan > 0)) return 1;
    var raw = partsOf(cfg, [0, 0, 0], 1);
    if(!raw) return 1;
    var b = partsBounds(raw), span = Math.max(b[3] - b[0], b[4] - b[1], b[5] - b[2]);
    if(!(span > 0)) return 1;
    var off1 = Math.abs(Math.log(span / modelSpan)), offS = Math.abs(Math.log(span / (modelSpan * bs)));
    return off1 + Math.log(PARTS_LEGACY_K) < offS ? bs : 1;
  }
  //A stored list carried by `k` (the editor rewrites it at the current scale before it edits one part).
  function carryParts(list, k){
    if(!list || !(k > 0) || k === 1) return list;
    var m = function(a){ return a ? a.map(function(v){ return +(+v * k).toFixed(4); }) : a; };
    return list.map(function(p){
      var q = Object.assign({}, p);
      if(p.offset) q.offset = m(p.offset);
      if(p.size) q.size = m(p.size);
      if(p.points) q.points = m(p.points);
      return q;
    });
  }
  //Axis-aligned bounds of resolved parts: [minX, minY, minZ, maxX, maxY, maxZ].
  function partsBounds(parts){
    var b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    flatParts(parts).forEach(function(p){
      if(p.pts){ for(var i = 0; i < p.pts.length; i += 3) for(var k = 0; k < 3; k++){ b[k] = Math.min(b[k], p.pts[i + k]); b[k + 3] = Math.max(b[k + 3], p.pts[i + k]); } return; }
      for(var sx = -1; sx <= 1; sx += 2) for(var sy = -1; sy <= 1; sy += 2) for(var sz = -1; sz <= 1; sz += 2){
        var v = qRotate(p.q, [sx * p.h[0], sy * p.h[1], sz * p.h[2]]);
        for(var k2 = 0; k2 < 3; k2++){ b[k2] = Math.min(b[k2], p.c[k2] + v[k2]); b[k2 + 3] = Math.max(b[k2 + 3], p.c[k2] + v[k2]); }
      }
    });
    return b;
  }
  //Cache-signature part for the primitives.
  //A long array (a mesh part's points and triangles: thousands of numbers, and this runs on every
  //physics query) goes in as its length and a position-weighted sum, not the whole of it.
  function _sigArr(k, v){
    if(!Array.isArray(v) || v.length <= 64 || typeof v[0] !== 'number') return v;
    var s = 0;
    for(var i = 0; i < v.length; i++) s = (s + (+v[i] || 0) * (i % 997 + 1)) % 1e9;
    return '#' + v.length + ':' + s.toFixed(4);
  }
  function partsSig(cfg){ var l = partsOf(cfg); return l ? JSON.stringify(l, _sigArr) + '@' + (cfg.colliderPartsScale || '') : ''; }

  //SEE-THROUGH FACES ARE NOT SOLID. A face drawn with an alpha-cut or alpha-blended texture (a
  //grass card, a leaf, a chain-link fence, a decal) is mostly air: its triangle is not where the
  //object is. Measured or hulled with the rest, a clump of tall grass became a dome you walked
  //into and sat on top of, and a tree whose leaves were not flagged foliage a cone round its
  //canopy (2026-11-08). Plain transparency without a texture (glass) still counts as solid, and
  //so does everything on an asset whose rule is Solid.
  function seeThrough(m){
    if(!m) return false;
    if(m.visible === false || m.opacity === 0) return true;
    if((m.userData && m.userData._alandCutout) || m.alphaTest > 0) return true;
    return !!(m.transparent && (m.alphaMap || m.map));
  }
  //Which vertices of one proto belong to a solid face: null = all of them (nothing see-through,
  //or no material to tell by), else a Uint8Array mask (1 = keep; all zero = nothing solid).
  function solidMask(proto){
    var mat = proto && proto.material, g = proto && proto.geometry;
    if(!mat || !g || !g.attributes || !g.attributes.position) return null;
    var mats = Array.isArray(mat) ? mat : [mat], i, any = false, all = true;
    for(i = 0; i < mats.length; i++){ if(seeThrough(mats[i])) any = true; else all = false; }
    if(!any) return null;
    var n = g.attributes.position.count, keep = new Uint8Array(n);
    if(all) return keep;
    //Mixed: keep the vertices of faces whose group's material is solid.
    var ix = g.index, groups = g.groups && g.groups.length ? g.groups : [{ start: 0, count: ix ? ix.count : n, materialIndex: 0 }];
    for(var k = 0; k < groups.length; k++){
      var gr = groups[k], m = Array.isArray(mat) ? mat[gr.materialIndex] : mat;
      if(seeThrough(m)) continue;
      var end = Math.min(gr.start + gr.count, ix ? ix.count : n);
      for(i = gr.start; i < end; i++) keep[ix ? (ix.getX ? ix.getX(i) : ix.array[i]) : i] = 1;
    }
    return keep;
  }
  //What the solid/see-through split of an asset's meshes depends on, for the caches: which of its
  //materials are see-through NOW. A material can turn cutout after the proxy was first measured
  //(its texture decoded, an alpha set by hand in the Materials tab) - without this the old solid
  //hull stayed cached.
  function seeThroughSig(protos){
    var s = '';
    for(var k = 0; k < (protos || []).length; k++){
      var m = protos[k].material, mats = Array.isArray(m) ? m : [m];
      for(var i = 0; i < mats.length; i++) s += seeThrough(mats[i]) ? '1' : '0';
      s += '.';
    }
    return s;
  }

  //THE SHELL: an asset's SOLID SURFACE as many small convex pieces instead of one hull (2026-11-09).
  //One convex hull per mesh part filled every concavity with air that collided: a tree with an
  //opaque canopy became a cone from its foot to its crown (you met it a metre from the trunk), a
  //hut's doorway and inside were solid, an L-wall's inner corner, an arch's opening. So the solid
  //triangles (see-through faces left out) are sampled at about a quarter of a tile apart, the
  //samples cut into vertical SLABS and plan TILES (sized to the asset, SHELL_* below), and each
  //tile's samples are one small hull, every tile reaching SHELL_OVERLAP into its neighbours so no
  //seam is left for a foot or a ray to fall through. Air with no surface in it - a doorway, the
  //inside of a hut, the space under a canopy - gets no piece at all. A shell of a closed solid is
  //hollow, which a body never notices: it cannot get in. Returns [Float32Array points] in the
  //instancer's local frame (model units), or null where there is nothing to shell (no triangles -
  //a point cloud - or too few pieces to be worth it: the caller keeps its single hull then).
  var SHELL_TILES = 8;          //plan tiles across the asset's larger plan extent...
  var SHELL_SLABS = 5;          //...slabs up its height...
  var SHELL_MIN_M = 0.6, SHELL_MAX_M = 2.5;   //...each between these sizes (metres)
  var SHELL_OVERLAP = 0.15;     //a tile's piece reaches this share of a tile into its neighbours
  var SHELL_MAX_PIECES = 400;   //more than this and the tiles grow (a big building); pieces are made only for
                                //instances a body is near (ObjectPhysics), and coarse tiles mix a roof's underside
                                //with a doorway's wall ends into one hull that reaches into the doorway
  var SHELL_MAX_SAMPLES = 80000;
  function shellParts(protos, baseScale, everything){
    var bs = baseScale || 1, tris = [], k, i;
    var minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for(k = 0; k < (protos || []).length; k++){
      var g = protos[k].geometry, pos = g && g.attributes && g.attributes.position;
      if(!pos) continue;
      var ix = g.index, nIdx = ix ? ix.count : pos.count;
      if(!ix && pos.count % 3) continue;                       //a point cloud: no triangles to shell
      var keep = everything ? null : solidMask(protos[k]), el = protos[k].cl && protos[k].cl.elements;
      var P = new Float64Array(pos.count * 3);
      for(i = 0; i < pos.count; i++){
        var vx = pos.getX ? pos.getX(i) : pos.array[i * 3], vy = pos.getY ? pos.getY(i) : pos.array[i * 3 + 1], vz = pos.getZ ? pos.getZ(i) : pos.array[i * 3 + 2];
        if(el){ P[i * 3] = el[0] * vx + el[4] * vy + el[8] * vz + el[12]; P[i * 3 + 1] = el[1] * vx + el[5] * vy + el[9] * vz + el[13]; P[i * 3 + 2] = el[2] * vx + el[6] * vy + el[10] * vz + el[14]; }
        else { P[i * 3] = vx; P[i * 3 + 1] = vy; P[i * 3 + 2] = vz; }
      }
      for(i = 0; i + 2 < nIdx; i += 3){
        var a = ix ? (ix.getX ? ix.getX(i) : ix.array[i]) : i, b = ix ? (ix.getX ? ix.getX(i + 1) : ix.array[i + 1]) : i + 1, c = ix ? (ix.getX ? ix.getX(i + 2) : ix.array[i + 2]) : i + 2;
        if(keep && !(keep[a] && keep[b] && keep[c])) continue;
        tris.push(P, a * 3, b * 3, c * 3);
        for(var q = 0; q < 3; q++){
          var o = (q === 0 ? a : q === 1 ? b : c) * 3;
          if(P[o] < minX) minX = P[o]; if(P[o] > maxX) maxX = P[o];
          if(P[o + 1] < minY) minY = P[o + 1]; if(P[o + 1] > maxY) maxY = P[o + 1];
          if(P[o + 2] < minZ) minZ = P[o + 2]; if(P[o + 2] > maxZ) maxZ = P[o + 2];
        }
      }
    }
    if(!tris.length) return null;
    var plan = Math.max(maxX - minX, maxZ - minZ), high = maxY - minY;
    var clamp = function(v, lo, hi){ return Math.max(lo, Math.min(hi, v)); };
    var tile = clamp(plan * bs / SHELL_TILES, SHELL_MIN_M, SHELL_MAX_M) / bs, slab = clamp(high * bs / SHELL_SLABS, SHELL_MIN_M, SHELL_MAX_M) / bs;
    //small enough to be one tile and one slab: nothing to gain over the single hull
    if(plan <= tile * 1.5 && high <= slab * 1.5) return null;
    for(var attempt = 0; attempt < 5; attempt++){
      var cells = {}, count = 0, spacing = Math.min(tile, slab) / 4, area = 0;
      for(i = 0; i < tris.length; i += 4){
        var T = tris[i], A = tris[i + 1], B = tris[i + 2], C = tris[i + 3];
        var ux = T[B] - T[A], uy = T[B + 1] - T[A + 1], uz = T[B + 2] - T[A + 2], wx = T[C] - T[A], wy = T[C + 1] - T[A + 1], wz = T[C + 2] - T[A + 2];
        area += 0.5 * Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx);
      }
      if(area / (spacing * spacing) * 2 > SHELL_MAX_SAMPLES) spacing = Math.sqrt(area * 2 / SHELL_MAX_SAMPLES);
      var ov = SHELL_OVERLAP;
      var put = function(x, y, z){
        var fx = (x - minX) / tile, fy = (y - minY) / slab, fz = (z - minZ) / tile;
        var ax = Math.floor(fx), ay = Math.floor(fy), az = Math.floor(fz);
        //the tile it is in, and the neighbours it lies within SHELL_OVERLAP of
        var xs = [ax], ys = [ay], zs = [az];
        if(fx - ax < ov) xs.push(ax - 1); else if(ax + 1 - fx < ov) xs.push(ax + 1);
        if(fy - ay < ov) ys.push(ay - 1); else if(ay + 1 - fy < ov) ys.push(ay + 1);
        if(fz - az < ov) zs.push(az - 1); else if(az + 1 - fz < ov) zs.push(az + 1);
        for(var p1 = 0; p1 < xs.length; p1++) for(var p2 = 0; p2 < ys.length; p2++) for(var p3 = 0; p3 < zs.length; p3++){
          var key = xs[p1] + ',' + ys[p2] + ',' + zs[p3], L = cells[key];
          if(!L){ L = cells[key] = []; count++; }
          L.push(x, y, z);
        }
      };
      for(i = 0; i < tris.length && count <= SHELL_MAX_PIECES * 2; i += 4){
        var T2 = tris[i], a2 = tris[i + 1], b2 = tris[i + 2], c2 = tris[i + 3];
        var e = Math.max(Math.hypot(T2[b2] - T2[a2], T2[b2 + 1] - T2[a2 + 1], T2[b2 + 2] - T2[a2 + 2]),
                         Math.hypot(T2[c2] - T2[a2], T2[c2 + 1] - T2[a2 + 1], T2[c2 + 2] - T2[a2 + 2]),
                         Math.hypot(T2[c2] - T2[b2], T2[c2 + 1] - T2[b2 + 1], T2[c2 + 2] - T2[b2 + 2]));
        var nS = Math.max(1, Math.ceil(e / spacing));
        for(var s1 = 0; s1 <= nS; s1++){
          for(var s2 = 0; s1 + s2 <= nS; s2++){
            var u = s1 / nS, v = s2 / nS;
            put(T2[a2] + (T2[b2] - T2[a2]) * u + (T2[c2] - T2[a2]) * v,
                T2[a2 + 1] + (T2[b2 + 1] - T2[a2 + 1]) * u + (T2[c2 + 1] - T2[a2 + 1]) * v,
                T2[a2 + 2] + (T2[b2 + 2] - T2[a2 + 2]) * u + (T2[c2 + 2] - T2[a2 + 2]) * v);
          }
        }
      }
      if(count <= SHELL_MAX_PIECES){
        var out = [];
        for(var key2 in cells) if(cells.hasOwnProperty(key2)) out.push(Float32Array.from(cells[key2]));
        //the tile it settled on, in metres at the asset's own scale: an instance placed larger
        //stretches every piece with it (ObjectPhysics trades the shell for the exact mesh then)
        out.tileM = Math.max(tile, slab) * bs;
        return out.length > 1 ? out : null;
      }
      tile *= 1.4; slab *= 1.4;
    }
    return null;                                               //too big to shell finely: keep the single hull
  }

  //THE NAVMESH BLOCKER for an asset, from the same proxy (the bake used the asset's whole bounding
  //box: a tree whose leaves were not flagged foliage walled off its canopy's footprint, a clump of
  //grass a whole navmesh cell). null = blocks nothing (grass, see-through, too short). Else
  //{ dx, dz } the footprint centre's offset from the instance origin, already yawed, and { sx, sz }
  //its plan size, metres. `shape` from measure / measureAsset (model units), `baseScale` the
  //asset's config.scale, `sA` the instance's [sx, sy, sz] multipliers, `yaw` its rotationY. The
  //instancer's M = T · Ry(yaw) · S: scale first, then yaw.
  function footprint(shape, baseScale, sA, yaw){
    if(!shape || shape.kind === 'none') return null;
    var bs = baseScale || 1, kx = bs * ((sA && sA[0]) || 1), kz = bs * ((sA && sA[2]) || 1);
    var lx = shape.cx * kx, lz = shape.cz * kz, sx, sz;
    if(shape.kind === 'trunk'){ sx = 2 * shape.r * Math.sqrt(kx * kz); sz = sx; }
    else { sx = 2 * (shape.hx != null ? shape.hx : (shape.maxX - shape.minX) / 2) * kx; sz = 2 * (shape.hz != null ? shape.hz : (shape.maxZ - shape.minZ) / 2) * kz; }
    var c = Math.cos(yaw || 0), s = Math.sin(yaw || 0);
    return { dx: lx * c + lz * s, dz: -lx * s + lz * c, sx: sx, sz: sz };
  }

  //THE NAVMESH BLOCKERS, one per collision piece: an asset given pieces on the Collision tab (an arch: two pillars
  //and a lintel) blocks each piece's own footprint AT ITS OWN HEIGHT, so the bake's vertical test lets a body walk
  //under the lintel and through the opening (one box round the whole arch walled the opening off). Anything else:
  //[footprint] with no height of its own (the bake stands it on the ground, the asset's full height). Each entry is
  //footprint()'s { dx, dz, sx, sz } plus, for a piece, { dy, sy }: its bottom above the ground and its height,
  //metres. `sA` the instance's scale multipliers [sx, sy, sz].
  function footprints(shape, baseScale, sA, yaw){
    if(!shape || shape.kind === 'none') return [];
    if(!(shape.parts && shape.parts.length)){ var one = footprint(shape, baseScale, sA, yaw); return one ? [one] : []; }
    var bs = baseScale || 1, ky = bs * ((sA && sA[1]) || 1), base = shape.baseY != null ? shape.baseY : shape.minY;
    return [].concat.apply([], flatParts(shape.parts).map(function(pt){ return pt.type === 'mesh' ? meshCells(pt) : [pt]; })).map(function(pt){
      var b = partsBounds([pt]);
      var f = footprint({ kind: 'box', cx: (b[0] + b[3]) / 2, cz: (b[2] + b[5]) / 2, hx: (b[3] - b[0]) / 2, hz: (b[5] - b[2]) / 2 }, baseScale, sA, yaw);
      f.dy = (b[1] - base) * ky; f.sy = (b[4] - b[1]) * ky;
      return f;
    });
  }

  //A mesh part as point sets, one per occupied cell of a coarse grid over it (a triangle goes to the
  //cell of its centre): its bounds would be the whole tree's crown, blocking the ground under every
  //limb. Capped at MESH_CELLS_MAX by widening the cells.
  var MESH_CELLS = 10, MESH_CELLS_MAX = 64;
  function meshCells(pt){
    var P = pt.pts, T = pt.tris, b = partsBounds([pt]), span = Math.max(b[3] - b[0], b[4] - b[1], b[5] - b[2], 1e-6);
    for(var n = MESH_CELLS; n >= 1; n = Math.floor(n * 0.7)){
      var cs = span / n, cells = {}, keys = [];
      for(var t = 0; t + 2 < T.length; t += 3){
        var k = [0, 1, 2].map(function(ax){ return Math.floor(((P[T[t] * 3 + ax] + P[T[t + 1] * 3 + ax] + P[T[t + 2] * 3 + ax]) / 3 - b[ax]) / cs); }).join(',');
        if(!cells[k]){ cells[k] = []; keys.push(k); }
        for(var j = 0; j < 3; j++) cells[k].push(P[T[t + j] * 3], P[T[t + j] * 3 + 1], P[T[t + j] * 3 + 2]);
      }
      if(keys.length <= MESH_CELLS_MAX || n === 1) return keys.map(function(k){ return { type: 'hull', pts: cells[k] }; });
    }
    return [pt];
  }

  //Each proto's SOLID vertices in the instancer's local frame (through its .cl), one flat array
  //per proto that has any. `stride` thins very dense meshes. With `everything`, see-through faces
  //count too (the Solid rule).
  function solidPointsOf(protos, stride, everything){
    var out = [];
    stride = stride || 1;
    for(var k = 0; k < (protos || []).length; k++){
      var g = protos[k].geometry, pos = g && g.attributes && g.attributes.position;
      if(!pos) continue;
      var keep = everything ? null : solidMask(protos[k]);
      var el = protos[k].cl && protos[k].cl.elements, pts = [];
      for(var i = 0; i < pos.count; i += stride){
        if(keep && !keep[i]) continue;
        var vx = pos.getX ? pos.getX(i) : pos.array[i * 3];
        var vy = pos.getY ? pos.getY(i) : pos.array[i * 3 + 1];
        var vz = pos.getZ ? pos.getZ(i) : pos.array[i * 3 + 2];
        if(el) pts.push(el[0] * vx + el[4] * vy + el[8] * vz + el[12],
                        el[1] * vx + el[5] * vy + el[9] * vz + el[13],
                        el[2] * vx + el[6] * vy + el[10] * vz + el[14]);
        else pts.push(vx, vy, vz);
      }
      if(pts.length) out.push(pts);
    }
    return out;
  }

  //Measure an asset's proxy in the instancer's local frame (vertices through each proto's .cl —
  //the frame entry.xf maps to world). baseScale = config.scale, so metre-valued bands work.
  //Only SOLID faces are measured (seeThrough); an asset with none collides as nothing, unless its
  //rule is Solid.
  function measure(protos, cfg, baseScale, rule){
    var bs = baseScale || 1, el, i, k;
    var minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    var total = 0;
    for(k = 0; k < (protos || []).length; k++){
      var pa = protos[k].geometry && protos[k].geometry.attributes && protos[k].geometry.attributes.position;
      if(pa) total += pa.count;
    }
    if(!total) return null;
    var stride = Math.max(1, Math.ceil(total / MAX_VERTS));
    var resolvedRule = rule || ruleOf(null, cfg || {});
    var sets = solidPointsOf(protos, stride, false), seeThroughOnly = !sets.length;
    if(seeThroughOnly) sets = solidPointsOf(protos, stride, true);
    var pts = [].concat.apply([], sets);              //world-ish local points, for the trunk pass
    for(i = 0; i < pts.length; i += 3){
      var x = pts[i], y = pts[i + 1], z = pts[i + 2];
      if(x < minX) minX = x; if(x > maxX) maxX = x;
      if(y < minY) minY = y; if(y > maxY) maxY = y;
      if(z < minZ) minZ = z; if(z > maxZ) maxZ = z;
    }
    if(!pts.length) return null;
    var heightM = (maxY - minY) * bs;
    var kind = colliderKindOf(cfg, heightM, rule);
    //Nothing but see-through faces (a grass card clump, a hedge of leaf cards): you brush through.
    //Primitives placed on the Collision tab are a decision, and still collide.
    var askedShape = cfg && (cfg.collider === 'trunk' || cfg.collider === 'capsule' || cfg.colliderRadiusM > 0 || (cfg.collider === 'parts' && partsOf(cfg)));
    if(seeThroughOnly && resolvedRule !== 'solid' && kind !== 'none' && !askedShape){
      return { kind: 'none', reason: 'see-through', minX: minX, maxX: maxX, minY: minY, maxY: maxY, minZ: minZ, maxZ: maxZ,
               cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2, r: 0, bound: 0 };
    }
    var shape = { kind: kind, minX: minX, maxX: maxX, minY: minY, maxY: maxY, minZ: minZ, maxZ: maxZ,
                  cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2, r: 0, bound: 0 };
    if(kind === 'trunk'){
      var c = cfg || {};
      var lo = minY + BAND_LO_M / bs, hi = minY + Math.min(BAND_HI_M / bs, (maxY - minY) * 0.4);
      var sx = 0, sz = 0, n = 0;
      for(i = 0; i < pts.length; i += 3){
        if(pts[i + 1] < lo || pts[i + 1] > hi) continue;
        sx += pts[i]; sz += pts[i + 2]; n++;
      }
      if(n){
        shape.cx = sx / n; shape.cz = sz / n;
        shape._bandN = n;
        var d = [];
        for(i = 0; i < pts.length; i += 3){
          if(pts[i + 1] < lo || pts[i + 1] > hi) continue;
          var ddx = pts[i] - shape.cx, ddz = pts[i + 2] - shape.cz;
          d.push(Math.sqrt(ddx * ddx + ddz * ddz));
        }
        d.sort(function(a, b){ return a - b; });
        shape.r = d[Math.min(d.length - 1, Math.floor(d.length * TRUNK_PCT))];
      } else {
        //Nothing in the band (a floating canopy, a stylised tree): a slim post at the centre.
        shape.r = 0.15 * Math.min(maxX - minX, maxZ - minZ);
      }
      //Auto on something that sways: only a DISTINCT trunk collides. A clump of grass 1.5 m
      //tall measures a "trunk" as wide as the clump, and 7 000 of them made a hedge maze.
      //Asking for Trunk (or giving a Radius) is a decision, and wins.
      var halfPlan = Math.min(maxX - minX, maxZ - minZ) / 2;
      var asked = c.collider === 'trunk' || c.collider === 'capsule' || c.colliderRadiusM > 0 || rule === 'solid';
      if(!asked && shape._bandN && halfPlan > 0 && shape.r / halfPlan > TRUNK_MAX_RATIO){
        shape.kind = 'none'; shape.reason = 'no-trunk';
        return shape;
      }
      if(c.colliderRadiusM > 0) shape.r = c.colliderRadiusM / bs;
      shape.r = Math.max(shape.r, 0.05 / bs);
      shape.bound = Math.sqrt(Math.pow(Math.abs(shape.cx) + shape.r, 2) + Math.pow(Math.abs(shape.cz) + shape.r, 2));
    } else if(kind === 'box' && partsOf(cfg)){
      //PRIMITIVES (Collision tab): this push-out only knows upright boxes, so it takes their
      //bounds. ObjectPhysics collides with the real shapes.
      //(their offsets are from the centre of the WHOLE model's bounds - boundsCentre, see-through faces included - not
      //of the solid faces measured above)
      var ab = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], all = solidPointsOf(protos, stride, true);
      for(var si = 0; si < all.length; si++){ var A = all[si]; for(i = 0; i < A.length; i += 3){ for(k = 0; k < 3; k++){ if(A[i + k] < ab[k]) ab[k] = A[i + k]; if(A[i + k] > ab[k + 3]) ab[k + 3] = A[i + k]; } } }
      shape.baseY = ab[1];                              //where the instancer grounds the model (its lowest point)
      var carry = partsCarry(cfg, bs, Math.max(ab[3] - ab[0], ab[4] - ab[1], ab[5] - ab[2]));
      var parts = partsOf(cfg, [(ab[0] + ab[3]) / 2, (ab[1] + ab[4]) / 2, (ab[2] + ab[5]) / 2], bs, carry), pb = partsBounds(parts);
      if(carry !== 1 && !(cfg.colliderPartsScale > 0) && typeof console !== 'undefined' && !(cfg._warnedPartsScale)){
        try { Object.defineProperty(cfg, '_warnedPartsScale', { value: true, enumerable: false }); } catch(e){}
        console.warn('[a-land] collision primitives fitted at import scale 1, the asset now at ' + bs + ': they ride along with the model (x' + carry + '). Open its Collision tab and Save to record the scale.');
      }
      shape.parts = parts;
      shape.partsCarry = carry;
      shape.minX = pb[0]; shape.minY = pb[1]; shape.minZ = pb[2]; shape.maxX = pb[3]; shape.maxY = pb[4]; shape.maxZ = pb[5];
      shape.cx = (pb[0] + pb[3]) / 2; shape.cz = (pb[2] + pb[5]) / 2;
      shape.hx = (pb[3] - pb[0]) / 2; shape.hz = (pb[5] - pb[2]) / 2;
      shape.drawn = true;
      shape.bound = Math.sqrt(Math.pow(Math.abs(shape.cx) + shape.hx, 2) + Math.pow(Math.abs(shape.cz) + shape.hz, 2));
    } else if(kind === 'box'){
      var hx = (maxX - minX) / 2 * BOX_SHRINK, hz = (maxZ - minZ) / 2 * BOX_SHRINK;
      shape.hx = hx; shape.hz = hz;
      shape.bound = Math.sqrt(Math.pow(Math.abs(shape.cx) + hx, 2) + Math.pow(Math.abs(shape.cz) + hz, 2));
    }
    return shape;
  }

  //One entry's proxy + spatial hash, cached on the entry and rebuilt when the asset, its
  //collider settings or the instance list change.
  function _prepare(entry){
    var asset = entry.assetRef, cfg = (asset && asset.config) || {};
    var rule = ruleOf(asset, cfg);
    var sig = [cfg.collider || '', cfg.colliderRadiusM || 0, cfg.wind ? 1 : 0, cfg.current ? 1 : 0, cfg.occlusion || '', entry.baseScale || 1, rule, partsSig(cfg), seeThroughSig(entry.protos)].join('|');
    var C = entry._colliders;
    if(!C || C.asset !== asset || C.sig !== sig){
      C = entry._colliders = { asset: asset, sig: sig, shape: measure(entry.protos, cfg, entry.baseScale, rule), insts: null, cells: null };
    }
    if(!C.shape || C.shape.kind === 'none') return C;
    if(C.insts !== entry.insts){
      var cells = {}, insts = entry.insts, maxB = 0;
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        var s = (inst.scale != null ? inst.scale : 1) * (entry.baseScale || 1);
        if(inst.scaleXYZ) s *= Math.max(inst.scaleXYZ[0], inst.scaleXYZ[2]);
        var b = C.shape.bound * s;
        if(b > maxB) maxB = b;
        var key = Math.floor(inst.x / CELL_M) + ',' + Math.floor(inst.z / CELL_M);
        (cells[key] = cells[key] || []).push(i);
      }
      C.cells = cells; C.insts = insts; C.maxBound = maxB;
    }
    return C;
  }

  //Push the circle (x,z,r) out of ONE placed proxy. Returns null (no contact) or
  //{ depth, nx, nz } — the horizontal direction and distance to move.
  function _contact(shape, m, x, z, r){
    var ax = m[0], az = m[2], bx = m[8], bz = m[10];
    var la = Math.sqrt(ax * ax + az * az) || 1, lb = Math.sqrt(bx * bx + bz * bz) || 1;
    var px = m[12], pz = m[14];
    var dx = x - px, dz = z - pz;
    if(shape.kind === 'trunk'){
      var cxw = px + ax * shape.cx + bx * shape.cz, czw = pz + az * shape.cx + bz * shape.cz;
      var rr = shape.r * Math.sqrt(la * lb);
      var ex = x - cxw, ez = z - czw, dist = Math.sqrt(ex * ex + ez * ez);
      if(dist >= rr + r) return null;
      if(dist < 1e-6){ ex = 1; ez = 0; dist = 1e-6; }
      return { depth: rr + r - dist, nx: ex / dist, nz: ez / dist };
    }
    //Box: into the proxy's frame (unit axes ua, ub; extents in world metres).
    var uax = ax / la, uaz = az / la, ubx = bx / lb, ubz = bz / lb;
    var lx = dx * uax + dz * uaz, lz = dx * ubx + dz * ubz;   //metres along each axis
    var cx = shape.cx * la, cz = shape.cz * lb, hx = shape.hx * la, hz = shape.hz * lb;
    var ox = lx - cx, oz = lz - cz;
    var qx = Math.max(-hx, Math.min(hx, ox)), qz = Math.max(-hz, Math.min(hz, oz));
    var fx = ox - qx, fz = oz - qz, fd = Math.sqrt(fx * fx + fz * fz);
    if(fd > 0){
      if(fd >= r) return null;
      var wx = (fx * uax + fz * ubx) / fd, wz = (fx * uaz + fz * ubz) / fd;
      return { depth: r - fd, nx: wx, nz: wz };
    }
    //Centre inside the box: out through the nearest face.
    var toPX = hx - ox, toNX = ox + hx, toPZ = hz - oz, toNZ = oz + hz;
    var best = toPX, nx = uax, nz = uaz;
    if(toNX < best){ best = toNX; nx = -uax; nz = -uaz; }
    if(toPZ < best){ best = toPZ; nx = ubx; nz = ubz; }
    if(toNZ < best){ best = toNZ; nx = -ubx; nz = -ubz; }
    return { depth: best + r, nx: nx, nz: nz };
  }

  //Resolve a body against every proxy near it.
  //  opts = { radius (0.3), fromY (feet; required for the vertical test), height (1.7), stepUpM (0.35) }
  //Returns { x, z, hit, nx, nz, assetId, instanceId } — (x,z) pushed clear; (nx,nz) the summed
  //contact normal (unit, 0,0 when nothing was hit) so a controller can slide along it.
  function resolve(instancer, x, z, opts){
    opts = opts || {};
    var r = opts.radius > 0 ? opts.radius : 0.3;
    var feet = (opts.fromY != null) ? opts.fromY : -Infinity;
    var head = (opts.fromY != null) ? opts.fromY + (opts.height > 0 ? opts.height : 1.7) : Infinity;
    var stepUp = (opts.stepUpM != null) ? opts.stepUpM : 0.35;
    var out = { x: x, z: z, hit: false, nx: 0, nz: 0, assetId: null, instanceId: null };
    var by = instancer && instancer._byAsset;
    if(!by) return out;
    var x0 = x, z0 = z;
    for(var pass = 0; pass < ITER; pass++){
      var best = null, bestEntry = null, bestInst = null;
      for(var aid in by){
        if(!by.hasOwnProperty(aid)) continue;
        var entry = by[aid];
        if(!entry.insts || !entry.insts.length || !entry.xf) continue;
        var C = _prepare(entry), sh = C.shape;
        if(!sh || sh.kind === 'none' || !C.cells) continue;
        var reach = Math.ceil((r + C.maxBound) / CELL_M);
        var cx0 = Math.floor(out.x / CELL_M), cz0 = Math.floor(out.z / CELL_M);
        var src = entry._xfSrc, ung = entry._ungrounded;
        for(var gx = cx0 - reach; gx <= cx0 + reach; gx++){
          for(var gz = cz0 - reach; gz <= cz0 + reach; gz++){
            var list = C.cells[gx + ',' + gz];
            if(!list) continue;
            for(var li = 0; li < list.length; li++){
              var i = list[li];
              if(!src || !src[i] || (ung && ung[i])) continue;   //not placed yet = not there
              var m = entry.xf.subarray(i * 16, i * 16 + 16);
              var sy = Math.sqrt(m[4] * m[4] + m[5] * m[5] + m[6] * m[6]) || 1;
              var top = m[13] + sh.maxY * sy, bot = m[13] + sh.minY * sy;
              if(top <= feet + stepUp || bot >= head) continue;  //step onto it / walk under it
              var hit = _contact(sh, m, out.x, out.z, r);
              if(hit && (!best || hit.depth > best.depth)){ best = hit; bestEntry = entry; bestInst = entry.insts[i]; }
            }
          }
        }
      }
      if(!best) break;
      out.x += best.nx * (best.depth + 1e-4);
      out.z += best.nz * (best.depth + 1e-4);
      out.hit = true;
      out.assetId = bestEntry.assetId;
      out.instanceId = bestInst && bestInst.id != null ? bestInst.id : null;
    }
    if(out.hit){
      var ex = out.x - x0, ez = out.z - z0, el = Math.sqrt(ex * ex + ez * ez);
      if(el > 1e-9){ out.nx = ex / el; out.nz = ez / el; }
    }
    return out;
  }

  //An asset's meshes framed the way the instancer frames them (up-axis correction × each mesh's
  //world matrix), as { geometry, cl } protos. Needs THREE.
  //A RIGGED MODEL'S BONES as branch chains for Generate → Branches, in the describe frame (protosOf's):
  //[{ order, pts:[[x,y,z]…], r:[radius per point] }], or null when it has no bones. A chain runs from a
  //bone through its children; at a fork the THICKEST child (by the radius below) carries the parent's
  //chain on and the others start new ones an order deeper — the mesh skeleton's rule, for its reason:
  //a limb can reach further than the trunk above it. Equal girth (or none measured): the longest
  //chain below wins. A bone's radius is the median distance to its segment of the vertices it
  //owns most (skinWeight); a bone that owns none takes 0.6 × its parent's.
  //The bones are read as they stand (the library holds the rest pose; a clip playing in the preview
  //would bend them).
  function boneBranches(asset, c){
    if(!asset || !asset.scene || typeof THREE === 'undefined') return null;
    c = c || asset.config || {};
    var corr = new THREE.Matrix4();
    if(c.upAxis === 'z') corr.makeRotationX(-Math.PI / 2);
    asset.scene.updateMatrixWorld(true);
    if(asset.scene.parent) corr.multiply(new THREE.Matrix4().copy(asset.scene.parent.matrixWorld).invert());
    var bones = [], idOf = new Map(), v = new THREE.Vector3();
    asset.scene.traverse(function(o){ if(o.isBone){ idOf.set(o, bones.length); bones.push(o); } });
    if(bones.length < 2) return null;
    var pos = bones.map(function(b){ v.setFromMatrixPosition(new THREE.Matrix4().multiplyMatrices(corr, b.matrixWorld)); return [v.x, v.y, v.z]; });
    var kids = bones.map(function(b){ return b.children.filter(function(k){ return k.isBone; }).map(function(k){ return idOf.get(k); }); });
    //vertices per owning bone (by largest skin weight), describe frame
    var owned = bones.map(function(){ return []; });
    asset.scene.traverse(function(o){
      if(!o.isSkinnedMesh || !o.skeleton || !o.geometry) return;
      var g = o.geometry, P = g.attributes.position, SI = g.attributes.skinIndex, SW = g.attributes.skinWeight;
      if(!P || !SI || !SW) return;
      var m = corr.clone().multiply(o.matrixWorld), step = Math.max(1, Math.floor(P.count / 20000));
      for(var i = 0; i < P.count; i += step){
        var best = 0, bw = -1;
        for(var k = 0; k < 4; k++){ var w = SW.getComponent(i, k); if(w > bw){ bw = w; best = SI.getComponent(i, k); } }
        var bone = o.skeleton.bones[best], id = bone ? idOf.get(bone) : undefined;
        if(id === undefined) continue;
        v.fromBufferAttribute(P, i).applyMatrix4(m);
        owned[id].push(v.x, v.y, v.z);
      }
    });
    //how far each bone's chain runs below it (for the fork rule)
    var reach = new Float32Array(bones.length);
    (function walk(order){
      for(var i = order.length - 1; i >= 0; i--){
        var b = order[i];
        for(var k = 0; k < kids[b].length; k++){
          var ch = kids[b][k], d = Math.hypot(pos[ch][0] - pos[b][0], pos[ch][1] - pos[b][1], pos[ch][2] - pos[b][2]) + reach[ch];
          if(d > reach[b]) reach[b] = d;
        }
      }
    })((function(){ var out = [], st = bones.map(function(b, i){ return i; }).filter(function(i){ return !(bones[i].parent && bones[i].parent.isBone); });
                    while(st.length){ var b = st.pop(); out.push(b); Array.prototype.push.apply(st, kids[b]); } return out; })());
    //Radii of the segments from bone b to each of its children: each vertex b owns goes to the
    //NEAREST of those segments, and a segment's radius is the median distance of its share (a share
    //under a tenth of them is no girth at all: 0).
    var segDist = function(px, py, pz, a, e){
      var dx = e[0] - a[0], dy = e[1] - a[1], dz = e[2] - a[2], L2 = dx * dx + dy * dy + dz * dz;
      var t = L2 > 0 ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy + (pz - a[2]) * dz) / L2)) : 0;
      return Math.hypot(px - a[0] - t * dx, py - a[1] - t * dy, pz - a[2] - t * dz);
    };
    var forkRadii = function(b, ks){
      var pts = owned[b], share = ks.map(function(){ return []; }), n = pts.length / 3;
      for(var i = 0; i < pts.length; i += 3){
        var bk = -1, bd = Infinity;
        for(var k = 0; k < ks.length; k++){ var dd = segDist(pts[i], pts[i + 1], pts[i + 2], pos[b], pos[ks[k]]); if(dd < bd){ bd = dd; bk = k; } }
        if(bk >= 0) share[bk].push(bd);
      }
      return share.map(function(ds){
        if(!ds.length || ds.length < Math.max(3, n * 0.1)) return 0;
        ds.sort(function(x, y){ return x - y; });
        return ds[ds.length >> 1];
      });
    };
    var chains = [];
    //a side chain starts AT ITS FORK (from), so the limb's first segment is not lost
    var start = function(b, order, parentR, from, fromR){
      var ch = from != null ? { order: order, pts: [pos[from].slice(), pos[b].slice()], r: [fromR || (parentR > 0 ? parentR * 0.6 : 0)] }
                            : { order: order, pts: [pos[b].slice()], r: [] };
      if(from != null) parentR = ch.r[0];
      chains.push(ch);
      var cur = b, r0 = parentR;
      while(kids[cur].length){
        var ks = kids[cur], rk = forkRadii(cur, ks), next = ks[0], nr = rk[0];
        for(var k = 1; k < ks.length; k++){
          if(rk[k] > nr * 1.1 || (rk[k] >= nr / 1.1 && reach[ks[k]] > reach[next])){ next = ks[k]; nr = rk[k]; }
        }
        var r = nr || (r0 > 0 ? r0 * 0.6 : 0);
        ch.pts.push(pos[next].slice()); ch.r.push(r);
        for(k = 0; k < ks.length; k++) if(ks[k] !== next) start(ks[k], order + 1, r, cur, rk[k]);
        r0 = r; cur = next;
      }
      ch.r.push(ch.r.length ? ch.r[ch.r.length - 1] : (parentR > 0 ? parentR * 0.6 : 0));
    };
    bones.forEach(function(b, i){ if(!(b.parent && b.parent.isBone)) start(i, 0, 0); });
    return chains.filter(function(ch){ return ch.pts.length >= 2; });
  }

  function protosOf(asset, c){
    var corr = new THREE.Matrix4();
    if(c.upAxis === 'z') corr.makeRotationX(-Math.PI / 2);
    asset.scene.updateMatrixWorld(true);
    //Relative to the scene's PARENT: the Configure preview borrows the scene into a recentring,
    //rotating holder, and its matrixWorld would otherwise carry that (and rotate a Z-up asset twice).
    if(asset.scene.parent) corr.multiply(new THREE.Matrix4().copy(asset.scene.parent.matrixWorld).invert());
    var protos = [];
    asset.scene.traverse(function(o){
      if(o.isMesh && o.geometry) protos.push({ geometry: o.geometry, material: o.material, cl: corr.clone().multiply(o.matrixWorld) });
    });
    return protos;
  }

  return {
    MIN_HEIGHT_M: MIN_HEIGHT_M, BOX_SHRINK: BOX_SHRINK, TRUNK_MAX_RATIO: TRUNK_MAX_RATIO,
    colliderKindOf: colliderKindOf,
    ruleOf: ruleOf,
    seeThrough: seeThrough,
    seeThroughSig: seeThroughSig,
    solidPointsOf: solidPointsOf,
    solidMask: solidMask,
    partsCarry: partsCarry,
    carryParts: carryParts,
    shellParts: shellParts,
    SHELL_MAX_M: SHELL_MAX_M,
    footprint: footprint,
    footprints: footprints,
    measure: measure,
    resolve: resolve,
    //The proxy an asset gets, for the inspector ("Trunk, r 0.32 m"), measured off its scene the
    //way the instancer frames it (up-axis correction × each mesh's world matrix). `cfg` lets the
    //Configure modal preview a draft before it is applied. Needs THREE; null without a scene.
    measureAsset: function(asset, cfg){
      if(!asset || !asset.scene || typeof THREE === 'undefined') return null;
      var c = cfg || asset.config || {};
      var rule = ruleOf(asset, c);
      var protos = protosOf(asset, c);
      var key = [c.collider || '', c.colliderRadiusM || 0, c.wind ? 1 : 0, c.current ? 1 : 0, c.occlusion || '', c.scale || 1, c.upAxis || 'y', rule, partsSig(c), seeThroughSig(protos)].join('|');
      if(asset._colMeasure && asset._colMeasure.scene === asset.scene && asset._colMeasure.key === key) return asset._colMeasure.shape;
      var shape = measure(protos, c, c.scale || 1, rule);
      asset._colMeasure = { scene: asset.scene, key: key, shape: shape };
      return shape;
    },
    protosOf: protosOf,
    boneBranches: boneBranches,
    partsOf: partsOf,
    partsSig: partsSig,
    partsBounds: partsBounds,
    flatParts: flatParts,
    deckBoxes: deckBoxes,
    catmullRom: catmullRom,
    qMul: qMul,
    basisQuat: basisQuat,
    DECK_SEGS: DECK_SEGS,
    eulerQuat: eulerQuat,
    qRotate: qRotate,
    PLANE_M: PLANE_M,
    PART_TYPES: PART_TYPES,
    //The model's bounds centre in the describe frame — what every part's offset is measured from.
    boundsCentre: function(protos){
      var lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for(var k = 0; k < (protos || []).length; k++){
        var pos = protos[k].geometry && protos[k].geometry.attributes && protos[k].geometry.attributes.position;
        if(!pos) continue;
        var el = protos[k].cl && protos[k].cl.elements;
        for(var i = 0; i < pos.count; i++){
          var vx = pos.getX ? pos.getX(i) : pos.array[i * 3], vy = pos.getY ? pos.getY(i) : pos.array[i * 3 + 1], vz = pos.getZ ? pos.getZ(i) : pos.array[i * 3 + 2];
          var v = el ? [el[0] * vx + el[4] * vy + el[8] * vz + el[12], el[1] * vx + el[5] * vy + el[9] * vz + el[13], el[2] * vx + el[6] * vy + el[10] * vz + el[14]] : [vx, vy, vz];
          for(var a = 0; a < 3; a++){ if(v[a] < lo[a]) lo[a] = v[a]; if(v[a] > hi[a]) hi[a] = v[a]; }
        }
      }
      return lo[0] <= hi[0] ? [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2] : [0, 0, 0];
    },
    _contactForTest: _contact
  };
})();
