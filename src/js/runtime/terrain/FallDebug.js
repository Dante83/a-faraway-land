//runtime/terrain/FallDebug — ALand.debug.nearestFall(): capture everything about the waterfall
//nearest the camera, so a sheet that "shoots up and bends" can be diagnosed from a file instead
//of from a screenshot.
//
//Works in the EDITOR (reads the live water solve through the editor's hooks, and map.json)
//and on a COMPILED BUILD page (map.json's simulation.waterfalls, which is exactly what a-water
//is handed). Run it standing next to the fall:
//
//   ALand.debug.nearestFall()                 → downloads fall-debug-<x>_<z>.json, returns it
//   ALand.debug.nearestFall({ draw: true })   → ...and drops markers in the scene:
//        red ball = top (lip), blue ball = bottom (foot), yellow = exported normal (10 m),
//        green = top→bottom, magenta balls = the site's lip / pool when it has one
//   ALand.debug.clearFallMarkers()
//   ALand.debug.nearestFall({ download: false, index: 1 })   → the 2nd nearest, no file
//   ALand.debug.nearestFall({ allMeshes: true })   → every mesh near the fall, whatever its name
//        (on a build page: catches a-water's sheet even if it is not called 'fall'/'sheet')
//
//WHAT IS IN THE FILE
//   camera            where you stood
//   candidates        the 8 nearest falls (source, distance, top) — to check the right one won
//   exported          the map.json entry, verbatim (what a-water reads)
//   solve             the editor solve's own record for it (cells, normalized heights, site)
//   derived           heading vs top→bottom angle, horizontal run, drop, slope
//   profiles          terrain height (getHeightAt) along the normal, along top→bottom and across
//                     the lip, every metre — the shape the sheet is hung over
//   grid              (editor) the solve's cells round the lip and the foot: bed, water level,
//                     depth, speed, type, discharge
//   scene             meshes near the fall whose names look like water/fall geometry, with
//                     world bounds, and world-space vertices for the sheet-like ones — the
//                     sheet a-water actually built, arch and all
//   aWater            what the a-water global exposes about falls, shallowly
//
//Classic ES5. Debug-only: nothing calls it; it costs one function definition on load.

