//Layer — one node in the authoring stack (a content layer or a group/subfolder).
//
//Three content chunks share this one shape; only the evaluator differs downstream
//(terrain → compositor, texture → program/paint, objects → scatter):
//  kind: 'group'    — a subfolder; owns children via parentId, no content of its own.
//  kind: 'terrain'  — a heightfield delta, folded by TerrainCompositor (blend + opacity).
//  kind: 'texture'  — a PBR splat contribution, painted or program-driven.
//  kind: 'objects'  — a scatter group (instances), no compositing hierarchy.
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
  L.CONTENT_KINDS = ['terrain', 'texture', 'objects'];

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
      blend:    L.normalizeBlend(spec.blend),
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
      layer.texture = spec.texture || { mode: 'paint', channel: null, program: null };
    } else if(kind === 'objects'){
      layer.objects = spec.objects || { scatter: null, instances: [] };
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
    if(layer.kind === 'texture') out.texture = layer.texture;
    if(layer.kind === 'objects') out.objects = layer.objects;
    return out;
  };
})();
