//ObjectWaterMask — no sea inside a boat.
//
//A hull is open at the top, so a-water's sea surface runs straight through it and the inside of
//every boat is flooded to the waterline. a-water already knows how to hide water: anything on
//LAYER 30 is captured top-down into its exclusion atlas, and the water shader discards every
//water fragment ABOVE the topmost layer-30 surface at that x,z. So a boat needs one extra,
//invisible mesh on layer 30 — and this module makes it and keeps it on the boat.
//
//THE MASK IS A FLAT CAP, LAID AT THE BOTTOM. Because the atlas keeps the TOPMOST surface and cuts
//water ABOVE it, a mask must be low: a lid at the waterline would let every trough show through
//under it. Two ways to get one (asset.config.buoyancy.mask.mode):
//  auto — the hull cut at its waterline (core/hullSection), pulled in by a margin so it never
//         reaches past the skin onto the open sea, laid flat at the keel.
//  mesh — a node of the model you made yourself (mask.node), FLATTENED to its own lowest point:
//         "no water inside this shape" for any shape, a cabin, a well deck, a moon pool.
//  none — the default. A closed crate has nothing inside to look at, and a mask is not free.
//
//IT RIDES THE BOAT. ObjectFloat makes one a-water `buoyant` entity per floating instance; the
//mask is a child of that entity with the same body→instance hop the instance matrix uses, so it
//bobs, heels and drifts with the hull exactly. And because the atlas only re-captures when the
//camera moves (or every 30 frames), refresh() asks a-water to re-capture the cheap exclusion
//atlas alone, every frame something masked is afloat.
//
//The mask node (mesh mode) must not be DRAWN: ObjectInstancer skips it via maskNodeOf.
//
//Classic ES5; THREE from the globals.

ALand.runtime = ALand.runtime || {};

