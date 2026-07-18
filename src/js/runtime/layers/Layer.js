//Layer — one node in the authoring stack (a content layer or a group/subfolder).
//
//Three content chunks share this one shape; only the evaluator differs downstream
//(terrain → compositor, texture → program/paint, objects → scatter):
//  kind: 'group'    — a subfolder; owns children via parentId, no content of its own.
//  kind: 'terrain'  — a heightfield delta, folded by TerrainCompositor (blend + opacity).
//  kind: 'texture'  — a PBR splat contribution, painted or program-driven.
//  kind: 'objects'  — a scatter group (instances), no compositing hierarchy.
//  kind: 'sound' | 'water' | 'paths' | 'lighting' — next-wave chunks; placement-style
//                     payload (instances + paths + mask), folded like objects.
//
//Authoring truth for a content layer lives in its `opLog` (replayable Operations).
//Visibility / opacity / blend are presentation state the evaluators read.
//
//Classic ES5. Pure data — factory returns a plain mutable object.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  //Terrain-native blend ops the compositor understands (curated set — the photo-style
  //multiply/divide/normal modes made too many artifacts):
  //  add     — offset relief on top of what's below (the default).
  //  replace — stamp the layer's absolute height through its soft coverage.
  //  raise   — union: only push the surface up where the layer is higher.
  //  lower   — clamp: only pull the surface down where the layer is lower.
  L.BLEND_OPS = ['add', 'replace', 'raise', 'lower'];
  //Unknown/legacy blend tags (normal, subtract, multiply, divide, max, min) fold as 'add'.
  L.normalizeBlend = function(b){ return L.BLEND_OPS.indexOf(b) >= 0 ? b : 'add'; };

  //Texture-layer blend modes (how a layer's coverage stacks on what's below):
  //  normal — plain over-composite (the layer's coverage wins where it paints).
  //  height — height-aware bleed-through; the shader's per-material heightBlend
  //           softens the transition (handled at render time, not in the fold).
  L.TEX_BLEND_OPS = ['normal', 'height'];
  L.normalizeTexBlend = function(b){ return L.TEX_BLEND_OPS.indexOf(b) >= 0 ? b : 'normal'; };

  //Coerce a (partial) texture payload into the full RIGHT-model shape. Idempotent.
  //  materialId — name of a map.json material this layer paints.
  //  tiling     — world units per texture repeat (passed to the shader inverted).
  //  mask       — procedural gate (none|height|slope|aspect|curvature), reused as-is.
  //  fill       — coverage SOURCE: false = painted (brush coverage from the op log);
  //               true = procedural "fill" (covers everywhere, then gated by `mask`),
  //               i.e. auto-texture — rock on slopes, dirt in valleys, etc.
  //  fromRoutes — coverage SOURCE: the layer paints no strokes; its coverage is generated
  //               from the Paths chunk's route ribbons that use this layer's material
  //               (see TextureCompositor._routesCoverage). Auto-managed by the editor.
  L.normalizeTexture = function(t){
    t = t || {};
    return {
      materialId: t.materialId || null,
      tiling:     (typeof t.tiling === 'number' && t.tiling > 0) ? t.tiling : 8,
      fill:       !!t.fill,
      fromRoutes: !!t.fromRoutes,
      mask:       L.normalizeMask(t.mask)
    };
  };

  //Next-wave chunks (Sound/Water/Paths/Lighting) share a placement-style payload shaped
  //like `objects` (instances + paths + mask), so ObjectCompositor folds them with the same
  //replay path. Paint-style authoring (ecotope/water-type/flow/physics coverage) lives in the
  //op log and folds into a CoverageField at recompute time, so it needs no extra payload here.
  //navmesh is paint-style (a walkability field) but shares the same flat payload shell here;
  //its compositor folds the painted strokes into a mask field at bake (the markers ride
  //`instances`). Binary walkable/blocked now; a future scalar can carry friction (mud/ice).
  L.PLACEMENT_KINDS = ['sound', 'water', 'paths', 'lighting', 'navmesh'];
  L.CONTENT_KINDS = ['terrain', 'texture', 'objects'].concat(L.PLACEMENT_KINDS);

  //Coerce a (partial) placement payload into the full shape. Idempotent.
  L.normalizePlacement = function(o){
    o = o || {};
    return {
      instances: o.instances || [],   //committed placements (folded from the op log)
      palette:   o.palette || [],     //authoring set (emitter clips / light presets), weight + range
      mask:      L.normalizeMask(o.mask),
      paths:     o.paths || {},        //re-editable vector runs (Line/Spline/River/Road), keyed by pathId
      params:    o.params || null      //chunk-level settings (sea level, water type, GI defaults, …)
    };
  };

  var _seq = 0;
  function _genId(kind){ return (kind || 'layer') + '-' + (++_seq) + '-' + ((Math.random() * 1e6) | 0); }

  //Build a Layer. `spec` may omit most fields; sane defaults fill in per kind.
  //Deserialization passes the full shape (including `opLog` as an array) straight through.
  L.Layer = function(spec){
    spec = spec || {};
    var kind = spec.kind || 'terrain';

    var layer = {
      id:       spec.id || _genId(kind),
      kind:     kind,
      name:     spec.name || _defaultName(kind),
      parentId: spec.parentId || null,
      collapsed: !!spec.collapsed,
      visible:  spec.visible !== false,
      opacity:  (typeof spec.opacity === 'number') ? spec.opacity : 1,
      //Blend ops differ per chunk: terrain folds heights (add/replace/raise/lower),
      //texture folds coverage (normal/height). Group nodes keep the terrain default.
      blend:    kind === 'texture' ? L.normalizeTexBlend(spec.blend) : L.normalizeBlend(spec.blend),
      opLog:    new L.OpLog((spec.opLog || []).map(_reviveOp)),
      //Root chunk groups (Terrain/Texture/Objects) are structural: locked name, not
      //deletable, fixed icon. `chunk` names which world-build pass a node belongs to;
      //subgroups + content inherit it from their root ancestor.
      root:     !!spec.root,
      chunk:    spec.chunk || null,
      _dirtyRegions: []
    };

    //Per-kind payload — kept on the layer so serialization is one flat object.
    if(kind === 'terrain'){
      layer.isBase = !!spec.isBase;            //the immovable floor (identity delta)
      layer.mask = L.normalizeMask(spec.mask); //procedural gate (none|height|slope)
    } else if(kind === 'texture'){
      //RIGHT model: one PBR material per layer with its own tiling + procedural mask.
      //Coverage (where the material shows) is painted into the op log and folded by
      //TextureCompositor into the splat tiles. `isBase` = the bottom layer that covers
      //the world fully (no painting needed); every other layer paints on top of it.
      layer.isBase = !!spec.isBase;
      layer.texture = L.normalizeTexture(spec.texture);
    } else if(kind === 'objects'){
      //instances = committed placements (folded from the op log). palette = the layer's scatter
      //set: assets this layer scatters/places, each with a weight + per-instance scale range
      //(empty → tools fall back to the single active asset). Persisted whole via serializeLayer.
      var o = spec.objects || {};
      //mask = procedural gate (none|height|slope|aspect|curvature) limiting WHERE Scatter/Line/
      //Path may drop instances (evaluated per-point at placement; baked into the committed ops).
      //paths = re-editable vector runs (Line/Path), keyed by pathId; derived by ObjectCompositor.fold
      //from the layer's `path` ops (the ops are the truth — this is just the live cache).
      layer.objects = { scatter: o.scatter || null, instances: o.instances || [], palette: o.palette || [], mask: L.normalizeMask(o.mask), paths: o.paths || {} };
    } else if(L.PLACEMENT_KINDS.indexOf(kind) >= 0){
      //Sound/Water/Paths/Lighting: one placement payload (named after the chunk so
      //serialization stays a flat single object, like `objects`).
      layer[kind] = L.normalizePlacement(spec[kind]);
    }
    return layer;
  };

  L.isGroup = function(layer){ return layer && layer.kind === 'group'; };
  L.isContent = function(layer){ return layer && L.CONTENT_KINDS.indexOf(layer.kind) >= 0; };

  function _reviveOp(o){
    //Already an Operation-shaped plain object; normalise through the factory so
    //action numbers re-seed the global counter on load.
    var op = L.Operation(o);
    L.seedActionNumber(op.action);
    return op;
  }

  function _defaultName(kind){
    if(kind === 'group')   return 'Group';
    if(kind === 'terrain') return 'Terrain Layer';
    if(kind === 'texture') return 'Texture Layer';
    if(kind === 'objects') return 'Object Layer';
    if(kind === 'sound')    return 'Sound Layer';
    if(kind === 'water')    return 'Water Layer';
    if(kind === 'paths')    return 'Paths Layer';
    if(kind === 'lighting') return 'Lighting Layer';
    if(kind === 'navmesh')  return 'Navmesh Layer';
    return 'Layer';
  }

  //Flat serializable snapshot (opLog → array).
  L.serializeLayer = function(layer){
    var out = {
      id: layer.id, kind: layer.kind, name: layer.name, parentId: layer.parentId,
      collapsed: layer.collapsed, visible: layer.visible, opacity: layer.opacity,
      blend: layer.blend, root: layer.root, chunk: layer.chunk, opLog: layer.opLog.toJSON()
    };
    if(layer.kind === 'terrain'){ out.isBase = layer.isBase; out.mask = layer.mask; }
    if(layer.kind === 'texture'){ out.isBase = layer.isBase; out.texture = layer.texture; }
    if(layer.kind === 'objects') out.objects = layer.objects;
    if(L.PLACEMENT_KINDS.indexOf(layer.kind) >= 0) out[layer.kind] = layer[layer.kind];
    return out;
  };
})();
