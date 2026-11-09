//layer-bridge/ambience.js — Acoustic probe bake, painted ambient-bed regions and their overlay.
//
//One of the editor/src/layer-bridge/*.js parts (load order: editor/index.html). Names shared
//between parts go through the private namespace LBP (= ALandEditor._layerBridge); see layer-bridge/core.js.


(function(){
  var B = window.ALandEditor;
  if(!B || !B.layers){ console.warn('[a-faraway-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-faraway-land editor] layer-bridge: layer namespace missing'); return; }
  var LBP = B._layerBridge = B._layerBridge || {};

  //--- acoustic probe bake (Sound ▸ derived, echo-engine contract) -------------
  //Bake the world's acoustics into echo-engine's frozen probe field (SoundProbeBake):
  //terrain heights via the same uniform LOD-0 assembly the erosion bake uses, placed
  //objects as absorbing boxes, painted-surface absorption via getMaterialMaskAt. Runs in
  //a Web Worker (sound-probe-worker.js) so the editor stays live; falls back inline.
  //The result is a DERIVED artifact (like insolation): stashed on B._acousticBake and
  //written next to soundscape.json at Bake & Export — never precious, always rebuildable.

  //Blend the painted-material mask at (wx,wz) into one full acoustic struct
  //{ absorption:{low,mid,high}, scattering, transmission:{low,mid,high} } — the ABRDF-lite
  //surface the bake's bounce/transmission census consumes.
  function _surfaceAcousticsAt(wx, wz){
    var d = B.director, AC = ALand.core && ALand.core.acoustics;
    if(!d || !d.getMaterialMaskAt || !AC || !AC.resolveAcoustics) return null;
    var mask = d.getMaterialMaskAt(wx, wz);
    if(!mask) return null;
    var mats = (d.mapJson && d.mapJson.materials) || [];
    if(!B._matByName || B._matByName._src !== mats){
      var byName = { _src: mats };
      for(var i = 0; i < mats.length; i++) if(mats[i] && mats[i].name) byName[mats[i].name] = mats[i];
      B._matByName = byName;
    }
    var aL = 0, aM = 0, aH = 0, sc = 0, tL = 0, tM = 0, tH = 0, wSum = 0;
    for(var name in mask){
      var wgt = mask[name]; if(!(wgt > 0)) continue;
      var ac = AC.resolveAcoustics(B._matByName[name]);
      aL += ac.absorption.low * wgt; aM += ac.absorption.mid * wgt; aH += ac.absorption.high * wgt;
      sc += ac.scattering * wgt;
      tL += ac.transmission.low * wgt; tM += ac.transmission.mid * wgt; tH += ac.transmission.high * wgt;
      wSum += wgt;
    }
    if(!(wSum > 0)) return null;
    return {
      absorption:   { low: aL / wSum, mid: aM / wSum, high: aH / wSum },
      scattering:   sc / wSum,
      transmission: { low: tL / wSum, mid: tM / wSum, high: tH / wSum }
    };
  }

  //Every visible placed object as an acoustic box: asset bounds × instance scale, yaw-rotated,
  //resting on the live surface (+ yOffset). Acoustics come from ObjectLibrary.acousticsOf —
  //the ONE definition of how an asset sounds — and an asset that resolves to null is
  //acoustically TRANSPARENT and contributes no box at all, so a fern doesn't wall off a room.
  var FOLIAGE_FILL = 0.04;
  function _gatherAcousticBoxes(){
    var d = B.director, OL = ALand.runtime.ObjectLibrary, out = [];
    var plan = LBP._buildObjectPlan();
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        var a = (B.objects && B.objects.getAsset) ? B.objects.getAsset(inst.assetId) : null;
        if(!a || !a.size) continue;
        var ac = OL.acousticsOf(a.config);
        if(!ac) continue;                       //acoustically transparent — not an occluder
        var sA = OL.scaleAxesOf(inst), ms = OL.metricSizeOf(a);
        var box = {
          x: inst.x, z: inst.z,
          y: (d && d.getHeightAt) ? d.getHeightAt(inst.x, inst.z) + (inst.yOffset || 0) : null,
          yaw: inst.rotationY || 0,
          sx: ms.x * sA[0], sy: ms.y * sA[1], sz: ms.z * sA[2],   //(as drawn: config.scale, Z-up stood up)
          acoustics: ac
        };
        //A tree's box is its whole crown, which is mostly AIR. Only FOLIAGE_FILL of the depth
        //a sightline crosses counts as leaves (echo LineOfSight `fill`), so ~12 m through an
        //elm is ~0.5 m of hedge — a soft treble cut — rather than a soundproof wall. Same
        //solid/foliage call the light bake makes (occlusionOf), so a tree is leaves to both.
        if(OL.occlusionOf(a.config) === 'foliage') box.fill = FOLIAGE_FILL;
        out.push(box);
      }
    }
    return out;
  }

  //Exposed for the live audition's line-of-sight: the same boxes the bake voxelizes, so a
  //wall you can see between you and a source is the same wall echo tests against.
  B.getAcousticBoxes = _gatherAcousticBoxes;

  //--- painted ambient-bed regions ------------------------------------------------------
  //Beds ride the SAME op log as emitters (ObjectCompositor ignores op kinds it doesn't know),
  //so a painted region gets undo, history and save for free — the water dry-zone and navmesh
  //idiom, third time out. The bed's id travels in the payload as `regionId`, which is what
  //lets one sound layer hold several independently-painted beds.
  //`brush` carries the stroke's own shape — hardness, squareness, tip, strength. SOFTNESS IS
  //PER STROKE, not per layer: the old layer-wide "edge softness" re-feathered every stroke on
  //the layer at once, so a hard cave mouth and a soft forest fringe could never coexist.
  //Layer OPACITY is the layer-level control, and it always was the right one — it sets how
  //strongly the bed sits in the mix against the layers under it.
  B._fileSoundPaintStroke = function(layerId, dabs, radiusM, erase, brush){
    if(!dabs || !dabs.length || layerId == null) return false;
    var payload = { radius: radiusM, dabs: dabs };
    if(brush){
      //Only write what differs from the default, so an untouched brush files exactly the
      //stroke it always did and old op logs stay comparable.
      if(brush.hardness) payload.hardness = brush.hardness;
      if(brush.squareness) payload.squareness = brush.squareness;
      if(brush.tipId) payload.tipId = brush.tipId;
      if(brush.strength != null && brush.strength !== 1) payload.strength = brush.strength;
      //A brush-shaped stroke must SAY so, or it falls back to the legacy feather band and the
      //cursor ring stops telling the truth about a fully-soft (hardness 0) brush.
      if(payload.hardness == null && !payload.tipId) payload.hardness = 0;
    }
    var op = L.Operation({
      layerId: layerId, kind: 'paint',
      toolId: erase ? 'bedPaintErase' : 'bedPaint',
      payload: payload
    });
    B.layers.recordStroke(layerId, op);
    if(B.layers._bump) B.layers._bump();
    if(B._updateBedPaintOverlay) B._updateBedPaintOverlay();
    LBP._scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Every bed-paint op on ONE bed layer, oldest first (order matters — a later erase must
  //win). "Which bed am I painting?" is now answered the way every other tool answers it:
  //the layer. That's the whole point of the restructure, and it's why the op no longer
  //carries a regionId.
  function _bedPaintOps(layerId){
    var l = B.layers._stack.find(layerId);
    if(!l || !l.opLog) return [];
    var ops = l.opLog.ops, out = [];
    for(var j = 0; j < ops.length; j++){
      var op = ops[j];
      if(op.kind !== 'paint') continue;
      if(op.toolId !== 'bedPaint' && op.toolId !== 'bedPaintErase') continue;
      out.push(op);
    }
    return out;
  }

  //Bucket: cover the whole layer in one undoable op. Filed as a normal paint op with `fill`
  //instead of dabs, so it orders against the strokes around it — a later erase still cuts a
  //hole in it, which a layer-level "audible everywhere" flag could never express.
  B._fileSoundFill = function(layerId, erase, strength){
    if(layerId == null) return false;
    var payload = { fill: true };
    if(strength != null && strength !== 1) payload.strength = strength;
    var op = L.Operation({
      layerId: layerId, kind: 'paint',
      toolId: erase ? 'bedPaintErase' : 'bedPaint',
      payload: payload
    });
    B.layers.recordStroke(layerId, op);
    if(B.layers._bump) B.layers._bump();
    if(B._updateBedPaintOverlay) B._updateBedPaintOverlay();
    LBP._scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Imported brush tips for the bed rasterizer. PaintRaster is pure (no DOM), so a decoded tip
  //has to be handed in; the editor already owns the decode cache for terrain/texture tips and
  //this is the same resolver, so a tip painted with is the tip replayed with.
  //Also hands in the grid-asset resolver: a World-workspace push files a bed op carrying a
  //frozen value grid + its painted weight (payload.srcId / weightId), and PaintRaster is pure.
  function _bedTipOpts(){
    return {
      resolveTip: B._resolveTip || null,
      resolveGrid: function(id){ return (B._bakeAssets && id) ? B._bakeAssets[id] || null : null; }
    };
  }
  B._bedTipOpts = _bedTipOpts;
  B._bedPaintOps = _bedPaintOps;

  //Every visible bed LAYER, bottom-to-top (stack order is reversed: layers[0] is topmost).
  //Visibility-gated like every other painted layer, so hiding a bed silences it.
  function _bedLayers(){
    if(B.layers._healBedMaskIds) B.layers._healBedMaskIds();
    var stack = B.layers._stack, layers = stack.layers, out = [];
    for(var i = layers.length - 1; i >= 0; i--){
      var l = layers[i];
      if(l.kind !== 'bed' || !l.visible || !LBP._ancestorsVisible(stack, l)) continue;
      if(!l.bed || !l.bed.params || l.bed.params.maskId == null) continue;
      out.push(l);
    }
    return out;
  }
  B._bedLayers = _bedLayers;

  //--- linked masks ------------------------------------------------------------------------
  //A bed (or any Ambience folder above it) can link a library mask, like every other layer.
  //The rule ("mask limits paint"): the mask MULTIPLIES the painted coverage, and a bed with no
  //paint at all but an active mask plays wherever the mask is white — so a mask alone can
  //define a region. Overlay, minimap, audition and export all go through _bedCoverage /
  //_bedWeight, so the four can never disagree about where a bed plays.
  function _bedRefs(l){
    var refs = [], stack = B.layers._stack, guard = 0;
    if(!B.masks) return refs;
    for(var n = l; n && guard++ < 64; n = n.parentId ? stack.find(n.parentId) : null){
      if(L.maskRefActive(n.maskRef) && B.masks.get(n.maskRef.id)) refs.push(n.maskRef);
    }
    return refs;
  }
  //Gate weights over a rect, sampled at rasterF32's CELL CENTRES (refTileWorld samples the
  //rect's edges, so the rect is pulled in half a cell — otherwise the mask sits half a texel
  //off the paint it multiplies). null = no linked mask.
  function _bedWeight(l){
    var refs = _bedRefs(l);
    if(!refs.length) return null;
    return function(ox, oz, spanX, spanZ, w, h){
      var cx = spanX / w, cz = spanZ / h, out = null;
      for(var r = 0; r < refs.length; r++){
        var t = B.masks.refTileWorld(refs[r], ox + cx / 2, oz + cz / 2, spanX - cx, spanZ - cz, w, h);
        if(!t) continue;
        if(!out){ out = new Float32Array(t); continue; }      //copy: the mask tile is cached
        for(var i = 0; i < out.length; i++) out[i] *= t[i];
      }
      return out;
    };
  }
  //A bed's coverage at w×h over [ox, ox+spanX]×[oz, oz+spanZ], 0..1, or null when empty.
  function _bedCoverage(l, w, h, ox, oz, spanX, spanZ){
    var ops = _bedPaintOps(l.id), weight = _bedWeight(l), p = l.bed.params;
    var g = ops.length ? ALand.runtime.tools.PaintRaster.rasterF32(ops, 'bedPaintErase', w, h, ox, oz, spanX, spanZ, p.featherM, _bedTipOpts()) : null;
    if(!g){ if(!weight) return null; g = new Float32Array(w * h).fill(1); }
    var wt = weight ? weight(ox, oz, spanX, spanZ, w, h) : null;
    if(wt) for(var i = 0; i < g.length; i++) g[i] *= wt[i];
    return g;
  }
  B._bedCoverage = _bedCoverage;

  //The resolved playlist/stream a bed layer plays, or null. One helper so the overlay, the
  //minimap, the layer subtitle and the export all agree about what a bed IS.
  function _bedEntry(layer){
    return (B.ambience && B.ambience.forLayer) ? B.ambience.forLayer(layer) : null;
  }
  B._bedEntry = _bedEntry;

  //The colour a bed paints in, as '#rrggbb' — from its playlist, falling back to the legacy
  //hue wheel for a bed with nothing assigned yet.
  function _bedColor(layer){
    var p = layer && layer.bed && layer.bed.params;
    return ALand.runtime.layers.bedColor(p, _bedEntry(layer));
  }
  B._bedColor = _bedColor;

  //…and as [r,g,b] 0-255, for the canvas overlays. Hex rather than hue because the curated
  //palette is deliberately desaturated in places — Cave is a near-grey — and a hue-only
  //encoding forces every swatch back to full saturation, so a cave region would paint blue.
  function _bedRgb(layer){
    var hex = _bedColor(layer);
    return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
  }
  B._bedRgb = _bedRgb;

  //Bed layers in SoundscapeExport shape. Deliberately the same _bedLayers() set that
  //buildSoundMasks packs, so the manifest and the mask tiles can never disagree about which
  //beds exist — a bed listed without its mask is silent with nothing on screen to explain it.
  //
  //THIS IS THE RESOLUTION SEAM. A layer stores only a playlistId (or a streamId); the export
  //wants the flat bed params it has always wanted. Resolving here — rather than teaching
  //SoundscapeExport about playlists — is what keeps the manifest shape frozen, and with it
  //the byte-identity guarantee that a migrated world exports exactly as it did before.
  B.buildBedPlan = function(){
    var beds = _bedLayers(), out = [];
    for(var i = 0; i < beds.length; i++){
      var l = beds[i], params = _resolveBedParams(l);
      if(params) out.push({ id: l.id, name: l.name, params: params });
    }
    return out;
  };

  //A bed layer's params with its playlist/stream folded in. Returns null for a bed with
  //nothing assigned — an unassigned bed is a painted region that plays nothing, which is a
  //legitimate work-in-progress state, not an error.
  function _resolveBedParams(layer){
    var p = layer.bed.params, entry = _bedEntry(layer);
    //Everything the LAYER owns: where it is, how big, how the region is shaped.
    var base = {
      maskId: p.maskId, hue: p.hue, bedRadius: p.bedRadius, featherM: p.featherM, pool: p.pool
    };
    if(!entry) return null;

    //A STREAM resolves to a one-track `mix` bed: one area emitter pointing at the clip the
    //stream entry owns. A radio needs none of the sequence machinery — there is nothing to
    //order, crossfade or advance past — and this way it exports through a path echo has
    //played since streams landed, with no new manifest surface at all.
    if(entry.url !== undefined){
      if(!entry.assetId) return null;                       //no clip minted yet (empty URL)
      base.playback  = 'mix';
      base.tracks    = [{ assetId: entry.assetId, volume: entry.volume }];
      base.acoustics = !!entry.acoustics;
      base.condition = _condOrNull(entry.condition);
      base.order = 'ordered'; base.crossfadeSec = 0; base.gapSec = [0, 0];
      return ALand.runtime.layers.normalizeBedParams(base);
    }

    //A PLAYLIST. `together`/`through` is the same split `mix`/`sequence` always was — the
    //vocabulary changed at the authoring boundary, not in the manifest.
    base.playback     = entry.mode === 'through' ? 'sequence' : 'mix';
    base.order        = entry.order;
    base.crossfadeSec = entry.crossfadeSec;
    base.gapSec       = entry.gapSec;
    base.acoustics    = !!entry.acoustics;
    base.condition    = _condOrNull(entry.condition);
    base.tracks       = entry.tracks.map(_exportTrack);
    return ALand.runtime.layers.normalizeBedParams(base);
  }

  //Author units → manifest units. The panel edits SEMITONES because that is what a musician
  //(or anyone) can reason about; the manifest's `pitch` has always been a PLAYBACK RATE, and
  //that meaning is frozen. Zero semitones must produce no key at all, or every existing bed's
  //bytes change the moment it is re-exported.
  function _exportTrack(t){
    var out = { assetId: t.assetId };
    if(t.volume != null && t.volume !== 1) out.volume = t.volume;
    if(t.semitones) out.pitch = ALand.runtime.AmbienceLibrary.rateFromSemitones(t.semitones);
    if(t.advanceAfterSec != null) out.advanceAfterSec = t.advanceAfterSec;
    if(t.synth && t.synth !== 'none') out.synth = t.synth;
    return out;
  }
  B._resolveBedParams = _resolveBedParams;

  //A gate that constrains nothing must not be written into the manifest — an empty condition
  //block and no condition block mean the same thing to echo, and emitting one would churn
  //the export bytes for every playlist that simply plays always.
  function _condOrNull(c){
    var A = ALand.runtime.AmbienceLibrary;
    return (!c || (A && A.conditionIsEmpty(c))) ? null : c;
  }

  //--- bed paint overlay (you cannot paint what you cannot see) --------------------------
  //Same recipe as the navmesh paint sheet: fold the ops into a canvas, drape it on a coarse
  //ground-following mesh. Each bed layer carries its own hue so overlapping regions stay
  //tellable apart, and that SAME hue drives the minimap and the Ambience view mode.
  //
  //This is a preview, so it rasterizes one whole-world sheet — it only has to be legible on
  //screen, not audible, and it is deliberately independent of the shipped tile resolution.
  //
  //It IS sized in metres, though (≈1 texel per 2 m, power-of-two, 512…1024). A fixed 512²
  //meant 8 m per texel on a 4 km world: a 5 m brush stamped a single blocky square, which is
  //part of why the overlay read as "a different LOD" from the terrain under it.
  //
  //The 1024 ceiling is a cost decision, not a quality one: the whole sheet is re-rasterized
  //per bed layer on every stroke commit, and each doubling quadruples that. 1024² is 4 MB of
  //coverage + one image round trip per layer, which stays imperceptible; 2048² does not.
  var BEDPAINT_MIN = 512, BEDPAINT_MAX = 1024, BEDPAINT_METRES_PER_TEXEL = 2;
  var _bedPaintCanvas = null, _bedPaintTex = null, _bedPaintMesh = null, _bedPaintN = BEDPAINT_MIN;

  function _bedPaintRes(size){
    var want = Math.max(size[0], size[1]) / BEDPAINT_METRES_PER_TEXEL;
    var n = BEDPAINT_MIN;
    while(n < want && n < BEDPAINT_MAX) n *= 2;
    return n;
  }

  B._updateBedPaintOverlay = function(){
    var d = B.director;
    if(!d || !d.parentObject3D || typeof THREE === 'undefined') return;
    //The overlay channel is shared with the saved masks (mask-edit.js): a selected mask, a
    //layer previewing its linked mask, or the Masks view mode own it. Hand it over rather
    //than clearing it, or every mode switch would wipe the red off the ground.
    if(B.maskEdit && B.maskEdit.wantsOverlay && B.maskEdit.wantsOverlay()){
      if(_bedPaintMesh) _bedPaintMesh.visible = false;
      B.maskEdit.refresh();
      return;
    }
    //Shown while a bed tool is up, and pinned on by the Ambience view mode so you can see
    //every region without holding a brush.
    var show = !!(B.ui && (B.ui.mode === 'ambience' || B.ui.viewMode === 'ambience'));
    if(!show){
      if(_bedPaintMesh) _bedPaintMesh.visible = false;
      //Clear the material path too, or leaving Ambience leaves the regions painted on the
      //ground — the sheet has a `visible` flag, a uniform does not.
      if(B._pushBedOverlay) B._pushBedOverlay(null, [0, 0], [1, 1], 0);
      return;
    }
    var size = B.getWorldSize(); if(!size) return;
    //Re-drape on re-entry (heights may have moved); while visible, commits only re-texture.
    if(_bedPaintMesh && !_bedPaintMesh.visible){
      d.parentObject3D.remove(_bedPaintMesh);
      _bedPaintMesh.geometry.dispose(); _bedPaintMesh.material.dispose();
      _bedPaintMesh = null;
    }
    //Resolution follows the world, so opening a bigger project rebuilds the sheet rather
    //than stretching the old one over it.
    var N = _bedPaintRes(size);
    if(!_bedPaintCanvas || _bedPaintN !== N){
      _bedPaintCanvas = document.createElement('canvas');
      _bedPaintCanvas.width = N; _bedPaintCanvas.height = N;
      _bedPaintN = N;
      if(_bedPaintTex){ _bedPaintTex.dispose(); _bedPaintTex = null; }
      //The sheet holds the old texture; drop it too or it renders a disposed map.
      if(_bedPaintMesh){
        d.parentObject3D.remove(_bedPaintMesh);
        _bedPaintMesh.geometry.dispose(); _bedPaintMesh.material.dispose();
        _bedPaintMesh = null;
      }
    }
    var c2 = _bedPaintCanvas.getContext('2d');
    c2.clearRect(0, 0, N, N);
    var beds = _bedLayers();
    var selId = B.layers._activeId || null;
    for(var b = 0; b < beds.length; b++){
      var bed = beds[b];
      var g = _bedCoverage(bed, N, N, 0, 0, size[0], size[1]);
      if(!g) continue;
      //The active bed layer is drawn brighter, so painting into a crowded map is legible.
      var strong = (selId === bed.id) ? 1 : 0.55;
      var img = c2.getImageData(0, 0, N, N), px = img.data;
      var rgb = _bedRgb(bed);
      for(var i = 0; i < g.length; i++){
        var cov = g[i]; if(cov <= 0.002) continue;
        var a = Math.min(200, cov * 190 * strong);
        var o = i * 4;
        //STRONGEST wins here, unlike the minimap where the TOP layer wins. Deliberate: the
        //active bed is drawn brighter, so this rule keeps what you're painting visible even
        //under a layer stacked above it. Top-wins is right for the overview, wrong for a brush.
        if(a <= px[o + 3]) continue;
        px[o] = rgb[0]; px[o + 1] = rgb[1]; px[o + 2] = rgb[2]; px[o + 3] = a;
      }
      c2.putImageData(img, 0, 0);
    }
    //flipY MUST be false. The canvas is written in FIELD order (row 0 = world z 0, matching
    //rasterF32's z*wq+x), and the sheet's uv.v is wz/size — so the two already agree. THREE's
    //default flipY:true then mirrors the texture in v and the overlay lands mirrored about the
    //world's Z centre line: you paint in one place and the colour appears in another. The
    //strokes were always filed correctly; only the display was wrong.
    if(!_bedPaintTex){
      _bedPaintTex = new THREE.CanvasTexture(_bedPaintCanvas);
      _bedPaintTex.flipY = false;
    }
    _bedPaintTex.needsUpdate = true;

    //PREFERRED PATH: hand the canvas to the terrain's own material, which composites it onto
    //the displaced, CDLOD-morphed surface — the only place that surface actually exists. The
    //dedicated Ambience view mode asks for mode 2, which REPLACES the terrain look with a
    //neutral soundscape map; painting with any other view up asks for mode 1, a composite.
    var mapView = !!(B.ui && B.ui.viewMode === 'ambience');
    if(B._pushBedOverlay && B._pushBedOverlay(_bedPaintTex, [0, 0], [size[0], size[1]], mapView ? 2 : 1)){
      if(_bedPaintMesh) _bedPaintMesh.visible = false;
      return;
    }

    //FALLBACK: the shader regen carrying the u_bedOn block has not landed yet (create-shader.py
    //is the author's to run). A draped sheet cannot match the morphed surface — that mismatch
    //is the whole reason for the path above — but a slightly-off overlay beats no overlay while
    //the regen is pending.
    //0.08 m of lift, not 0.5: the sheet hugs the terrain now, and half a metre is visible
    //parallax at a walking-height camera — the region slides against the ground as you move.
    if(!_bedPaintMesh){
      _bedPaintMesh = _makeDrapedSheet(d, size, _bedPaintTex, 0.08, 891);
      if(!_bedPaintMesh) return;
    }
    _bedPaintMesh.visible = true;
  };

  //Mid-drag feedback: stamp straight onto the canvas so the brush doesn't lag the pointer.
  //The commit rebuild corrects it a moment later. Alpha follows the redraw's rule for the
  //active bed (cov·190, cov = strength), so a 60% brush doesn't flash bright then fade on release.
  B._bedPaintDab = function(layer, worldX, worldZ, radiusM, erase, strength){
    if(!_bedPaintCanvas || !B.ui || B.ui.mode !== 'ambience') return;
    var size = B.getWorldSize(); if(!size) return;
    var c2 = _bedPaintCanvas.getContext('2d');
    var px = worldX / size[0] * _bedPaintN, pz = worldZ / size[1] * _bedPaintN;
    var pr = Math.max(1, radiusM / size[0] * _bedPaintN);
    var rgb = _bedRgb(layer);
    c2.save();
    if(erase) c2.globalCompositeOperation = 'destination-out';
    var alpha = Math.min(200, 190 * (strength != null ? strength : 1)) / 255;
    c2.fillStyle = erase ? 'rgba(0,0,0,1)' : 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' + alpha.toFixed(3) + ')';
    c2.beginPath(); c2.arc(px, pz, pr, 0, Math.PI * 2); c2.fill();
    c2.restore();
    if(_bedPaintTex) _bedPaintTex.needsUpdate = true;
  };

  //(_hsvToRgb lived here to turn a bed's hue into overlay pixels. Bed colour is a hex on the
  //playlist now — see _bedRgb — and nothing else needed it.)

  //A ground-HUGGING sheet carrying `tex` — the paint you see lying on the terrain.
  //
  //⚠ This is deliberately NOT _drapeY. That helper takes the MAX of a 3×3 neighbourhood and
  //adds up to 6 m of relief bias, which is right for the navmesh overlay (a walkability sheet
  //must clear the geometry it describes) and wrong here: it lifted the bed colour metres off
  //the ground, so on any slope the region visibly detached from the land and read as a second,
  //coarser surface hovering above the terrain. Painted regions are a DECAL — they belong on
  //the ground, at the resolution the ground is drawn at.
  //
  //Three things together make that hold up:
  //  · the exact terrain height, with only a token lift;
  //  · a cell size in METRES rather than a fixed 192², so a 4 km world isn't sampled 20× more
  //    coarsely than a 1 km one (that is the "different LOD" tell — the sheet's silhouette
  //    stepped where the terrain's didn't);
  //  · polygonOffset, so the remaining sub-cell error resolves toward the camera instead of
  //    z-fighting. Without it a hugging sheet stipples along every ridge.
  var DRAPE_CELL_M = 6, DRAPE_MIN = 192, DRAPE_MAX = 385;
  function _makeDrapedSheet(d, size, tex, lift, order){
    var want = Math.round(Math.max(size[0], size[1]) / DRAPE_CELL_M) + 1;
    var g = Math.max(DRAPE_MIN, Math.min(DRAPE_MAX, want));
    var cs = size[0] / (g - 1), cz = size[1] / (g - 1);
    var pos = new Float32Array(g * g * 3), uv = new Float32Array(g * g * 2), k = 0;
    for(var gy = 0; gy < g; gy++){
      for(var gx = 0; gx < g; gx++){
        var wx = gx * cs, wz = gy * cz;
        pos[k * 3] = wx; pos[k * 3 + 1] = d.getHeightAt(wx, wz) + lift; pos[k * 3 + 2] = wz;
        uv[k * 2] = wx / size[0]; uv[k * 2 + 1] = wz / size[1];
        k++;
      }
    }
    var idx = [];
    for(gy = 0; gy < g - 1; gy++){
      for(gx = 0; gx < g - 1; gx++){
        var a0 = gy * g + gx;
        idx.push(a0, a0 + g, a0 + 1, a0 + 1, a0 + g, a0 + g + 1);
      }
    }
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(idx);
    var mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
      map: tex, transparent: true, depthWrite: false, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }));
    mesh.renderOrder = order;
    mesh.frustumCulled = false;
    d.parentObject3D.add(mesh);
    return mesh;
  }

  //Every visible bed layer → the streamed mask tile set (see PaintRaster.packRegionTiles).
  //Returns { header, tiles } with RAW tile pixels; save.js PNG-encodes them, the live
  //audition feeds them to echo as-is. Layer OPACITY multiplies coverage — the free win that
  //falls out of beds being layers, and it means fading a bed out is just the opacity slider.
  B.buildSoundMasks = function(url){
    var size = B.getWorldSize();
    if(!size) return null;
    var beds = _bedLayers(), regions = [];
    for(var i = 0; i < beds.length; i++){
      var b = beds[i], p = b.bed.params;
      regions.push({
        maskId: p.maskId,
        //Both, deliberately: `hue` is what every shipped mask header has carried, and `color`
        //is the authored truth. Metadata either way — nothing samples them — so writing both
        //costs a few bytes and keeps an older reader working.
        hue: L.bedHue(p),
        color: _bedColor(b),
        ops: _bedPaintOps(b.id),
        eraseId: 'bedPaintErase',
        weight: _bedWeight(b),
        fillEmpty: _bedRefs(b).length > 0,
        featherM: p.featherM,
        tipOpts: _bedTipOpts(),
        opacity: (typeof b.opacity === 'number') ? b.opacity : 1
      });
    }
    return ALand.runtime.tools.PaintRaster.packRegionTiles(regions, {
      worldX: size[0], worldZ: size[1],
      texelsPerMetre: B.soundMaskTexelsPerMetre(),
      url: url
    });
  };

  //Authorable, because the right answer scales with the world: 1 texel/m is right for a
  //hand-painted 1-4 km world, and a 16 km world may want 0.5. It is NOT pegged to world
  //size — that was the bug in the old whole-world plane.
  B.soundMaskTexelsPerMetre = function(){
    var mj = B.director && B.director.mapJson;
    var v = mj && mj.soundscape && mj.soundscape.maskTexelsPerMetre;
    return (typeof v === 'number' && v > 0) ? v : 1;
  };

  //Minimap / Ambience-map source: each visible bed layer's coverage at N², with its hue.
  //Top layer wins (the stack's own order), matching how the layers actually read.
  B.sampleBedRegions = function(n){
    var size = B.getWorldSize(); if(!size) return null;
    n = n | 0 || 144;
    var beds = _bedLayers(), out = [];
    for(var i = 0; i < beds.length; i++){
      var b = beds[i], p = b.bed.params;
      var g = _bedCoverage(b, n, n, 0, 0, size[0], size[1]);
      if(!g) continue;
      var op = (typeof b.opacity === 'number') ? b.opacity : 1;
      if(op !== 1) for(var k = 0; k < g.length; k++) g[k] *= op;
      out.push({ id: b.id, name: b.name, hue: L.bedHue(p), color: _bedColor(b), coverage: g });
    }
    return out;
  };

  //Cheap fingerprint of every acoustics-RELEVANT input: non-sound layer edits (terrain/
  //objects/paint reshape the voxel + absorption world), material acoustic properties, and
  //the world size. Emitter edits are deliberately EXCLUDED — they hot-reload into a live
  //audition and never touch the probe field. Undo shrinks an op log back, so a reverted
  //edit correctly un-stales the bake.
  function _acousticFingerprint(){
    var parts = [], stack = B.layers && B.layers._stack;
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      //Sound emitters hot-reload, and an ambience bed is a painted REGION, not geometry —
      //neither reshapes the voxel world, so neither stales the probes.
      if(l.kind === 'sound' || l.kind === 'bed') continue;
      parts.push(l.id + ':' + ((l.opLog && l.opLog.ops) ? l.opLog.ops.length : 0) + ':' + (l.visible ? 1 : 0));
    }
    var mats = (B.director && B.director.mapJson && B.director.mapJson.materials) || [];
    for(var m = 0; m < mats.length; m++){
      var mt = mats[m] || {};
      parts.push(mt.name + '|' + (mt.surfaceType || '') + '|' + JSON.stringify(mt.acoustic || null));
    }
    //Object ASSET acoustics, for the same reason materials are here: retagging a tree from
    //'solid' to 'foliage' (or to acoustically transparent) changes what the bake voxelizes
    //without touching a single op log, so without this the world would silently disagree
    //with its bake.
    var objs = (B.objects && B.objects.getAssets) ? B.objects.getAssets() : [];
    for(var o = 0; o < objs.length; o++){
      var oc = (objs[o] && objs[o].config) || {};
      parts.push(objs[o].id + '|' + (oc.acousticMode || '') + '|' + (oc.surfaceType || '') +
                 '|' + JSON.stringify(oc.acoustic || null));
    }
    var size = B.getWorldSize && B.getWorldSize();
    if(size) parts.push('w' + size[0] + 'x' + size[1]);
    return parts.join(';');
  }
  //True when the world has drifted from what the last probe bake saw (drives the leftrail
  //"Bake stale" chip). No bake at all → false ("no bake yet" is a different message).
  B.acousticBakeStale = function(){
    return !!(B._acousticBake && B._acousticBake.fingerprint !== _acousticFingerprint());
  };

  //Run the acoustic probe bake against the LIVE world. params → SoundProbeBake params +
  //optional { resolution } (height-grid input size; default 512). Returns Promise<result
  //|null> and stashes the result on B._acousticBake for Bake & Export to write.
  //Every early exit below used to `return Promise.resolve(null)` with nothing said, so four
  //different failures ("terrain hasn't streamed", "this project's bounds are malformed",
  //"the module didn't load", "no height came back") all reached the author as the same
  //silence: press Bake, watch the progress bar, still read "no acoustic bake". The reason is
  //now recorded on B._acousticBakeError and shown in the Listen panel.
  //`why` is what the AUTHOR reads — short, plain, and about what to do next. `detail` is the
  //engineering truth, which goes to the console where it belongs. Mixing the two gives you a
  //panel full of field names nobody can act on.
  function _bakeFail(why, detail){
    B._acousticBakeError = why;
    console.warn('[a-faraway-land editor] acoustic bake skipped: ' + (detail || why));
    return Promise.resolve(null);
  }

  //Chosen bake quality (a SoundProbeBake.QUALITY key) plus any per-knob overrides on top.
  //Session state — deliberately not persisted into map.json, which is the SHIPPED map; the
  //quality you baked at is recorded on the bake result itself instead.
  B.acousticQuality = 'normal';
  B.acousticParamOverrides = null;

  //The effective params for a given quality name (+ overrides). One place, so the cost
  //preview and the bake itself can't drift.
  B.acousticBakeParams = function(quality, overrides){
    var Bake = ALand.runtime.terrain && ALand.runtime.terrain.SoundProbeBake;
    if(!Bake) return {};
    var q = Bake.QUALITY[quality || B.acousticQuality] || Bake.QUALITY.normal;
    var out = {};
    for(var k in q) out[k] = q[k];
    var ov = overrides !== undefined ? overrides : B.acousticParamOverrides;
    if(ov) for(var j in ov) if(ov[j] != null) out[j] = ov[j];
    return out;
  };

  //ACTUAL vertical relief of the terrain — highest point minus lowest — cached.
  //
  //The cost preview used mapJson's authoring verticalRange for this, which is the envelope
  //heights are CLAMPED to, not what the world contains: a project allowed to build from
  //−947 m to 1989 m reported a ~3 km span even when the terrain is a few gentle hills. That
  //made the preview claim probe layers hundreds of metres apart and warn about caves smaller
  //than 384 m, which is nonsense. The bake itself has always measured the real grid; this
  //makes the preview agree with it.
  //
  //Coarse 24×24 sample — the answer only needs to be right to a few metres, and the panel
  //re-renders on a timer, so it is cached and refreshed lazily.
  var _reliefCache = null;
  function _terrainRelief(){
    var d = B.director, size = B.getWorldSize();
    if(!d || !d.getHeightAt || !size) return 0;
    var now = Date.now();
    if(_reliefCache && _reliefCache.w === size[0] && _reliefCache.h === size[1] &&
       (now - _reliefCache.at) < 3000) return _reliefCache.span;
    var N = 24, lo = Infinity, hi = -Infinity;
    for(var iz = 0; iz <= N; iz++){
      for(var ix = 0; ix <= N; ix++){
        var y = d.getHeightAt(ix / N * size[0], iz / N * size[1]);
        if(y == null || y !== y) continue;
        if(y < lo) lo = y;
        if(y > hi) hi = y;
      }
    }
    var span = (hi > lo) ? (hi - lo) : 0;
    _reliefCache = { w: size[0], h: size[1], span: span, at: now };
    return span;
  }
  B._terrainRelief = _terrainRelief;

  //What a setting would actually COST, before spending the time. Returns planGrid's answer
  //(true spacing, probe count, shipped bytes, whether a cap overrode the request) plus a
  //time estimate derived from the LAST REAL BAKE on this machine — the only honest source
  //for that number. Null estimate until one has been run.
  B.planAcousticBake = function(quality, overrides){
    var Bake = ALand.runtime.terrain && ALand.runtime.terrain.SoundProbeBake;
    var size = B.getWorldSize();
    if(!Bake || !size) return null;
    var P = B.acousticBakeParams(quality, overrides);
    var span = Math.max(16, _terrainRelief() + (P.headroom || 24));
    var plan = Bake.planGrid(size[0], size[1], span, P);
    plan.cost = Bake.costOf(plan);
    plan.estimateMs = null;
    var ref = B._acousticBakeRate;   //{ cost, ms } from the last completed bake
    if(ref && ref.cost > 0 && ref.ms > 0) plan.estimateMs = plan.cost * (ref.ms / ref.cost);
    return plan;
  };

  B.generateAcousticBake = function(params, onProgress){
    if(B._acousticBakePromise) return B._acousticBakePromise;   //idempotent re-entry
    var d = B.director;
    B._acousticBakeError = null;
    if(!d) return _bakeFail('the world isn\'t open yet', 'no terrain director');
    if(!B.heightReady || !B.heightReady()) return _bakeFail('the terrain hasn\'t loaded yet — move around the world, then bake', 'height not ready');
    var size = B.getWorldSize();
    if(!size) return _bakeFail('this world has no valid size set', 'map.json bounds.size missing or malformed (expected [width, depth])');
    //Fingerprint the inputs NOW (bake start) — edits landing mid-bake must read as stale.
    var bakeFp = _acousticFingerprint();
    //No explicit params ⇒ the chosen quality preset (+ overrides). Passing params directly
    //still wins, so callers and tests can drive the bake without touching editor state.
    params = params || B.acousticBakeParams();
    var n = (params.resolution | 0) || 512;
    var bakeStart = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    var vr = ALand.core.heightEncoding(d.mapJson);
    var Bake = ALand.runtime.terrain && ALand.runtime.terrain.SoundProbeBake;
    if(!Bake) return _bakeFail('the sound baker didn\'t load — try reloading the editor', 'SoundProbeBake module missing');

    var simProgress = onProgress ? function(frac, phase){ onProgress(0.15 + 0.85 * frac, phase); } : null;
    var p = B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.15, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ _bakeFail('couldn\'t read the terrain — move around the world, then bake again', 'sampleHeightGridUniform returned null'); return null; }
        //Thread-bound inputs, sampled main-side: painted surface acoustics + object boxes.
        var acGrid = Bake.sampleAcousticGrid(_surfaceAcousticsAt, 128, size[0], size[1]);
        var objects = _gatherAcousticBoxes();
        return _runProbes(grid, acGrid, objects);
      })
      .then(function(res){
        if(res){
          //Record what this machine actually managed, so the next cost preview can turn a
          //relative cost into real seconds instead of guessing at hardware.
          var ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - bakeStart;
          var dims = res.dims;
          if(dims){
            B._acousticBakeRate = {
              cost: dims.nx * dims.ny * dims.nz * (params.rayCount || 48) * Math.max(1, params.maxBounces || 1),
              ms: ms
            };
          }
          B._acousticBake = { result: res, bakedAt: Date.now(), fingerprint: bakeFp,
                              quality: B.acousticQuality, durationMs: ms };
          //A live audition adopts the fresh field immediately (walk into the cave, hear it).
          if(B.audition && B.audition._onBake) B.audition._onBake();
          if(B.onChange) B.onChange();
        }
        return res;
      });
    p = p.then(function(r){ B._acousticBakePromise = null; return r; },
               function(e){ B._acousticBakePromise = null; throw e; });
    B._acousticBakePromise = p;
    return p;

    function _runProbes(grid, acGrid, objects){
      if(typeof Worker === 'undefined') return _runInline(grid, acGrid, objects);
      return new Promise(function(resolve){
        var worker;
        try { worker = new Worker('/editor/src/sound-probe-worker.js'); }
        catch(err){ console.warn('[a-faraway-land editor] sound-probe worker spawn failed, running inline:', err); resolve(_runInline(grid, acGrid, objects)); return; }
        worker.onmessage = function(ev){
          var m = ev.data || {};
          if(m.type === 'progress'){ if(simProgress) simProgress(m.frac, m.phase); return; }
          if(m.type === 'error'){ _bakeFail('the bake ran into a problem — see the console', 'worker: ' + m.message); worker.terminate(); resolve(null); return; }
          if(m.type === 'done'){ worker.terminate(); resolve(m.result || null); }
        };
        worker.onerror = function(err){ _bakeFail('the bake stopped unexpectedly — see the console', 'worker crashed: ' + (err && err.message)); worker.terminate(); resolve(null); };
        worker.postMessage(
          { cmd: 'bake', grid: grid, w: n, h: n, worldX: size[0], worldZ: size[1],
            verticalRange: vr, objects: objects, acousticGrid: acGrid, params: params },
          [grid.buffer,
           acGrid.absLow.buffer, acGrid.absMid.buffer, acGrid.absHigh.buffer,
           acGrid.scatter.buffer,
           acGrid.transLow.buffer, acGrid.transMid.buffer, acGrid.transHigh.buffer]);
      });
    }
    function _runInline(grid, acGrid, objects){
      return Bake.run({ grid: grid, w: n, h: n, worldX: size[0], worldZ: size[1],
                        verticalRange: vr, objects: objects, acousticGrid: acGrid,
                        params: params, onProgress: simProgress });
    }
  };

  //Bake-time refresh (the insolation pattern): acoustics are a function of the terrain +
  //objects + paint, so ⌘B re-derives them whenever the project HAS any sound authoring —
  //that way soundscape.json never ships with stale (or missing) probes. No sound layers →
  //no probe field, and the export simply omits it.
  window.ALandEditor.refreshAcousticsForBake = function(){
    var stack = B.layers && B.layers._stack;
    var hasSound = false;
    //Ambience beds ride the same probe field (a playlist with acoustics on is reverberated
    //by it), so an ambience-only world needs the bake as much as one with placed emitters.
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      var k = stack.layers[i].kind;
      if(k === 'sound' || k === 'bed'){ hasSound = true; break; }
    }
    if(!hasSound) return Promise.resolve(null);
    //Reuse a bake that still describes this world AT THE PANEL'S QUALITY — re-casting every
    //probe ray on each compile cost minutes for a byte-identical result.
    var AB = B._acousticBake;
    if(AB && AB.result && !B.acousticBakeStale() && AB.quality === B.acousticQuality){
      console.info('[a-faraway-land editor] bake: acoustics REUSED — the ' + AB.quality + ' probe bake still matches this world');
      return Promise.resolve('reused');
    }
    return B.generateAcousticBake().then(null, function(e){
      console.error('[a-faraway-land editor] acoustic bake at export failed:', e);
      return null;
    });
  };

  //THE WIND ENVIRONMENT BAKE (runtime/terrain/WindEnv): what the wind blows over, where —
  //surface types, swaying canopy energy, gorge walls — reduced to a coarse grid so a build
  //never decodes the splat or walks every instance to know it. Same inputs the editor already
  //trusts: the uniform height grid the probe bake uses, the live material mask, the instancer.
  //Resolves the bake result (stashed on B._windEnv for exportWindEnv) or null.
  //
  //⚠ getMaterialMaskAt answers null for a tile whose bytes are still in flight, so the
  //surface is sampled in WARM-UP passes until the number of unknown cells stops falling (or
  //three passes): the first pass is what asks for the bytes. Whatever is still unknown ships
  //as unknown, and the runtime reads those cells live — never a guessed surface.
  B.bakeWindEnv = function(onProgress){
    var d = B.director, WE = ALand.runtime.terrain && ALand.runtime.terrain.WindEnv;
    var WSS = ALand.runtime.WindSourceScan;
    if(!d || !WE) return Promise.resolve(null);
    var size = B.getWorldSize();
    if(!size) return Promise.resolve(null);
    var n = 512;
    return B.sampleHeightGridUniform(n).then(function(grid){
      if(!grid) return null;
      var vr = ALand.core.heightEncoding(d.mapJson), lo = +vr[0], sc = (+vr[1] - lo) || 1;
      var X = size[0], Z = size[1];
      var heightAt = function(wx, wz){
        var fx = wx / X * (n - 1), fy = wz / Z * (n - 1);
        if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
        if(fy < 0) fy = 0; else if(fy > n - 1) fy = n - 1;
        var x0 = fx | 0, y0 = fy | 0, x1 = x0 < n - 1 ? x0 + 1 : x0, y1 = y0 < n - 1 ? y0 + 1 : y0;
        var u = fx - x0, v = fy - y0;
        var g = grid[y0 * n + x0] * (1 - u) * (1 - v) + grid[y0 * n + x1] * u * (1 - v) +
                grid[y1 * n + x0] * (1 - u) * v + grid[y1 * n + x1] * u * v;
        return lo + g * sc;
      };
      var mats = (d.mapJson && d.mapJson.materials) || [], typeOf = {};
      for(var i = 0; i < mats.length; i++) if(mats[i] && mats[i].name) typeOf[mats[i].name] = mats[i].surfaceType || 'default';
      var surfaceAt = function(wx, wz){
        var m = d.getMaterialMaskAt ? d.getMaterialMaskAt(wx, wz) : null;
        if(!m) return null;
        var out = {}, any = false;
        for(var name in m){
          if(!m.hasOwnProperty(name) || !(m[name] > 0)) continue;
          var t = typeOf[name] || 'default';
          out[t] = (out[t] || 0) + m[name]; any = true;
        }
        return any ? out : null;
      };
      var cellM = WE.cellFor(X, Z), nx = Math.ceil(X / cellM), nz = Math.ceil(Z / cellM);
      var unknownCount = function(){
        var u = 0;
        for(var z = 0; z < nz; z++) for(var x = 0; x < nx; x++)
          if(!surfaceAt((x + 0.5) * cellM, (z + 0.5) * cellM)) u++;
        return u;
      };
      var wait = function(ms){ return new Promise(function(r){ setTimeout(r, ms); }); };
      var pass = 0, last = Infinity;
      var warm = function(){
        var u = unknownCount();
        if(u === 0 || u >= last || ++pass >= 3) return Promise.resolve(u);
        last = u;
        return wait(400).then(warm);
      };
      return warm().then(function(unknown){
        var cands = WSS ? WSS.create(d).scanObjects(X / 2, Z / 2, 1e9, true).slice() : [];
        var res = WE.bake({ worldX: X, worldZ: Z, cellM: cellM, surfaceAt: surfaceAt,
                            heightAt: heightAt, candidates: cands, onProgress: onProgress });
        res.unknownSurfaceCells = unknown;
        res.instances = cands.length;
        B._windEnv = { result: res, bakedAt: Date.now(), fingerprint: _windEnvFingerprint() };
        console.info('[a-faraway-land editor] wind environment baked: ' + nx + '×' + nz + ' cells of ' + cellM +
                     ' m, ' + cands.length + ' swaying instances, ' + unknown + ' cells of unknown surface');
        return res;
      });
    });
  };

  //What the wind bake reads: the ground's height and paint (terrain + texture layer edits),
  //the swaying instances (objects layers), what each material counts as (surfaceType), which
  //assets sway, and the world size. Same op-count idea as _acousticFingerprint.
  function _windEnvFingerprint(){
    var parts = [], stack = B.layers && B.layers._stack;
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind !== 'terrain' && l.kind !== 'texture' && l.kind !== 'objects' && l.kind !== 'group') continue;
      parts.push(l.id + ':' + ((l.opLog && l.opLog.ops) ? l.opLog.ops.length : 0) + ':' + (l.visible ? 1 : 0));
    }
    var mats = (B.director && B.director.mapJson && B.director.mapJson.materials) || [];
    for(var m = 0; m < mats.length; m++) parts.push((mats[m] && mats[m].name) + '|' + ((mats[m] && mats[m].surfaceType) || ''));
    var objs = (B.objects && B.objects.getAssets) ? B.objects.getAssets() : [];
    for(var o = 0; o < objs.length; o++) parts.push(objs[o].id + '|' + JSON.stringify((objs[o].config && objs[o].config.wind) || null));
    var size = B.getWorldSize && B.getWorldSize();
    if(size) parts.push('w' + size[0] + 'x' + size[1]);
    return parts.join(';');
  }
  //Compile's wind step: reuse the parked bake when nothing it reads has moved. Not when it
  //shipped cells of UNKNOWN surface (tiles still in flight) — a fresh pass may fill them in.
  B.refreshWindEnvForBake = function(){
    var W = B._windEnv;
    if(W && W.result && W.fingerprint === _windEnvFingerprint() && !(W.result.unknownSurfaceCells > 0)){
      console.info('[a-faraway-land editor] bake: wind environment REUSED — nothing it reads has changed');
      return Promise.resolve('reused');
    }
    return B.bakeWindEnv();
  };

  //THE WATER SOUND ENVIRONMENT (runtime/terrain/WaterEnv): which moving water is where and how
  //much, reduced from the water solve to a sparse list of noisy cells + the falls, so a build
  //never decodes a water tile to hear a river. Reads the solve the ⌘B water step just parked
  //(B._waterSolve), so it must run AFTER that step. Resolves the result (stashed on
  //B._waterEnv for exportWaterEnv) or null when the world has no solve.
  B.bakeWaterEnv = function(){
    var S = B._waterSolve, WE = ALand.runtime.terrain && ALand.runtime.terrain.WaterEnv;
    if(!S || !WE || !S.depth || !S.w) return Promise.resolve(null);
    var vr0 = +S.vr[0], vS = +S.vScale || 1, kx = S.worldX / S.w, kz = S.worldZ / S.h;
    //Falls in world metres. The plunge (bottom) is where a fall is loudest.
    var falls = (S.waterfalls || []).map(function(f){
      return { x: (f.cx1 + 0.5) * kx, z: (f.cy1 + 0.5) * kz, y: vr0 + f.h1 * vS,
               topY: vr0 + f.h0 * vS, Q: f.dischargeM3s, H: f.dropM, width: f.widthM };
    });
    var res = WE.bake({ level: S.level, depth: S.depth, velX: S.velX, velZ: S.velZ,
                        energy: S.energy, discharge: S.discharge, w: S.w, h: S.h,
                        worldX: S.worldX, worldZ: S.worldZ, vr0: vr0, vScale: vS, falls: falls });
    B._waterEnv = { result: res, bakedAt: Date.now() };
    var classes = { trickle: 0, creek: 0, river: 0, rapids: 0 }, WV = ALand.core.WaterVoices, F = WE.F, c = res.cells;
    if(WV) for(var i = 0; i < res.header.count; i++) classes[WV.classify(c[i * F + 6], c[i * F + 4], c[i * F + 5], c[i * F + 7])]++;
    console.info('[a-faraway-land editor] water sound environment baked: ' + res.header.count + ' moving-water cells of ' +
                 res.header.cellM + ' m (' + classes.trickle + ' trickle, ' + classes.creek + ' creek, ' +
                 classes.river + ' river, ' + classes.rapids + ' rapids), ' + res.header.falls.length + ' falls');
    return Promise.resolve(res.header.count || res.header.falls.length ? res : null);
  };

  //Is there a light bake worth exporting, and is it current? Resolves truthy when
  //exportLightTiles should run.
  //
  //UNLIKE water and navmesh, this does NOT unconditionally re-bake. A high-quality light
  //bake is minutes of path tracing, ⌘B is a reflex, and _lightingFingerprint already knows
  //exactly when the parked result is still valid (it covers the lighting layers, the
  //materials that colour the bounce, and the world size). Re-tracing a bake we can prove is
  //current would turn every save into a coffee break. So: reuse when fresh, re-bake when
  //stale, skip entirely when the world has no lighting authoring at all.
  window.ALandEditor.refreshLightingForBake = function(){
    var stack = B.layers && B.layers._stack;
    var hasLighting = false;
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      if(stack.layers[i].kind === 'lighting'){ hasLighting = true; break; }
    }
    //A LIGHTING LAYER IS NOT THE ONLY REASON TO BAKE. The bake produces two independent
    //things, and only one of them involves placed lights:
    //  · irradiance from area/GI/point/spot emitters — genuinely needs a lighting layer
    //  · AO, bent normal and SKY VISIBILITY — pure terrain geometry, no lights involved
    //The terrain shader's sun ground bounce (sunGroundBounce) and the objects' equivalent
    //read ONLY the second group, and both are identically zero without it — so a world with
    //no placed lights at all still wants this bake, purely for the visibility fields. Gating
    //on hasLighting alone meant a daylit outdoor world could never get sun bounce.
    //
    //`terrain` is the cheapest sufficient condition: if there is terrain to occlude anything,
    //there is a skyVis field worth having.
    var hasTerrain = false;
    if(stack) for(var t = 0; t < stack.layers.length; t++){
      if(stack.layers[t].kind === 'terrain'){ hasTerrain = true; break; }
    }
    //Nothing to light, nothing to occlude, and nothing previously baked → nothing to export.
    if(!hasLighting && !hasTerrain && !B._lightingBake) return Promise.resolve(false);
    var lq = (B.ui && B.ui.lightingBakeQuality) || 'medium';
    //Reuse only at the panel's quality: a fresh Draft bake is not what an Ultra panel means.
    //(stats.quality is unset on bakes from before quality was recorded — accept those.)
    var LBs = B._lightingBake && B._lightingBake.stats;
    if(B._lightingBake && !B._lightingBakeStale() && (!LBs || !LBs.quality || LBs.quality === lq)){
      console.info('[a-faraway-land editor] bake: lighting REUSED — the ' + ((LBs && LBs.quality) || lq) + ' bake still matches this world');
      return Promise.resolve('reused');
    }
    return B.generateLightingBake({quality: lq})
      .then(function(r){ return !!r; }, function(e){
        //Rethrow rather than swallow. The caller (save.js `_derived`) records this as a real
        //failure and the bake census prints it — returning false here made a crashed bake
        //look exactly like a world that simply had no lighting to bake, which is how a
        //project shipped its flat scaffold with ⌘B reporting success.
        console.error('[a-faraway-land editor] lighting bake at export failed:', e);
        throw e;
      });
  };

  //--- public read-out for the UI --------------------------------------------------
  //The UI reads this part's state through these, never through B._fields directly.
  B.getAcousticBake = function(){ return B._acousticBake || null; };
  B.getAcousticBakeError = function(){ return B._acousticBakeError || null; };
})();
