//ObjectCompositor — folds an objects layer's op log into a concrete instance list and
//drives the ObjectInstancer to render it. The objects analogue of TerrainCompositor /
//TextureCompositor: the op log is the authoring truth; this replays it deterministically.
//
//  place op → payload.instances:[{id, assetId, x, z, scale, rotationY, alignNormal}]  (added by id)
//  erase op → payload.removedIds:[...]                                                 (removed by id)
//  path  op → payload:{pathId, points, curve, seed, params, palette, instances:[...]}  (a re-editable
//             vector run; its baked instances are added by id, and the prior instances of the SAME
//             pathId are replaced — so editing = a new path op with the same id. The vector def is
//             surfaced on layer.objects.paths for the handle overlay / Selection editor.)
//
//Explicit-baked-instances model: every placement is a concrete record; erase deletes records.
//Object ops are never folded into baked tiles (objects have no tile store), so EVERY op
//replays regardless of the `baked` flag. The fold caches its result on layer.objects.instances
//so the right-panel minimap dot-plot reads the live set.
//
//Classic ES5. Pure data + a thin recompute() seam to the renderer.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  L.ObjectCompositor = {
    //Replay one objects layer's op log → its instance list (also cached on layer.objects).
    fold: function(layer){
      var out = [], idx = {}, paths = {}, pathIds = {}, i, j;
      if(!layer || !layer.opLog) return out;
      //Add an instance by id (later definition of the same id wins). Returns the out-index.
      function _add(inst){
        if(!inst || inst.id == null) return -1;
        if(idx[inst.id] == null){ idx[inst.id] = out.length; out.push(inst); }
        else out[idx[inst.id]] = inst;
        return idx[inst.id];
      }
      var ops = layer.opLog.ops;
      for(i = 0; i < ops.length; i++){
        var op = ops[i];
        if(op.kind === 'place'){
          var arr = (op.payload && op.payload.instances) || [];
          for(j = 0; j < arr.length; j++) _add(arr[j]);
        } else if(op.kind === 'path'){
          //A path replaces its own prior run, then re-adds the new instances + records its vector.
          var p = op.payload || {}, pid = p.pathId;
          if(pid != null){
            if(pathIds[pid]){ for(j = 0; j < pathIds[pid].length; j++){ var oi = pathIds[pid][j]; if(out[oi]) out[oi] = null; } }
            var pinsts = p.instances || [], owned = [];
            for(j = 0; j < pinsts.length; j++){ var oidx = _add(pinsts[j]); if(oidx >= 0) owned.push(oidx); }
            pathIds[pid] = owned;
            paths[pid] = { pathId: pid, points: p.points || [], curve: p.curve || 'curve',
                           seed: p.seed || 0, params: p.params || {}, palette: p.palette || [] };
          }
        } else if(op.kind === 'erase'){
          var ids = (op.payload && op.payload.removedIds) || [];
          for(j = 0; j < ids.length; j++){
            var rid = ids[j];
            if(idx[rid] != null) out[idx[rid]] = null;   //tombstone; compacted below
          }
        }
      }
      var compact = [];
      for(i = 0; i < out.length; i++) if(out[i]) compact.push(out[i]);
      if(layer.objects){ layer.objects.instances = compact; layer.objects.paths = paths; }
      return compact;
    },

    //Recompute all visible objects layers and push the merged result to the instancer.
    //plan = [{layerId, instances}]; ctx.resolveAsset(id) → library asset.
    recompute: function(director, plan, ctx){
      if(!director) return;
      var inst = director._objectInstancer ||
        (director._objectInstancer = new ALand.runtime.ObjectInstancer(director));
      inst.sync(plan || [], (ctx && ctx.resolveAsset) ? ctx.resolveAsset : null);
    },

    //Re-drop existing instances onto the (sculpted) surface without rebuilding meshes.
    redrop: function(director){
      if(director && director._objectInstancer) director._objectInstancer.redrop();
    }
  };
})();
