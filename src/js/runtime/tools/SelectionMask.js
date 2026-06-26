//SelectionMask — analytic per-point weight for a pixel/region selection (marquee +
//lasso), the geom/paint analogue of LayerMask. A selection is a STACK of shapes
//combined with boolean ops; `weightAt(desc, wx, wz)` returns 0..1 (feathered at the
//edges) telling a brush how much it may touch this world point. Empty/inactive
//selection ⇒ callers treat it as "all selected" (weight 1), so brushes behave as if
//no selection exists.
//
//Pure data + math, no editor/three deps, so BOTH the BrushEngine (geometry gating)
//and the TextureCompositor (paint coverage gating) can consume the same descriptor.
//
//Descriptor (all world units / metres):
//  desc = { shapes: [ shape, ... ], _bounds?: {minX,minZ,maxX,maxZ} }   // cache filled lazily
//  shape = { kind:'rect',  op:'add'|'sub'|'int', feather, minX, minZ, maxX, maxZ }
//  shape = { kind:'lasso', op:'add'|'sub'|'int', feather, pts:[x0,z0,x1,z1,...] }
//
//Combine (acc starts at 0; the first shape is always treated as 'add'/replace):
//  add → acc = max(acc, w)      sub → acc = acc * (1 - w)      int → acc = min(acc, w)
//
//Feather is a world-metre band CENTRED on the boundary: weight 1 a half-feather
//inside, 0 a half-feather outside, smoothstepped between (0.5 exactly on the edge).
//
//Classic ES5.

ALand.runtime = ALand.runtime || {};
ALand.runtime.tools = ALand.runtime.tools || {};

(function(){
  //smoothstep across [e0,e1] → 0..1.
  function _ramp(x, e0, e1){
    if(e1 <= e0) return x >= e1 ? 1 : 0;
    var t = (x - e0) / (e1 - e0); t = t < 0 ? 0 : (t > 1 ? 1 : t);
    return t * t * (3 - 2 * t);
  }

  //Signed distance INSIDE an axis-aligned box: positive inside, negative outside,
  //0 on the edge (metres). Standard box SDF, sign-flipped to "inside = positive".
  function _boxInside(px, pz, minX, minZ, maxX, maxZ){
    var qx = Math.max(minX - px, px - maxX);
    var qz = Math.max(minZ - pz, pz - maxZ);
    var outside = Math.sqrt(Math.max(qx, 0) * Math.max(qx, 0) + Math.max(qz, 0) * Math.max(qz, 0));
    var inside = Math.min(Math.max(qx, qz), 0);
    return -(outside + inside);
  }

  //Distance from point to a segment (a→b), metres.
  function _segDist(px, pz, ax, az, bx, bz){
    var vx = bx - ax, vz = bz - az;
    var wx = px - ax, wz = pz - az;
    var len2 = vx * vx + vz * vz;
    var t = len2 > 0 ? (wx * vx + wz * vz) / len2 : 0;
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
    var cx = ax + t * vx, cz = az + t * vz;
    var dx = px - cx, dz = pz - cz;
    return Math.sqrt(dx * dx + dz * dz);
  }

  //Signed distance INSIDE a polygon (flat [x0,z0,x1,z1,...]): positive inside.
  //even-odd crossing test for the sign, nearest-edge distance for the magnitude.
  function _polyInside(px, pz, pts){
    var n = pts.length >> 1;
    if(n < 3) return -Infinity;
    var inside = false, best = Infinity;
    for(var i = 0, j = n - 1; i < n; j = i++){
      var ax = pts[i * 2], az = pts[i * 2 + 1];
      var bx = pts[j * 2], bz = pts[j * 2 + 1];
      if(((az > pz) !== (bz > pz)) && (px < (bx - ax) * (pz - az) / (bz - az) + ax)) inside = !inside;
      var d = _segDist(px, pz, ax, az, bx, bz);
      if(d < best) best = d;
    }
    return inside ? best : -best;
  }

  //One shape's feathered weight (0..1) at a world point.
  function _shapeWeight(shape, px, pz){
    var sd;
    if(shape.kind === 'rect'){
      sd = _boxInside(px, pz, shape.minX, shape.minZ, shape.maxX, shape.maxZ);
    } else if(shape.kind === 'lasso'){
      sd = _polyInside(px, pz, shape.pts);
    } else {
      return 0;
    }
    var f = shape.feather || 0;
    if(f <= 0) return sd >= 0 ? 1 : 0;
    return _ramp(sd, -f * 0.5, f * 0.5);
  }

  ALand.runtime.tools.SelectionMask = {
    isActive: function(desc){
      return !!(desc && desc.shapes && desc.shapes.length > 0);
    },

    //Combined weight 0..1 at world (wx, wz). Inactive selection → 1 (fully open).
    weightAt: function(desc, wx, wz){
      if(!desc || !desc.shapes || desc.shapes.length === 0) return 1;
      var acc = 0;
      for(var i = 0; i < desc.shapes.length; i++){
        var s = desc.shapes[i];
        var w = _shapeWeight(s, wx, wz);
        if(i === 0){ acc = w; continue; }      //first shape replaces (acc was 0)
        if(s.op === 'sub')      acc = acc * (1 - w);
        else if(s.op === 'int') acc = acc < w ? acc : w;
        else                    acc = acc > w ? acc : w;   //add (default)
      }
      return acc < 0 ? 0 : (acc > 1 ? 1 : acc);
    },

    //World AABB enclosing the selection (padded by the largest half-feather), cached
    //on the descriptor. Used to size the floating-transform source snapshot, draw the
    //overlay, and early-reject in hot gate loops. Returns null when inactive.
    bounds: function(desc){
      if(!this.isActive(desc)) return null;
      if(desc._bounds) return desc._bounds;
      var minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, pad = 0;
      for(var i = 0; i < desc.shapes.length; i++){
        var s = desc.shapes[i];
        if((s.feather || 0) * 0.5 > pad) pad = (s.feather || 0) * 0.5;
        if(s.kind === 'rect'){
          if(s.minX < minX) minX = s.minX; if(s.minZ < minZ) minZ = s.minZ;
          if(s.maxX > maxX) maxX = s.maxX; if(s.maxZ > maxZ) maxZ = s.maxZ;
        } else if(s.kind === 'lasso'){
          for(var p = 0; p < s.pts.length; p += 2){
            var x = s.pts[p], z = s.pts[p + 1];
            if(x < minX) minX = x; if(x > maxX) maxX = x;
            if(z < minZ) minZ = z; if(z > maxZ) maxZ = z;
          }
        }
      }
      if(!isFinite(minX)) return null;
      desc._bounds = { minX: minX - pad, minZ: minZ - pad, maxX: maxX + pad, maxZ: maxZ + pad };
      return desc._bounds;
    }
  };
})();
