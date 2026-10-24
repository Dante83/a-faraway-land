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
  //A terrain layer's above/below-water strength: 0..1, default 1 (as painted).
  L.normalizeWaterStrength = function(v){ return (typeof v === 'number' && isFinite(v)) ? Math.max(0, Math.min(1, v)) : 1; };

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
      fromRoutes: !!t.fromRoutes
    };
  };

  //Next-wave chunks (Sound/Water/Paths/Lighting) share a placement-style payload shaped
  //like `objects` (instances + paths + mask), so ObjectCompositor folds them with the same
  //replay path. Paint-style authoring (ecotope/water-type/flow/physics coverage) lives in the
  //op log and folds into a CoverageField at recompute time, so it needs no extra payload here.
  //navmesh is paint-style (a walkability field) but shares the same flat payload shell here;
  //its compositor folds the painted strokes into a mask field at bake (the markers ride
  //`instances`). Binary walkable/blocked now; a future scalar can carry friction (mud/ice).
  //'bed' is its OWN CHUNK (Ambience), a peer of Terrain/Texture/Objects — not a kind tucked
  //inside Sound. That distinction is the whole ergonomic point: a chunk owns a left-rail mode,
  //so selecting a bed layer arms PAINT tools that happen to paint sounds instead of textures,
  //exactly like the Texture chunk. As a kind-within-Sound it needed a second "+" button and a
  //third minimap mode to work around not being a chunk, which is the tell that it wanted to
  //be one. Sound (emitters) and Ambience (painted beds) are genuinely different verbs.
  //
  //One ambient bed / music playlist per layer, its extent painted into the op log. It rides
  //the placement shape so fold, serializeLayer, visibility gating and chunkOf work untouched —
  //only `params` is typed (see normalizeBedParams). Beds have no instances; the LAYER is the bed.
  L.PLACEMENT_KINDS = ['sound', 'bed', 'water', 'paths', 'lighting', 'navmesh'];
  L.CONTENT_KINDS = ['terrain', 'texture', 'objects'].concat(L.PLACEMENT_KINDS);

  //Coerce a (partial) placement payload into the full shape. Idempotent.
  L.normalizePlacement = function(o, kind){
    o = o || {};
    return {
      instances: o.instances || [],   //committed placements (folded from the op log)
      palette:   o.palette || [],     //authoring set (emitter clips / light presets), weight + range
      paths:     o.paths || {},        //re-editable vector runs (Line/Spline/River/Road), keyed by pathId
      //chunk-level settings (sea level, water type, GI defaults, …). Beds are the one kind
      //with a TYPED params block, because for them params IS the content.
      params:    kind === 'bed' ? L.normalizeBedParams(o.params) : (o.params || null)
    };
  };

  //How a bed layer's tracks are played. This one field is the whole ambience/music split:
  //  mix      — every track plays at once, looping. The classic ambient bed (river + wind +
  //             birds), and byte-identical to what a pre-layer bed instance exported.
  //  sequence — one track at a time, crossfaded. A music playlist / radio.
  L.BED_PLAYBACK = ['mix', 'sequence'];
  L.BED_ORDER = ['ordered', 'shuffle'];

  //Coerce a (partial) bed payload into the full shape. Idempotent.
  //  maskId     — stable plane id in the soundscape mask tile set (assigned once, never reused).
  //  hue        — LEGACY colour, 0..359. Still the fallback for a bed with nothing assigned,
  //               and still what an un-migrated project carries; a bed WITH a playlist takes
  //               its colour from the playlist instead (see bedColor).
  //  playlistId / streamId — what this bed plays. A PLAYLIST is a first-class reusable asset
  //               (name, folder, colour, mode, tracks, acoustics, situations) living in
  //               B.ambience, not a loose pile of clips on the layer; a STREAM is the same
  //               idea for a live radio endpoint. Exactly one applies — playlistId wins if
  //               both are somehow set, because a playlist is the richer thing to lose.
  //  acoustics  — false (default) ⇒ the bed is DRY: near-field, follows the listener, ignores
  //               the room. That's the music case and the old bed default. true ⇒ it picks up
  //               baked room acoustics and aims along the baked arrival vector.
  //  advanceAfterSec on a track — REQUIRED for a stream in `sequence`: a radio endpoint has no
  //               duration and never fires `ended`, so without it the playlist pins forever.
  //
  //⚠ tracks/playback/order/crossfadeSec/gapSec/acoustics/condition are still normalized here,
  //but they are MIGRATION INPUT ONLY now — they describe a pre-playlist bed. layer-store's
  //_migrateBedPlaylists lifts them into a real Playlist on load and clears them. They stay in
  //the schema because an op log is authoring truth and old projects must still round-trip.
  L.normalizeBedParams = function(p){
    p = p || {};
    var tracks = [];
    var src = p.tracks || [];
    for(var i = 0; i < src.length; i++){
      var t = src[i] || {};
      if(t.assetId == null) continue;
      var out = { assetId: t.assetId };
      if(typeof t.volume === 'number') out.volume = t.volume;
      if(typeof t.pitch === 'number') out.pitch = t.pitch;
      if(typeof t.advanceAfterSec === 'number' && t.advanceAfterSec > 0) out.advanceAfterSec = t.advanceAfterSec;
      //Endless-audio mode. Omitted when 'none' so a bed that synthesises nothing exports the
      //bytes it always did — the byte-identity guarantee for migrated worlds.
      if(t.synth === 'stat' || t.synth === 'grain') out.synth = t.synth;
      tracks.push(out);
    }
    var gap = p.gapSec;
    if(!(gap instanceof Array) || gap.length !== 2) gap = [0, 0];
    //Exactly one assignment. A bed carrying both would resolve differently in the overlay
    //(first match) than in the export (first match on a different list), and the two would
    //quietly disagree about what colour the region is.
    var playlistId = p.playlistId != null ? String(p.playlistId) : null;
    var streamId   = (playlistId == null && p.streamId != null) ? String(p.streamId) : null;
    return {
      maskId:       (p.maskId != null) ? (p.maskId | 0) : null,
      hue:          (typeof p.hue === 'number') ? ((p.hue % 360) + 360) % 360 : null,
      playlistId:   playlistId,
      streamId:     streamId,
      acoustics:    !!p.acoustics,
      playback:     L.BED_PLAYBACK.indexOf(p.playback) >= 0 ? p.playback : 'mix',
      tracks:       tracks,
      order:        L.BED_ORDER.indexOf(p.order) >= 0 ? p.order : 'ordered',
      crossfadeSec: (typeof p.crossfadeSec === 'number' && p.crossfadeSec >= 0) ? p.crossfadeSec : 3,
      gapSec:       [+gap[0] || 0, +gap[1] || 0],
      bedRadius:    (typeof p.bedRadius === 'number' && p.bedRadius > 0) ? p.bedRadius : 3,
      featherM:     (typeof p.featherM === 'number' && p.featherM >= 0) ? p.featherM : 12,
      condition:    p.condition || null,
      pool:         p.pool || null
    };
  };

  //Stable per-layer hue when the author hasn't picked one. Seeded off maskId with the same
  //*67 stride the pre-layer bed overlay used, so existing worlds keep their colours.
  L.bedHue = function(params){
    if(!params) return 0;
    if(typeof params.hue === 'number') return params.hue;
    return ((params.maskId | 0) * 67) % 360;
  };

  //The colour a bed is drawn in, as '#rrggbb' — the paint overlay, the minimap, the Ambience
  //view mode and the layer thumbnail all read this, so all four always agree.
  //
  //It comes from the ASSIGNED PLAYLIST (or stream), not the layer, because the curated
  //ambience palette is semantic: 'Cave' is a near-grey #6b6f7a and 'Forest' a desaturated
  //#4f7a52, and a hue-only encoding cannot express either — every swatch would come back at
  //68% saturation, so a cave region would read as a saturated blue on the map.
  //
  //`entry` is the resolved playlist/stream record (or null). A bed with nothing assigned
  //still needs a colour to paint with, so it falls back to the legacy hue wheel — which is
  //also exactly what a pre-playlist project reloads as.
  L.bedColor = function(params, entry){
    if(entry && typeof entry.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(entry.color)) return entry.color;
    return L.hslHex(L.bedHue(params), 0.68, 0.55);
  };

  //hsl → '#rrggbb'. h in degrees, s/l in 0..1. Here rather than in the editor because both
  //the colour fallback above and the migration (which converts an old bed's hue into its new
  //playlist's colour) need the identical conversion — two copies would drift.
  L.hslHex = function(h, s, l){
    h = (((+h || 0) % 360) + 360) % 360 / 360;
    var q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    function ch(t){
      if(t < 0) t += 1; else if(t > 1) t -= 1;
      if(t < 1 / 6) return p + (q - p) * 6 * t;
      if(t < 1 / 2) return q;
      if(t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    }
    function hx(v){ var n = Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16); return n.length < 2 ? '0' + n : n; }
    return s <= 0 ? ('#' + hx(l) + hx(l) + hx(l)) : ('#' + hx(ch(h + 1 / 3)) + hx(ch(h)) + hx(ch(h - 1 / 3)));
  };

  //A layer's (or folder's) link to a saved library mask (MaskLibrary). Multiplies with the
  //inline procedural mask. null = none.
  //  id      — MaskLibrary entry id.
  //  invert  — use 1 − mask.
  //  amount  — 0..1: how strongly the mask gates (0 = ignored, 1 = full).
  //  enabled — off keeps the link but stops it gating (like a layer eye).
  L.normalizeMaskRef = function(r){
    if(!r || r.id == null) return null;
    var a = (typeof r.amount === 'number' && r.amount === r.amount) ? Math.max(0, Math.min(1, r.amount)) : 1;
    return { id: String(r.id), invert: !!r.invert, amount: a, enabled: r.enabled !== false };
  };
  L.maskRefActive = function(r){ return !!(r && r.id != null && r.enabled !== false && r.amount > 0); };

  //Folder compositing: 'pass' = today's behaviour (a folder only multiplies its opacity and
  //visibility into its children); 'isolate' = its children composite on their own first, and
  //the RESULT blends into what is below through the folder's mask + opacity (Photoshop). A
  //folder linking a mask is always isolated (see L.groupIsolates).
  L.COMPOSE_OPS = ['pass', 'isolate'];
  L.normalizeCompose = function(c){ return c === 'isolate' ? 'isolate' : 'pass'; };
  L.groupIsolates = function(g){
    if(!g || g.kind !== 'group' || g.root) return false;
    return g.compose === 'isolate' || L.maskRefActive(g.maskRef);
  };

  //The fold PROGRAM for a bottom-to-top plan whose entries carry `gpath` (their isolating
  //folders, outermost first): [{op:'begin', gid} | {op:'layer', k} | {op:'end', gid}], with
  //'begin' at a folder's bottom and 'end' at its top. Both compositors run it — terrain
  //bottom-up (begin = start a fresh accumulator over the ground below, end = blend the folder
  //result back through its mask), texture top-down (end first). A plan with no isolating
  //folders is just its layers in order. Folders whose layers all dropped out never appear.
  L.foldProgram = function(entries){
    var prog = [], cur = [], j;
    for(var k = 0; k < entries.length; k++){
      var gp = entries[k].gpath || [], c = 0;
      while(c < cur.length && c < gp.length && cur[c] === gp[c]) c++;
      for(j = cur.length - 1; j >= c; j--) prog.push({ op: 'end', gid: cur[j] });
      for(j = c; j < gp.length; j++) prog.push({ op: 'begin', gid: gp[j] });
      prog.push({ op: 'layer', k: k });
      cur = gp;
    }
    for(j = cur.length - 1; j >= 0; j--) prog.push({ op: 'end', gid: cur[j] });
    return prog;
  };
  L.hasGroups = function(prog){
    for(var i = 0; i < prog.length; i++) if(prog[i].op !== 'layer') return true;
    return false;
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
      _dirtyRegions: [],
      //Where the layer applies: a linked mask from the project's mask library (MaskLibrary),
      //for every kind that can be gated — terrain, texture, objects layers and folders.
      maskRef:  L.normalizeMaskRef(spec.maskRef)
    };

    //Per-kind payload — kept on the layer so serialization is one flat object.
    if(kind === 'group'){
      //How a folder composites (its gate is its maskRef, like a layer's).
      layer.compose = L.normalizeCompose(spec.compose);
    } else if(kind === 'terrain'){
      layer.isBase = !!spec.isBase;            //the immovable floor (identity delta)
      //Waterline strengths: how much of this layer's change ABOVE / BELOW sea level lands
      //(TerrainCompositor splits each texel's change at the waterline). 1/1 = as painted.
      layer.aboveWater = L.normalizeWaterStrength(spec.aboveWater);
      layer.belowWater = L.normalizeWaterStrength(spec.belowWater);
    } else if(kind === 'texture'){
      //RIGHT model: one PBR material per layer with its own tiling.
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
      //paths = re-editable vector runs (Line/Path), keyed by pathId; derived by ObjectCompositor.fold
      //from the layer's `path` ops (the ops are the truth — this is just the live cache).
      layer.objects = { scatter: o.scatter || null, instances: o.instances || [], palette: o.palette || [], paths: o.paths || {} };
    } else if(L.PLACEMENT_KINDS.indexOf(kind) >= 0){
      //Sound/Bed/Water/Paths/Lighting: one placement payload (named after the kind so
      //serialization stays a flat single object, like `objects`).
      layer[kind] = L.normalizePlacement(spec[kind], kind);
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
    if(kind === 'bed')      return 'Ambient Bed';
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
    if(layer.maskRef) out.maskRef = layer.maskRef;
    if(layer.kind === 'group') out.compose = layer.compose;
    if(layer.kind === 'terrain'){
      out.isBase = layer.isBase;
      //Only when moved off the default, so untouched projects save byte-identical.
      if(layer.aboveWater !== 1 || layer.belowWater !== 1){ out.aboveWater = layer.aboveWater; out.belowWater = layer.belowWater; }
    }
    if(layer.kind === 'texture'){ out.isBase = layer.isBase; out.texture = layer.texture; }
    if(layer.kind === 'objects') out.objects = layer.objects;
    if(L.PLACEMENT_KINDS.indexOf(layer.kind) >= 0) out[layer.kind] = layer[layer.kind];
    return out;
  };
})();
