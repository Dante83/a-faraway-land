//layer-bridge/lighting-bake.js — The lighting (GI/probe) bake.
//
//One of the editor/src/layer-bridge/*.js parts (load order: editor/index.html). Names shared
//between parts go through the private namespace LBP (= ALandEditor._layerBridge); see layer-bridge/core.js.


(function(){
  var B = window.ALandEditor;
  if(!B || !B.layers){ console.warn('[a-faraway-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-faraway-land editor] layer-bridge: layer namespace missing'); return; }
  var LBP = B._layerBridge = B._layerBridge || {};

  //--- lighting bake (round 2) -------------------------------------------------
  //Bake static lights + GI sources into an SH-L2 probe grid (objects) and a terrain
  //surface field (irradiance lightmap + AO + bent normal + sky visibility). Same rails as
  //the acoustic bake: uniform LOD-0 heights, placed objects as solid boxes, a painted-
  //surface sampler pre-flattened for the worker. Derived artifact — stashed on
  //B._lightingBake, written next to the tiles at Bake & Export, always rebuildable.

  //Diffuse albedo of the painted ground at (wx,wz): the blend of every material's colour
  //under the splat mask. This is what decides the COLOUR of the bounce — red rock throws
  //red light — so it reads the same material list the terrain shader renders from.
  function _surfaceAlbedoAt(wx, wz){
    var d = B.director, LB = ALand.runtime.terrain && ALand.runtime.terrain.LightBake;
    if(!d || !d.getMaterialMaskAt || !LB) return null;
    var mask = d.getMaterialMaskAt(wx, wz);
    if(!mask) return null;
    var mats = (d.mapJson && d.mapJson.materials) || [];
    if(!B._matAlbedo || B._matAlbedo._src !== mats){
      var byName = {_src: mats};
      for(var i = 0; i < mats.length; i++){
        var m = mats[i];
        if(!m || !m.name) continue;
        //An imported material's average colour if it has one, else the neutral ground.
        byName[m.name] = _hex01(m.albedoColor || m.color) || LB.DEFAULT_ALBEDO;
      }
      B._matAlbedo = byName;
    }
    var r = 0, g = 0, b = 0, wSum = 0;
    for(var name in mask){
      var wgt = mask[name]; if(!(wgt > 0)) continue;
      var c = B._matAlbedo[name] || LB.DEFAULT_ALBEDO;
      r += c[0] * wgt; g += c[1] * wgt; b += c[2] * wgt;
      wSum += wgt;
    }
    if(!(wSum > 0)) return null;
    return [r / wSum, g / wSum, b / wSum];
  }
  function _hex01(hex){
    if(typeof hex !== 'string' || !hex) return null;
    var h = hex.replace('#', '');
    if(h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    if(h.length !== 6 || /[^0-9a-fA-F]/.test(h)) return null;
    return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255];
  }

  //Every placed light, world-Y resolved (the bake is pure — it cannot call getHeightAt).
  //An attached light rides its parent object, exactly as LightInstancer places it.
  function _gatherBakeLights(){
    var d = B.director, plan = LBP._buildLightingPlan(), out = [];
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        var pos = null;
        if(inst.attach) pos = ALand.core.lights.resolveAttached(inst, LBP._resolveLightAttach(inst.attach.layerId, inst.attach.instanceId));
        var rec = {};
        for(var k in inst) rec[k] = inst[k];
        if(pos){
          //Resolved for good: a build has no objects fold to ride, so the shipped record is a
          //plain light at the spot (ground-relative, so the runtime's re-seat keeps it right),
          //aimed as its parent turned it.
          rec.x = pos.x; rec.z = pos.z; rec.y = pos.y;
          rec.rotationY = (inst.rotationY || 0) + (pos.dYaw || 0);
          if(rec.yMode !== 'absolute'){
            rec.yOffset = pos.y - ((d && d.getHeightAt) ? d.getHeightAt(pos.x, pos.z) : 0);
          } else rec.yAbs = pos.y;
          rec.attach = null;
        }
        else if(inst.yMode === 'absolute') rec.y = inst.yAbs || 0;
        else rec.y = ((d && d.getHeightAt) ? d.getHeightAt(inst.x, inst.z) : 0) + (inst.yOffset || 0);
        out.push(rec);
      }
    }
    return out;
  }

  //Placed objects as solid boxes + their albedo (they occlude light AND bounce it).
  //WHAT THE BAKE ACTUALLY SAW. A light that ends up contributing nothing is almost never a
  //tracing bug — it is a light the bake either never received (dynamic, keepLive, conditional)
  //or received with a shape and a radiance nobody expected (a GI source silently defaulting to
  //a 1 m sphere at 100 nits, say, when the inspector's own Intensity slider edits a DIFFERENT
  //field). Neither is visible from a screenshot, and neither shows up in the peak-irradiance
  //number except as "dark". So the bake says it out loud, every time.
  function _logEmitterCensus(emitters, lights){
    var i, e, took = {};
    for(i = 0; i < (emitters || []).length; i++){
      e = emitters[i];
      var L = Math.max(e.r, e.g, e.b);
      var shape = (e.type === 'quad' || e.type === 'disc') ? e.area.toFixed(1) + ' m² panel'
                : e.type === 'sphere' ? 'r=' + e.radius.toFixed(2) + ' m sphere'
                : e.type;
      console.log('[a-faraway-land lighting bake]   ✓ "' + e.id + '" ' + e.type + '/' + e.mode +
                  ' · ' + shape + ' · radiance ' + L.toFixed(1) +
                  ' · at (' + e.x.toFixed(0) + ', ' + e.y.toFixed(0) + ', ' + e.z.toFixed(0) + ')' +
                  ' · cull ' + (e.cull || 0).toFixed(0) + ' m' +
                  ' · shadow ' + (e.shadow !== false ? 'on' : 'OFF'));
      took[String(e.id).split(':')[0]] = 1;
    }
    //And the ones it declined — the silent hole. The rules (and this copy) live in
    //core/lights.bakeRole(); a light that SHOULD have entered but produced no emitter
    //falls through to the shape/intensity hint, which is the genuinely surprising case.
    for(i = 0; i < (lights || []).length; i++){
      var l = lights[i];
      if(!l || took[l.id]) continue;
      var role = ALand.core.lights.bakeRole(l);
      var why = (role.role === 'baked' || role.role === 'both')
              ? 'not baked (no emitter built — check its shape/intensity)'
              : role.reason;
      console.warn('[a-faraway-land lighting bake]   ✗ "' + l.id + '" ' + (l.lightKind === 'gi' ? 'GI/' + ((l.gi && l.gi.shape) || '?') : l.kind) +
                   ' → ' + why);
    }
  }

  function _gatherLightBoxes(){
    var d = B.director, out = [], byAsset = {};
    var plan = LBP._buildObjectPlan();
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        var a = (B.objects && B.objects.getAsset) ? B.objects.getAsset(inst.assetId) : null;
        if(!a || !a.size) continue;
        var sA = ALand.runtime.ObjectLibrary.scaleAxesOf(inst);
        var cfg = a.config || {};
        //An asset's bounding box is what the bake gets to trace, and a tree's box is mostly
        //air — bake it as an opaque brick and a scattered wood turns the ground under it into
        //a bunker (ao/skyVis → 0, and those two occlude the AMBIENT, so the forest floor goes
        //black while the canopy stays lit). `occlusion` lets the asset say what it is —
        //ONE definition, shared with the real-time shadow cutout (ObjectLibrary.occlusionOf).
        var occ = ALand.runtime.ObjectLibrary.occlusionOf(cfg), ms = ALand.runtime.ObjectLibrary.metricSizeOf(a);
        var box = {
          //The instance's id rides through the bake so its OWN sky samples (LightBake objectSky)
          //can be matched back to it at runtime (lighting-objects.json).
          id: inst.id,
          x: inst.x, z: inst.z,
          y: (d && d.getHeightAt) ? d.getHeightAt(inst.x, inst.z) + (inst.yOffset || 0) : null,
          yaw: inst.rotationY || 0,
          sx: ms.x * sA[0], sy: ms.y * sA[1], sz: ms.z * sA[2],   //(as drawn: config.scale, Z-up stood up)
          albedo: _hex01(cfg.albedoColor || null),
          occlusion: occ
        };
        out.push(box);
        //A GI 'mesh' source names an ASSET; the bake needs every instance of it.
        (byAsset[inst.assetId] = byAsset[inst.assetId] || []).push(box);
      }
    }
    return {boxes: out, byAsset: byAsset};
  }

  //How many lights would actually enter a bake right now (drives the panel's copy before
  //you press the button). Mirrors LightBake's own emitter rules — see core/lights.js.
  B.lightingBakeCounts = function(){
    var lights = _gatherBakeLights(), statics = 0, gi = 0;
    for(var i = 0; i < lights.length; i++){
      //'baked' (GI sources + static area panels) is what the bake calls a full emitter;
      //'both' (static point/spot) contributes bounce only. Roles from core/lights.bakeRole().
      var role = ALand.core.lights.bakeRole(lights[i]).role;
      if(role === 'baked') gi++;
      else if(role === 'both') statics++;
    }
    var LB = ALand.runtime.terrain && ALand.runtime.terrain.LightBake;
    var size = B.getWorldSize && B.getWorldSize();
    var probes = 0;
    if(LB && size){
      //THE BAKE'S OWN sizing rule (LightBake.probeDims), not a mirror of it — a hand copy
      //here drifted twice (a flat maxProbeLayers, then the encoding's storage envelope in
      //place of the real relief). The terrain layout's layer count is fixed, so no relief
      //is needed; the box layout would want it, and gets the encoding as a stand-in.
      var P = LB.resolveQuality({quality: (B.ui && B.ui.lightingBakeQuality) || 'medium'});
      var vr = B.director ? ALand.core.heightEncoding(B.director.mapJson) : null;
      var D = LB.probeDims(size[0], size[1], P, vr ? Math.max(0, +vr[1] - +vr[0]) + P.headroom : 0);
      probes = D.nx * D.ny * D.nz;
    }
    return {statics: statics, gi: gi, probes: probes};
  };

  //Fingerprint of every LIGHTING-relevant input: geometry (terrain/objects reshape the
  //voxel world), materials (albedo tints the bounce), AND the lighting layers themselves —
  //unlike sound, moving a light DOES invalidate the bake.
  function _lightingFingerprint(){
    var parts = [], stack = B.layers && B.layers._stack;
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind === 'sound' || l.kind === 'water' || l.kind === 'paths') continue;
      parts.push(l.id + ':' + ((l.opLog && l.opLog.ops) ? l.opLog.ops.length : 0) + ':' + (l.visible ? 1 : 0));
    }
    var mats = (B.director && B.director.mapJson && B.director.mapJson.materials) || [];
    for(var m = 0; m < mats.length; m++){
      var mt = mats[m] || {};
      parts.push(mt.name + '|' + (mt.albedoColor || mt.color || ''));
    }
    var size = B.getWorldSize && B.getWorldSize();
    if(size) parts.push('w' + size[0] + 'x' + size[1]);
    return parts.join(';');
  }
  B._lightingBakeStale = function(){
    return !!(B._lightingBake && B._lightingBake.fingerprint !== _lightingFingerprint());
  };

  //Run the lighting bake against the LIVE world. params → LightBake params + optional
  //{ resolution } (height-grid input size; default 512). Promise<result|null>, stashed on
  //B._lightingBake. THIS is the function rightpanel's "Bake Lighting" button waits for —
  //its presence is what flips the panel out of its round-2 "not wired yet" copy.
  B.generateLightingBake = function(params, onProgress){
    if(B._lightingBakePromise) return B._lightingBakePromise;
    var d = B.director;
    if(!d || !B.heightReady || !B.heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    var Bake = ALand.runtime.terrain && ALand.runtime.terrain.LightBake;
    if(!Bake){ console.warn('[a-faraway-land editor] LightBake not loaded'); return Promise.resolve(null); }
    var bakeFp = _lightingFingerprint();
    //One dial (draft/medium/high/ultra) expands into the whole param set; anything the caller
    //pins explicitly still wins. See LightBake.QUALITY.
    params = Bake.resolveQuality(params);
    //The height grid IS the geometry the bake's rays hit (LightBake traces the heightfield
    //directly now — there is no voxel staircase in between), so this number is the resolution
    //of every shadow edge it draws. 512 over a 4 km world means an 8 m terrain.
    var n = (params.resolution | 0) || 1024;
    var bakeT0 = Date.now();
    var vr = ALand.core.heightEncoding(d.mapJson);

    var simProgress = onProgress ? function(frac, phase){ onProgress(0.15 + 0.85 * frac, phase); } : null;
    var bakeLights = null;                 //kept for the census below (what the bake was HANDED)
    var p = B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.15, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] lighting bake: no height sampled (terrain not streamed?)'); return null; }
        var albedoGrid = Bake.sampleAlbedoGrid(_surfaceAlbedoAt, 256, size[0], size[1]);
        var g = _gatherLightBoxes();
        var lights = bakeLights = _gatherBakeLights();
        return _runLightBake(grid, albedoGrid, g.boxes, g.byAsset, lights);
      })
      .then(function(res){
        if(res){
          //Field census, always logged: a bake that darkens the world is either bad FIELDS
          //(ao/skyVis collapsed) or a bad SHADER read, and these two lines say which — no
          //guessing from a screenshot.
          var S = res.surface, N = S.n * S.n, i;
          var aoMin = 1, aoSum = 0, svMin = 1, svSum = 0, irrMax = 0;
          for(i = 0; i < N; i++){
            if(S.ao[i] < aoMin) aoMin = S.ao[i];
            if(S.skyVis[i] < svMin) svMin = S.skyVis[i];
            aoSum += S.ao[i]; svSum += S.skyVis[i];
            //All three channels: a blue light peaks in B, and scanning only R reported it dark.
            if(S.irrR[i] > irrMax) irrMax = S.irrR[i];
            if(S.irrG[i] > irrMax) irrMax = S.irrG[i];
            if(S.irrB[i] > irrMax) irrMax = S.irrB[i];
          }
          console.log('[a-faraway-land lighting bake] surface ' + S.n + '² — ao mean ' + (aoSum / N).toFixed(3) +
                      ' (min ' + aoMin.toFixed(3) + ') · skyVis mean ' + (svSum / N).toFixed(3) +
                      ' (min ' + svMin.toFixed(3) + ') · peak irradiance ' + irrMax.toFixed(2) + ' lx');
          //Quality + wall time, so the dial can be turned on evidence instead of vibes.
          res.stats.quality = params.quality || 'medium';
          res.stats.ms = Date.now() - bakeT0;
          console.log('[a-faraway-land lighting bake] emitters:', res.stats.statics, 'bounce-only,', res.stats.gi,
                      'fully-baked · terrain ' + res.stats.heightGrid + ' (' + res.stats.terrainCellM.toFixed(2) + 'm/cell)' +
                      (res.stats.objectCount ? ' · ' + res.stats.objectCount + ' objects (exact boxes)' : '') +
                      ' · probes ' + res.stats.probes +
                      ' · ' + res.stats.quality + ' in ' + (res.stats.ms / 1000).toFixed(1) + 's');
          _logEmitterCensus(res.emitters, bakeLights);
          //`lights` is stashed alongside the result because lights.json must describe the
          //SAME world the tiles describe: these are the gathered records with world-Y already
          //resolved (attachments followed, yMode applied) — exactly what the tracer saw.
          //Re-gathering at export time would re-read live authoring state that may have moved
          //since, and ship a manifest that disagrees with the baked pixels.
          B._lightingBake = {result: res, bakedAt: Date.now(), fingerprint: bakeFp,
                             stats: res.stats, lights: bakeLights || []};
          //The viewport adopts it immediately: terrain lightmap + the area lights the bake
          //has now taken over (they must leave the live scene, or we double-count them).
          B._applyLightingBake(res);
          if(B.onChange) B.onChange();
        }
        return res;
      });
    p = p.then(function(r){ B._lightingBakePromise = null; return r; },
               function(e){ B._lightingBakePromise = null; throw e; });
    B._lightingBakePromise = p;
    return p;

    function _runLightBake(grid, albedoGrid, boxes, byAsset, lights){
      if(typeof Worker === 'undefined') return _inline(grid, albedoGrid, boxes, byAsset, lights);
      return new Promise(function(resolve){
        var worker;
        try { worker = new Worker('/editor/src/light-bake-worker.js'); }
        catch(err){ console.warn('[a-faraway-land editor] light-bake worker spawn failed, running inline:', err); resolve(_inline(grid, albedoGrid, boxes, byAsset, lights)); return; }
        worker.onmessage = function(ev){
          var m = ev.data || {};
          if(m.type === 'progress'){ if(simProgress) simProgress(m.frac, m.phase); return; }
          if(m.type === 'error'){ console.error('[a-faraway-land editor] lighting bake failed:', m.message); worker.terminate(); resolve(null); return; }
          if(m.type === 'done'){ worker.terminate(); resolve(m.result || null); }
        };
        worker.onerror = function(err){ console.error('[a-faraway-land editor] light-bake worker error:', err.message); worker.terminate(); resolve(null); };
        worker.postMessage(
          {cmd: 'bake', grid: grid, w: n, h: n, worldX: size[0], worldZ: size[1],
           verticalRange: vr, objects: boxes, meshBoxes: byAsset, lights: lights,
           albedoGrid: albedoGrid, params: params},
          [grid.buffer, albedoGrid.r.buffer, albedoGrid.g.buffer, albedoGrid.b.buffer]);
      });
    }
    function _inline(grid, albedoGrid, boxes, byAsset, lights){
      return Bake.run({grid: grid, w: n, h: n, worldX: size[0], worldZ: size[1],
                       verticalRange: vr, objects: boxes, lights: lights,
                       meshInstances: function(id){ return byAsset[id] || []; },
                       albedoGrid: albedoGrid, params: params, onProgress: simProgress});
    }
  };

  //Adopt a bake into the live viewport. Two halves, and the second is the one that keeps
  //the maths honest: the static AREA lights the bake just absorbed must LEAVE the live
  //scene (LightInstancer re-syncs, and its emitter rule drops them), or their unshadowed
  //LTC direct would sit on top of the shadowed direct we just baked.
  B._applyLightingBake = function(res){
    B.ui = B.ui || {};
    //A fresh bake shows itself: it IS the scene's lighting now, not an optional overlay.
    //(The checkbox then turns it back off for an A/B look.)
    if(res && B.ui.lightingBakePreview === undefined) B.ui.lightingBakePreview = true;
    if(B.director && B.director.setLightingBake) B.director.setLightingBake(res || null);
    if(B.director && B.director.setLightingBakePreview) B.director.setLightingBakePreview(B.ui.lightingBakePreview !== false);
    if(ALand.runtime.ObjectMaterial && ALand.runtime.ObjectMaterial.setProbePreview)
      ALand.runtime.ObjectMaterial.setProbePreview(B.ui.lightingBakePreview !== false);
    LBP._scheduleLightingRecompute();
  };

  //Preview toggle (the panel's checkbox): show/hide the baked contribution in the viewport.
  B.setLightingBakePreview = function(on){
    B.ui = B.ui || {};
    B.ui.lightingBakePreview = !!on;
    if(B.director && B.director.setLightingBakePreview) B.director.setLightingBakePreview(!!on);
    //Objects don't read the terrain's lightmap — they read the SH probe volume, which is a
    //different uniform on a different material. Gating only the terrain left the bake half
    //on: objects stayed baked with the preview off, so the A/B this checkbox exists to make
    //was lying in one direction.
    if(ALand.runtime.ObjectMaterial && ALand.runtime.ObjectMaterial.setProbePreview)
      ALand.runtime.ObjectMaterial.setProbePreview(!!on);
    LBP._scheduleLightingRecompute();
    if(B.onChange) B.onChange();
  };

  //--- public read-out for the UI --------------------------------------------------
  //The UI reads this part's state through these, never through B._fields directly.
  B.getLightingBake = function(){ return B._lightingBake || null; };
})();
