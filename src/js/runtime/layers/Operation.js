//Operation — one entry in a layer's op log (the event-sourced authoring truth).
//
//Every editing action (a brush drag, a program apply, a scatter edit) becomes ONE
//Operation: a serializable descriptor carrying enough to RE-APPLY it deterministically
//on replay. The op log is the source of truth; the live byte patches in BrushEngine are
//just a render cache of the last replay. Deleting an op + replaying the rest is how the
//history panel rewrites the past (see LayerReplay.js).
//
//A drag is a SINGLE op holding its ordered dab list, so neighbour-reading kernels
//(smooth/erode/ridge) reproduce byte-identical results when replayed over the same base.
//
//Classic ES5 (no build). Pure data — no DOM, no runtime deps.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  //Global monotonic action counter. Seeded from a loaded layers.json so action
  //numbers stay unique and ordered across sessions.
  var _action = 0;
  L.nextActionNumber = function(){ return ++_action; };
  L.peekActionNumber = function(){ return _action; };
  L.seedActionNumber = function(n){ if(typeof n === 'number' && n > _action) _action = n; };

  //Build an Operation. `spec` supplies the authoring fields; `action` and `ts` are
  //assigned here unless explicitly provided (deserialization passes both through).
  //  layerId  — the LAYER this op belongs to (the undo/replay tag).
  //  kind     — 'stroke' | 'program' | 'scatter' | 'clear' | 'transform' | 'bake' | 'smooth' | 'noise'.
  //             'bake' is a whole-field height delta (erosion bake) referenced by id;
  //             see LayerReplay._applyBakeDelta + the editor's generateErosionBake.
  //             'smooth' is the same delta machinery (a multi-pass relaxation of the
  //             surface) — replayed through the identical _applyBakeDelta path.
  //             'noise' is a LIVE procedural terrain layer: the payload carries only the
  //             generator spec ({noiseUid, type, seed, params, resolution, worldX, worldZ});
  //             replay resolves it to a whole-world delta grid (generated on demand,
  //             cached by content hash) and applies it through the bake machinery.
  //             Param edits file a superseding op with the same noiseUid; flattening
  //             files a 'bake' op with that noiseUid (see effectiveOps below).
  //             'clear' wipes the layer: on isolated replay it resets the surface to base,
  //             so every op before it in this layer contributes nothing.
  //  toolId   — registry tool id for 'stroke' ops (null otherwise).
  //  params   — merged tool params (UI → engine), captured so replay is faithful.
  //  payload  — everything needed to re-apply: for a stroke, the brush settings +
  //             the ordered dab list [{worldX, worldZ, rotation}].
  L.Operation = function(spec){
    spec = spec || {};
    return {
      action:  (typeof spec.action === 'number') ? spec.action : L.nextActionNumber(),
      layerId: spec.layerId || null,
      kind:    spec.kind || 'stroke',
      toolId:  spec.toolId || null,
      params:  spec.params || {},
      payload: spec.payload || {},
      ts:      spec.ts || Date.now(),
      //Cross-layer action group: ops filed together as ONE user action (a geometry
      //cut/paste also files coverage ops on the texture layers it carried along) share
      //the primary op's action number here, so undo/redo/delete treat them as a unit
      //(see layer-store). null = standalone op.
      group:   (spec.group != null ? spec.group : null),
      //Ops loaded from disk are already folded into the baked height tiles, so the
      //compositor must NOT replay them on top (that would double-apply). Set on load.
      baked:   !!spec.baked
    };
  };

  //A short human label for the history panel ("Raise · 12 dabs", "Scatter").
  L.opLabel = function(op){
    if(!op) return '';
    //The World workspace's push files one grid op per layer it painted, whatever the chunk
    //(terrain 'bake', texture 'covgrid', bed 'paint' with a grid) — label them as one thing.
    if(op.payload && op.payload.world) return 'World paint';
    var tool = op.toolId ? (op.toolId.charAt(0).toUpperCase() + op.toolId.slice(1)) : op.kind;
    if(op.kind === 'stroke'){
      var dabs = (op.payload && op.payload.dabs && op.payload.dabs.length) || 1;
      return tool + ' · ' + dabs + (dabs === 1 ? ' dab' : ' dabs');
    }
    if(op.kind === 'bake'){
      var n = (op.payload && op.payload.resolution) || 0;
      var what = (op.payload && op.payload.noiseUid) ? 'Noise (flattened)'
               : (op.toolId === 'shore') ? 'Shore bake'
               : (op.toolId === 'objshape') ? 'Object shaping'
               : (op.toolId === 'route') ? 'Route carve'
               : (op.toolId === 'import') ? 'Terrain import'
               : (op.toolId === 'curve') ? 'Height curve' : 'Erosion bake';
      if(op.toolId === 'offset'){
        var mo = (op.params && op.params.metres) || 0;
        return (mo < 0 ? 'Lower · ' : 'Raise · ') + Math.abs(+mo.toFixed(2)) + ' m';
      }
      return what + (n ? ' · ' + n + '²' : '');
    }
    if(op.kind === 'noise'){
      var nt = (op.payload && op.payload.type) || '';
      return 'Noise' + (nt ? ' · ' + nt : '');
    }
    if(op.kind === 'covgrid') return 'Shore material';
    //A saved mask's generator step ("Generate · Slope (Subtract)"); editing one files a new op.
    if(op.kind === 'mgen'){
      var mp = op.payload || {}, gt = (mp.gen && mp.gen.type) || 'fill';
      var GN = { fill: 'Fill', noise: 'Noise' }, CN = { add: 'Add', sub: 'Subtract', mul: 'Multiply', max: 'Max', min: 'Min', set: 'Replace' };
      var gname = GN[gt] || (gt.charAt(0).toUpperCase() + gt.slice(1));
      if(gt === 'noise' && mp.gen.params && mp.gen.params.type) gname += ' ' + mp.gen.params.type;
      if(mp.removed) return 'Remove · ' + gname;
      return 'Generate · ' + gname + ' (' + (CN[mp.combine] || 'Add') + ')';
    }
    if(op.kind === 'smooth'){
      var ps = (op.payload && op.payload.passes) || 0;
      return 'Smooth' + (ps ? ' · ' + ps + 'p' : '');
    }
    if(op.kind === 'clear') return 'Clear';
    if(op.kind === 'transform'){
      var tp = op.payload || {};
      if(tp.cutOnly) return 'Cut';
      if(tp.mode === 'duplicate') return 'Paste';
      if(tp.angle) return 'Rotate';
      if(tp.scale != null && tp.scale !== 1) return 'Scale';
      return 'Move';
    }
    return tool;
  };

  //Filter an op list down to the ops that may actually FOLD — the one superseding
  //filter every consumer shares (sync fold, worker replay, stream-in coherence,
  //uniform bake sampling), so no path can disagree about which ops are live:
  //  · baked ops never re-fold (already in the disk tiles);
  //  · route carves: a Paths re-carve files a NEW 'bake' op tagged with the same
  //    payload.routeId — only the LAST bake per routeId folds (both would stack);
  //  · noise specs: a param edit files a superseding op with the same
  //    payload.noiseUid, and Flatten files a 'bake' op carrying that uid — only
  //    the LAST op per noiseUid folds. Undoing the newest op un-supersedes the
  //    previous one automatically (it re-enters this filter).
  //Returns a new array of ops in original order.
  //  · object shaping: the ground a layer's trees/houses disturb is ONE derived grid per
  //    objects layer, re-rasterized whenever its instances change and filed with the same
  //    payload.shapeLayerId — only the LAST one folds, exactly like a route carve.
  L.effectiveOps = function(ops){
    var lastByRoute = {}, lastByNoise = {}, lastByShape = {}, i, op, p;
    for(i = 0; i < ops.length; i++){
      op = ops[i]; p = op.payload;
      if(op.baked || !p) continue;
      if(op.kind === 'bake' && p.routeId) lastByRoute[p.routeId] = i;
      if(op.kind === 'bake' && p.shapeLayerId) lastByShape[p.shapeLayerId] = i;
      if((op.kind === 'noise' || op.kind === 'bake') && p.noiseUid) lastByNoise[p.noiseUid] = i;
    }
    var out = [];
    for(i = 0; i < ops.length; i++){
      op = ops[i]; p = op.payload;
      if(op.baked) continue;
      if(p && op.kind === 'bake' && p.routeId && lastByRoute[p.routeId] !== i) continue;
      if(p && op.kind === 'bake' && p.shapeLayerId && lastByShape[p.shapeLayerId] !== i) continue;
      if(p && (op.kind === 'noise' || op.kind === 'bake') && p.noiseUid && lastByNoise[p.noiseUid] !== i) continue;
      out.push(op);
    }
    return out;
  };
})();