ALand.runtime.ObjectWaterMask = (function(){
  var MASK_LAYER = 30;           //a-water's exclusion layer (terrain-ortho-pass.js)
  var DEFAULT_MARGIN_M = 0.25;   //half an exclusion texel (~0.49 m): the cap stays inside the skin
  var CAP_LIFT = 1e-3;           //above the keel, in model units
  var _mat = null;

  function maskOf(cfg){ return (cfg && cfg.buoyancy && cfg.buoyancy.mask) || null; }
  function modeOf(cfg){
    var m = maskOf(cfg);
    if(!m || !cfg.buoyant) return 'none';
    return (m.mode === 'auto' || m.mode === 'mesh') ? m.mode : 'none';
  }
  //The node the instancer must not draw (mesh mode only).
  function maskNodeOf(cfg){
    var m = maskOf(cfg);
    return (m && m.mode === 'mesh' && m.node) ? String(m.node) : null;
  }

  //Every triangle of the given objects, in the asset's up-axis-corrected frame (the frame the
  //instance matrix maps to world, and the frame ObjectInstancer's protos use).
  function _triangles(objects, corr){
    var out = [], v = new THREE.Vector3(), m = new THREE.Matrix4();
    objects.forEach(function(o){
      var g = o.geometry, pos = g && g.attributes && g.attributes.position;
      if(!pos) return;
      m.multiplyMatrices(corr, o.matrixWorld);
      var idx = g.index ? g.index.array : null, n = idx ? idx.length : pos.count;
      for(var i = 0; i + 2 < n; i += 3){
        for(var k = 0; k < 3; k++){
          v.fromBufferAttribute(pos, idx ? idx[i + k] : i + k).applyMatrix4(m);
          out.push(v.x, v.y, v.z);
        }
      }
    });
    return out;
  }

  function _meshesUnder(node){
    var list = [];
    if(node) node.traverse(function(o){ if(o.isMesh && o.geometry) list.push(o); });
    return list;
  }

  //Build (or reuse) the cap for an asset. Returns { geometry, outline:[[x,z]…]|null, capY,
  //sliceY, waterY, centre:{x,y,z} } in the corrected frame, or null when there is nothing to mask.
  function capFor(asset){
    if(!asset || !asset.scene || typeof THREE === 'undefined') return null;
    var cfg = asset.config || {}, mode = modeOf(cfg);
    if(mode === 'none') return null;
    var mask = maskOf(cfg), BU = ALand.core && ALand.core.buoyancy, HS = ALand.core && ALand.core.hullSection;
    var key = JSON.stringify([mode, mask.node || '', mask.sliceM, mask.marginM, cfg.buoyancy && cfg.buoyancy.size,
                              cfg.buoyancy && cfg.buoyancy.offset, cfg.buoyancy && cfg.buoyancy.density, cfg.scale, cfg.upAxis]);
    var cached = asset._waterMask;
    if(cached && cached.scene === asset.scene && cached.key === key) return cached.cap;

    //Relative to the scene's PARENT: the editor's preview borrows the scene into a recentring,
    //rotating holder, and its matrixWorld would otherwise carry that along.
    asset.scene.updateMatrixWorld(true);
    var corr = new THREE.Matrix4();
    if(cfg.upAxis === 'z') corr.makeRotationX(-Math.PI / 2);
    if(asset.scene.parent) corr.multiply(new THREE.Matrix4().copy(asset.scene.parent.matrixWorld).invert());
    var maskNode = mode === 'mesh' ? asset.scene.getObjectByName(mask.node) : null;
    var all = [];
    asset.scene.traverse(function(o){
      if(!o.isMesh || !o.geometry) return;
      for(var p = o; p; p = p.parent) if(p === maskNode) return;   //the hull only, never the mask
      all.push(o);
    });
    var hull = _triangles(all, corr);
    var minY = Infinity, maxY = -Infinity, minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, i;
    for(i = 0; i < hull.length; i += 3){
      if(hull[i] < minX) minX = hull[i]; if(hull[i] > maxX) maxX = hull[i];
      if(hull[i + 1] < minY) minY = hull[i + 1]; if(hull[i + 1] > maxY) maxY = hull[i + 1];
      if(hull[i + 2] < minZ) minZ = hull[i + 2]; if(hull[i + 2] > maxZ) maxZ = hull[i + 2];
    }
    var centre = { x: (minX + maxX) / 2, y: (minY + maxY) / 2, z: (minZ + maxZ) / 2 };
    var bs = cfg.scale || 1, cap = null;
    //Where the water stands on this hull at rest: the buoyancy box's bottom plus its submerged
    //fraction (core/buoyancy) — the same waterline the Buoyancy tab draws.
    var waterY = centre.y;
    if(BU){
      var res = BU.resolve(cfg, asset.size);
      var boxMid = centre.y + res.offset[1] / bs, h = res.size[1] / bs;
      waterY = boxMid - h / 2 + Math.min(0.98, BU.submergedFraction(res.density)) * h;
    }

    if(mode === 'auto' && HS && hull.length){
      var sliceY = (mask.sliceM != null && isFinite(+mask.sliceM)) ? minY + (+mask.sliceM) / bs : waterY;
      var margin = ((mask.marginM != null && isFinite(+mask.marginM)) ? +mask.marginM : DEFAULT_MARGIN_M) / bs;
      var span = Math.max(maxX - minX, maxZ - minZ, 1e-3);
      var outline = HS.outline(hull, sliceY, margin, span * 1e-5);
      if(outline && outline.length >= 3){
        var contour = outline.map(function(p){ return new THREE.Vector2(p[0], p[1]); });
        var faces = THREE.ShapeUtils.triangulateShape(contour, []);
        var capY = minY + CAP_LIFT, pos = [];
        faces.forEach(function(f){
          for(var k = 0; k < 3; k++){ var q = outline[f[k]]; pos.push(q[0], capY, q[1]); }
        });
        if(pos.length){
          var g = new THREE.BufferGeometry();
          g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
          cap = { geometry: g, outline: outline, capY: capY, sliceY: sliceY, waterY: waterY, centre: centre };
        }
      }
    } else if(mode === 'mesh' && maskNode){
      //Your own shape, squashed flat onto its lowest point: "no water inside this", whatever it is.
      var tri = _triangles(_meshesUnder(maskNode), corr), lo = Infinity;
      for(i = 1; i < tri.length; i += 3) if(tri[i] < lo) lo = tri[i];
      for(i = 1; i < tri.length; i += 3) tri[i] = lo;
      if(tri.length){
        var gm = new THREE.BufferGeometry();
        gm.setAttribute('position', new THREE.Float32BufferAttribute(tri, 3));
        cap = { geometry: gm, outline: null, capY: lo, sliceY: lo, waterY: waterY, centre: centre };
      }
    }
    if(cached && cached.cap && cached.cap.geometry && (!cap || cached.cap.geometry !== cap.geometry)) cached.cap.geometry.dispose();
    asset._waterMask = { scene: asset.scene, key: key, cap: cap };
    return cap;
  }

  function _material(){
    //The exclusion pass swaps every mesh onto its own position-pass material, so this one is
    //never actually drawn; it only has to exist.
    return _mat || (_mat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  }

  //Hang the cap on a floating body. body = ObjectFloat's {el, local}: `local` is the hop from the
  //body to the instance matrix, so a child with that matrix is exactly where the instance is.
  function attach(asset, body){
    var cap = capFor(asset);
    if(!cap || !body || !body.el || !body.el.object3D) return null;
    var mesh = new THREE.Mesh(cap.geometry, _material());
    mesh.layers.set(MASK_LAYER);              //layer 30 ONLY: invisible to every ordinary camera
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(body.local);
    mesh.frustumCulled = false;
    mesh.name = 'aland-water-mask';
    body.el.object3D.add(mesh);
    body.mask = mesh;
    return mesh;
  }

  //Ask a-water for a fresh exclusion capture (cheap: layer 30 only, no foam). Called by
  //ObjectFloat on every frame a masked body is afloat, so the mask never lags the boat.
  function refresh(){
    var O = (typeof ARestlessOcean !== 'undefined') ? ARestlessOcean : null;
    if(O && typeof O.invalidateExclusion === 'function') O.invalidateExclusion();
  }

  return { MASK_LAYER: MASK_LAYER, DEFAULT_MARGIN_M: DEFAULT_MARGIN_M,
           modeOf: modeOf, maskNodeOf: maskNodeOf, capFor: capFor, attach: attach, refresh: refresh };
})();
