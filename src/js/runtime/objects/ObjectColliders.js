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
    var OL = ALand.runtime.ObjectLibrary;
    var foliage = OL && OL.occlusionOf ? OL.occlusionOf(c) === 'foliage' : !!c.wind;
    return foliage ? 'trunk' : 'box';
  }

  //Measure an asset's proxy in the instancer's local frame (vertices through each proto's .cl —
  //the frame entry.xf maps to world). baseScale = config.scale, so metre-valued bands work.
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
    var pts = [];                                     //world-ish local points, for the trunk pass
    for(k = 0; k < protos.length; k++){
      var g = protos[k].geometry, pos = g && g.attributes && g.attributes.position;
      if(!pos) continue;
      el = protos[k].cl && protos[k].cl.elements;
      for(i = 0; i < pos.count; i += stride){
        var vx = pos.getX ? pos.getX(i) : pos.array[i * 3];
        var vy = pos.getY ? pos.getY(i) : pos.array[i * 3 + 1];
        var vz = pos.getZ ? pos.getZ(i) : pos.array[i * 3 + 2];
        var x = vx, y = vy, z = vz;
        if(el){
          x = el[0] * vx + el[4] * vy + el[8] * vz + el[12];
          y = el[1] * vx + el[5] * vy + el[9] * vz + el[13];
          z = el[2] * vx + el[6] * vy + el[10] * vz + el[14];
        }
        if(x < minX) minX = x; if(x > maxX) maxX = x;
        if(y < minY) minY = y; if(y > maxY) maxY = y;
        if(z < minZ) minZ = z; if(z > maxZ) maxZ = z;
        pts.push(x, y, z);
      }
    }
    var heightM = (maxY - minY) * bs;
    var kind = colliderKindOf(cfg, heightM, rule);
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
    var sig = [cfg.collider || '', cfg.colliderRadiusM || 0, cfg.wind ? 1 : 0, cfg.occlusion || '', entry.baseScale || 1, rule].join('|');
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

  return {
    MIN_HEIGHT_M: MIN_HEIGHT_M, BOX_SHRINK: BOX_SHRINK, TRUNK_MAX_RATIO: TRUNK_MAX_RATIO,
    colliderKindOf: colliderKindOf,
    ruleOf: ruleOf,
    measure: measure,
    resolve: resolve,
    //The proxy an asset gets, for the inspector ("Trunk, r 0.32 m"), measured off its scene the
    //way the instancer frames it (up-axis correction × each mesh's world matrix). `cfg` lets the
    //Configure modal preview a draft before it is applied. Needs THREE; null without a scene.
    measureAsset: function(asset, cfg){
      if(!asset || !asset.scene || typeof THREE === 'undefined') return null;
      var c = cfg || asset.config || {};
      var rule = ruleOf(asset, c);
      var key = [c.collider || '', c.colliderRadiusM || 0, c.wind ? 1 : 0, c.occlusion || '', c.scale || 1, c.upAxis || 'y', rule].join('|');
      if(asset._colMeasure && asset._colMeasure.scene === asset.scene && asset._colMeasure.key === key) return asset._colMeasure.shape;
      var corr = new THREE.Matrix4();
      if(c.upAxis === 'z') corr.makeRotationX(-Math.PI / 2);
      asset.scene.updateMatrixWorld(true);
      //Relative to the scene's PARENT: the Configure preview borrows the scene into a recentring,
      //rotating holder, and its matrixWorld would otherwise carry that (and rotate a Z-up asset twice).
      if(asset.scene.parent) corr.multiply(new THREE.Matrix4().copy(asset.scene.parent.matrixWorld).invert());
      var protos = [];
      asset.scene.traverse(function(o){
        if(o.isMesh && o.geometry) protos.push({ geometry: o.geometry, cl: corr.clone().multiply(o.matrixWorld) });
      });
      var shape = measure(protos, c, c.scale || 1, rule);
      asset._colMeasure = { scene: asset.scene, key: key, shape: shape };
      return shape;
    },
    _contactForTest: _contact
  };
})();