(function(){
  'use strict';
  if(typeof window === 'undefined') return;
  var ALand = window.ALand = window.ALand || {};
  ALand.debug = ALand.debug || {};

  var r2 = function(v){ return (typeof v === 'number' && isFinite(v)) ? Math.round(v * 100) / 100 : v; };

  //The editor registers what it has (ALand.debug.fallDebugHooks = {director(), solve()}); the
  //runtime never reaches into the editor itself. A build page has no hooks and reads map.json.
  function _hooks(){ return ALand.debug.fallDebugHooks || {}; }
  function _director(){
    var H = _hooks(), hd = H.director ? H.director() : null;
    if(hd) return hd;
    var el = document.querySelector('a-land-terrain') || document.querySelector('[land-terrain]');
    var c = el && el.components && el.components['land-terrain'];
    return (c && c.director) || null;
  }

  function _camPos(d){
    var cam = (d && d.camera) || null;
    if(!cam && typeof AFRAME !== 'undefined' && AFRAME.scenes && AFRAME.scenes[0]) cam = AFRAME.scenes[0].camera;
    if(!cam || typeof THREE === 'undefined') return null;
    var p = cam.getWorldPosition(new THREE.Vector3());
    return { x: p.x, y: p.y, z: p.z };
  }

  //Plain-JSON copy: no functions, no THREE objects, typed/long arrays truncated, depth-limited.
  function _safe(v, depth){
    if(depth == null) depth = 4;
    if(v == null || typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return typeof v === 'number' ? r2(v) : v;
    if(typeof v === 'function') return undefined;
    if(depth <= 0) return '[…]';
    if(ArrayBuffer.isView(v)) return { typedArray: v.constructor.name, length: v.length, head: Array.prototype.slice.call(v, 0, 16).map(r2) };
    if(Array.isArray(v)){
      var out = [];
      for(var i = 0; i < Math.min(v.length, 64); i++) out.push(_safe(v[i], depth - 1));
      if(v.length > 64) out.push('… ' + (v.length - 64) + ' more');
      return out;
    }
    if(v.isObject3D || v.isMaterial || v.isBufferGeometry || v.isTexture || (typeof Node !== 'undefined' && v instanceof Node)) return '[' + (v.type || v.constructor.name) + ']';
    var o = {}, n = 0;
    for(var k in v){
      if(!Object.prototype.hasOwnProperty.call(v, k)) continue;
      if(n++ > 80){ o['…'] = 'truncated'; break; }
      var s = _safe(v[k], depth - 1);
      if(s !== undefined) o[k] = s;
    }
    return o;
  }

  //Every fall either source knows, in world units: {source, top[3], bottom[3], normal?, raw}.
  function _collect(d){
    var out = [];
    var sim = d && d.mapJson && d.mapJson.simulation;
    ((sim && sim.waterfalls) || []).forEach(function(f, i){
      if(f && f.top && f.bottom) out.push({ source: 'map.json', index: i, top: f.top, bottom: f.bottom, normal: f.normal || null, exported: f });
    });
    var S = _hooks().solve ? _hooks().solve() : null;
    if(S && S.waterfalls && S.vr){
      var kx = S.worldX / S.w, kz = S.worldZ / S.h, vr0 = S.vr[0], vs = S.vScale;
      S.waterfalls.forEach(function(f, i){
        var top = [(f.cx0 + 0.5) * kx, S.vr[0] + f.h0 * vs, (f.cy0 + 0.5) * kz];
        var bot = [(f.cx1 + 0.5) * kx, vr0 + f.h1 * vs, (f.cy1 + 0.5) * kz];
        var nrm = null;
        if(f.nx != null){ var nx = f.nx * kx, nz = f.ny * kz, nl = Math.sqrt(nx * nx + nz * nz) || 1; nrm = [nx / nl, nz / nl]; }
        out.push({ source: 'editor-solve', index: i, top: top, bottom: bot, normal: nrm, solve: f, S: S });
      });
    }
    return out;
  }

  function _dist(p, c){
    var dx = p[0] - c.x, dy = p[1] - c.y, dz = p[2] - c.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  //The editor solve at a world point: {bedY, waterY (null = dry), depthM, speedMs, Q}.
  function _solveAt(S, x, z){
    if(!S) return null;
    var cx = Math.floor(x / S.worldX * S.w), cy = Math.floor(z / S.worldZ * S.h);
    if(cx < 0 || cy < 0 || cx >= S.w || cy >= S.h) return null;
    var i = cy * S.w + cx, vr0 = S.vr[0], vs = S.vScale, dep = S.depth ? S.depth[i] : 0;
    return { bedY: S.bed ? r2(vr0 + S.bed[i] * vs) : null,
             waterY: (S.level && dep > 0) ? r2(vr0 + S.level[i] * vs) : null,
             depthM: r2(dep),
             speedMs: (S.velX && S.velZ) ? r2(Math.sqrt(S.velX[i] * S.velX[i] + S.velZ[i] * S.velZ[i])) : null,
             Q: S.discharge ? r2(S.discharge[i]) : null, type: S.type ? S.type[i] : null };
  }

  function _profile(d, ox, oz, ux, uz, from, to, step, S){
    var pts = [];
    for(var s = from; s <= to + 1e-9; s += step){
      var x = ox + ux * s, z = oz + uz * s, h = d.getHeightAt(x, z, NaN), a = _solveAt(S, x, z);
      pts.push([r2(s), r2(x), r2(z), h === h ? r2(h) : null,
                a ? a.bedY : null, a ? a.waterY : null, a ? a.depthM : null, a ? a.speedMs : null, a ? a.Q : null, a ? a.type : null]);
    }
    return { columns: ['alongM', 'x', 'z', 'groundY', 'solveBedY', 'waterY', 'depthM', 'speedMs', 'dischargeM3s', 'type'],
             from: from, to: to, stepM: step, points: pts };
  }

  //The editor solve's cells in a (2R+1)² window round a cell, as row-major arrays.
  function _gridWindow(S, d, cx, cy, R){
    cx = Math.round(cx); cy = Math.round(cy);     //carved sites carry fractional cells
    var w = S.w, h = S.h, vr0 = S.vr[0], vs = S.vScale, kx = S.worldX / w, kz = S.worldZ / h;
    var rows = { columns: ['cx', 'cy', 'x', 'z', 'bedY', 'levelY', 'depthM', 'speedMs', 'type', 'dischargeM3s', 'body'], cells: [] };
    for(var y = cy - R; y <= cy + R; y++){
      if(y < 0 || y >= h) continue;
      for(var x = cx - R; x <= cx + R; x++){
        if(x < 0 || x >= w) continue;
        var i = y * w + x, wx = (x + 0.5) * kx, wz = (y + 0.5) * kz;
        var bed = S.bed ? vr0 + S.bed[i] * vs : d.getHeightAt(wx, wz, NaN);
        var dep = S.depth ? S.depth[i] : 0;
        var lvl = (S.level && dep > 0) ? vr0 + S.level[i] * vs : null;
        var sp = (S.velX && S.velZ) ? Math.sqrt(S.velX[i] * S.velX[i] + S.velZ[i] * S.velZ[i]) : null;
        rows.cells.push([x, y, r2(wx), r2(wz), bed === bed ? r2(bed) : null, r2(lvl), r2(dep), r2(sp),
                         S.type ? S.type[i] : null, S.discharge ? r2(S.discharge[i]) : null, S.body ? S.body[i] : null]);
      }
    }
    return rows;
  }

  function _sceneRoot(d){
    if(typeof AFRAME !== 'undefined' && AFRAME.scenes && AFRAME.scenes[0]) return AFRAME.scenes[0].object3D;
    var o = d && d.parentObject3D;
    while(o && o.parent) o = o.parent;
    return o || null;
  }

  var WATERISH = /fall|nappe|sheet|cascade|curtain|plunge|spray|mist|foam|water|river|ocean/i;
  var SHEETISH = /fall|nappe|sheet|cascade|curtain/i;

  function _pathName(o){
    var names = [];
    for(var p = o; p && names.length < 6; p = p.parent) names.push((p.name || p.type || '?') + (p.el && p.el.id ? '#' + p.el.id : ''));
    return names.reverse().join(' / ');
  }

  var _all = false;
  function _sceneNear(d, top, bot, radius){
    var root = _sceneRoot(d), out = [];
    if(!root || typeof THREE === 'undefined') return out;
    var cx = (top[0] + bot[0]) / 2, cy = (top[1] + bot[1]) / 2, cz = (top[2] + bot[2]) / 2;
    var sphere = new THREE.Sphere(new THREE.Vector3(cx, cy, cz), radius);
    var box = new THREE.Box3(), v = new THREE.Vector3();
    root.updateMatrixWorld(true);
    root.traverse(function(o){
      if(!(o.isMesh || o.isPoints || o.isLine) || !o.geometry || !o.geometry.attributes || !o.geometry.attributes.position) return;
      var path = _pathName(o);
      var matName = o.material ? ((Array.isArray(o.material) ? o.material.map(function(m){ return m.name || m.type; }).join(',') : (o.material.name || o.material.type))) : '';
      var label = path + ' ' + matName + ' ' + Object.keys(o.userData || {}).join(' ');
      if(!_all && !WATERISH.test(label)) return;
      var g = o.geometry;
      if(!g.boundingBox) g.computeBoundingBox();
      if(!g.boundingBox) return;
      box.copy(g.boundingBox).applyMatrix4(o.matrixWorld);
      if(!box.intersectsSphere(sphere)) return;
      var rec = { path: path, type: o.type, material: matName, visible: o.visible,
                  vertexCount: g.attributes.position.count, instanced: !!o.isInstancedMesh,
                  worldBounds: { min: [r2(box.min.x), r2(box.min.y), r2(box.min.z)], max: [r2(box.max.x), r2(box.max.y), r2(box.max.z)] },
                  userData: _safe(o.userData, 2) };
      if((_all || SHEETISH.test(label)) && !o.isInstancedMesh && g.attributes.position.count <= 200000){
        var pos = g.attributes.position, n = pos.count, stride = Math.max(1, Math.ceil(n / 3000)), verts = [];
        for(var i = 0; i < n; i += stride){
          v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
          verts.push([r2(v.x), r2(v.y), r2(v.z)]);
        }
        rec.worldVertices = { stride: stride, points: verts };
        if(g.attributes.uv){
          var uv = g.attributes.uv, uvs = [];
          for(i = 0; i < n; i += stride) uvs.push([r2(uv.getX(i)), r2(uv.getY(i))]);
          rec.uvs = uvs;
        }
      }
      out.push(rec);
    });
    return out;
  }

  function _aWater(){
    var O = (typeof ARestlessOcean !== 'undefined') ? ARestlessOcean : null;
    if(!O) return { present: false };
    var out = { present: true, keys: Object.keys(O) };
    Object.keys(O).forEach(function(k){
      if(/fall|nappe|cascade|sheet/i.test(k)){
        try { out[k] = _safe(O[k], 3); } catch(e){ out[k] = 'unreadable: ' + e.message; }
      }
    });
    return out;
  }

  //--- markers ---------------------------------------------------------------------------------
  var _markers = [];
  ALand.debug.clearFallMarkers = function(){
    _markers.forEach(function(m){ if(m.parent) m.parent.remove(m); if(m.geometry) m.geometry.dispose(); });
    _markers = [];
  };
  function _draw(d, rec){
    var root = _sceneRoot(d);
    if(!root || typeof THREE === 'undefined') return;
    ALand.debug.clearFallMarkers();
    var ball = function(p, color){
      var m = new THREE.Mesh(new THREE.SphereGeometry(0.6, 12, 8), new THREE.MeshBasicMaterial({ color: color, depthTest: false }));
      m.position.set(p[0], p[1], p[2]); m.renderOrder = 9999; m.name = 'fall-debug-marker';
      root.add(m); _markers.push(m);
    };
    var line = function(a, b, color){
      var g = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(a[0], a[1], a[2]), new THREE.Vector3(b[0], b[1], b[2])]);
      var l = new THREE.Line(g, new THREE.LineBasicMaterial({ color: color, depthTest: false }));
      l.renderOrder = 9999; l.name = 'fall-debug-marker';
      root.add(l); _markers.push(l);
    };
    ball(rec.top, 0xff3030); ball(rec.bottom, 0x3060ff);
    line(rec.top, rec.bottom, 0x30ff60);
    if(rec.normal) line(rec.top, [rec.top[0] + rec.normal[0] * 10, rec.top[1], rec.top[2] + rec.normal[1] * 10], 0xffe030);
    var site = rec.exported && rec.exported.site;
    if(site){
      if(Array.isArray(site.lip) && site.lip.length === 2){
        ball(site.lip[0], 0xff40ff); ball(site.lip[1], 0xff40ff); line(site.lip[0], site.lip[1], 0xff40ff);
        if(site.normal){
          var c = [(site.lip[0][0] + site.lip[1][0]) / 2, site.lip[0][1], (site.lip[0][2] + site.lip[1][2]) / 2];
          line(c, [c[0] + site.normal[0] * 10, c[1], c[2] + site.normal[1] * 10], 0xff9020);   //orange = site heading
        }
      }
      if(site.pool && site.pool.centre) ball(site.pool.centre, 0xff40ff);
    }
  }

  ALand.debug.nearestFall = function(opts){
    opts = opts || {};
    var d = _director();
    if(!d){ console.warn('[a-land] nearestFall: no terrain director on this page'); return null; }
    var cam = _camPos(d);
    if(!cam){ console.warn('[a-land] nearestFall: no camera'); return null; }
    var all = _collect(d);
    if(!all.length){ console.warn('[a-land] nearestFall: no waterfalls (no water solve in the editor, and map.json has no simulation.waterfalls)'); return null; }
    all.forEach(function(f){ f.dist = _dist(f.top, cam); });
    all.sort(function(a, b){ return a.dist - b.dist; });
    //Prefer map.json (what a-water drew) when both sources know the same fall.
    var pick = all[Math.min(opts.index | 0, all.length - 1)];
    var twin = null;
    for(var i = 0; i < all.length; i++){
      var o = all[i];
      if(o === pick || o.source === pick.source) continue;
      if(Math.abs(o.top[0] - pick.top[0]) + Math.abs(o.top[2] - pick.top[2]) < 12){ twin = o; break; }
    }
    var exp = pick.source === 'map.json' ? pick : twin;
    var sol = pick.source === 'editor-solve' ? pick : twin;

    var top = pick.top, bot = pick.bottom;
    var tbx = bot[0] - top[0], tbz = bot[2] - top[2], run = Math.sqrt(tbx * tbx + tbz * tbz);
    var ux = run > 1e-6 ? tbx / run : 1, uz = run > 1e-6 ? tbz / run : 0;
    var nrm = (exp && exp.normal) || (sol && sol.normal) || null;
    var angle = nrm ? Math.acos(Math.max(-1, Math.min(1, nrm[0] * ux + nrm[1] * uz))) * 180 / Math.PI : null;
    var width = +((exp && exp.exported && exp.exported.width) || (sol && sol.solve && sol.solve.widthM) || 4);

    var out = {
      capturedAt: new Date().toISOString(),
      page: _hooks().director ? 'editor' : 'build',
      camera: { x: r2(cam.x), y: r2(cam.y), z: r2(cam.z) },
      picked: { source: pick.source, index: pick.index, distanceM: r2(pick.dist) },
      candidates: all.slice(0, 8).map(function(f){ return { source: f.source, index: f.index, distanceM: r2(f.dist), top: f.top.map(r2), bottom: f.bottom.map(r2) }; }),
      exported: exp ? _safe(exp.exported, 6) : 'not in map.json (not exported since this solve? compile/export to write it)',
      solve: sol ? _safe(sol.solve, 5) : 'no editor solve on this page',
      derived: {
        top: top.map(r2), bottom: bot.map(r2),
        groundAtTop: r2(d.getHeightAt(top[0], top[2], NaN)), groundAtBottom: r2(d.getHeightAt(bot[0], bot[2], NaN)),
        horizontalRunM: r2(run), dropM: r2(top[1] - bot[1]),
        faceSlopeDeg: r2(Math.atan2(top[1] - bot[1], run) * 180 / Math.PI),
        normal: nrm ? nrm.map(function(x){ return +x.toFixed(4); }) : null,
        topToBottomDir: [+ux.toFixed(4), +uz.toFixed(4)],
        normalVsTopToBottomDeg: r2(angle)
      },
      profiles: {},
      grid: null, scene: [], aWater: _aWater()
    };
    var SS = sol && sol.S;
    out.profiles.alongTopToBottom = _profile(d, top[0], top[2], ux, uz, -40, run + 15, 1, SS);
    if(nrm) out.profiles.alongNormal = _profile(d, top[0], top[2], nrm[0], nrm[1], -40, Math.max(25, run + 10), 1, SS);
    var ax = nrm ? -nrm[1] : -uz, az = nrm ? nrm[0] : ux, half = width / 2 + 10;
    //Across the TREAD a metre behind the lip (the top point itself sits on the face).
    var bx = top[0] - (nrm ? nrm[0] : ux), bz = top[2] - (nrm ? nrm[1] : uz);
    out.profiles.acrossLip = _profile(d, bx, bz, ax, az, -half, half, 1, SS);
    if(sol && sol.S){
      var f = sol.solve;
      out.grid = { note: 'editor solve cells round the lip and the foot (levelY null = dry)',
                   lip: _gridWindow(sol.S, d, f.cx0, f.cy0, 10), foot: _gridWindow(sol.S, d, f.cx1, f.cy1, 6) };
    }
    _all = !!opts.allMeshes;
    try { out.scene = _sceneNear(d, top, bot, Math.max(30, run + 20, top[1] - bot[1] + 20)); }
    catch(e){ out.scene = 'scene scan failed: ' + e.message; }

    if(opts.draw) _draw(d, { top: top, bottom: bot, normal: nrm, exported: exp && exp.exported });
    if(opts.download !== false){
      try {
        var blob = new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'fall-debug-' + Math.round(top[0]) + '_' + Math.round(top[2]) + '.json';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function(){ URL.revokeObjectURL(a.href); }, 5000);
      } catch(e){ console.warn('[a-land] nearestFall: download failed, the object is returned instead', e); }
    }
    console.info('[a-land] nearestFall: ' + pick.source + ' #' + pick.index + ', ' + out.picked.distanceM +
                 ' m away; heading vs top→bottom ' + out.derived.normalVsTopToBottomDeg + '°; ' +
                 (Array.isArray(out.scene) ? out.scene.length : 0) + ' water-ish mesh(es) nearby');
    return out;
  };
})();
