//LayerReplay — re-executes recorded Operations through the REAL BrushEngine.
//
//Authoring truth lives in the op logs; the live heightfield is a cache of the last
//replay. To rebuild that cache (after delete-op, or a visibility/opacity change) we
//reset the height to base (see TerrainCompositor) and replay the surviving ops in
//global action order. A height stroke was recorded as an ordered DAB list, and the
//live editor applies one paintStroke per dab — so replaying dab-by-dab reproduces the
//exact same sequence the BrushEngine saw, which is what makes neighbour-reading kernels
//(smooth/erode/ridge) deterministic.
//
//Classic ES5. Drives director.paintStroke; reuses the tool registry + brush tips.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  //Rebuild the per-dab stroke opts for one dab of a recorded stroke op. ctx supplies
  //a fresh field per call and a tip resolver (tipId → decoded BrushTip | null).
  function dabOpts(op, dab, opacity, ctx){
    var tools = ALand.runtime.tools;
    var p = op.payload || {};
    var opts = {
      tool: tools.registry.get(op.toolId),
      field: ctx.field(),
      worldX: dab.worldX, worldZ: dab.worldZ,
      radius: p.radius,
      //Layer opacity scales the per-stroke contribution. 1 = full strength.
      strength: (p.strength != null ? p.strength : 1) * (opacity != null ? opacity : 1),
      invert: !!p.invert,
      params: op.params || {},
      hardness: p.hardness || 0,
      squareness: p.squareness || 0
    };
    var tip = ctx.resolveTip ? ctx.resolveTip(p.tipId) : null;
    if(tip){ opts.tip = tip; opts.tipRotation = dab.rotation || 0; }
    return opts;
  }

  //Replay an ordered list of [{op, opacity}] through the director. Returns the
  //fresh undo commands grouped by layerId so the caller can rebuild per-layer history.
  //Only height ('geom') strokes are replayed here; splat/object replay is a later seam.
  L.LayerReplay = {
    replay: function(director, orderedOps, ctx){
      var commandsByLayer = {};
      for(var i = 0; i < orderedOps.length; i++){
        var entry = orderedOps[i], op = entry.op;
        if(!op || op.kind !== 'stroke') continue;
        if(op.payload && op.payload.mode && op.payload.mode !== 'geom') continue;
        if(!ALand.runtime.tools.registry.get(op.toolId)) continue;
        var dabs = (op.payload && op.payload.dabs) || [];
        var patches = [];
        for(var d = 0; d < dabs.length; d++){
          var cmd = director.paintStroke(dabOpts(op, dabs[d], entry.opacity, ctx));
          if(cmd && cmd.patches){ for(var k = 0; k < cmd.patches.length; k++) patches.push(cmd.patches[k]); }
        }
        if(patches.length){
          (commandsByLayer[op.layerId] = commandsByLayer[op.layerId] || []).push(_composite(patches));
        }
      }
      return commandsByLayer;
    }
  };

  //One replayed op = one undo step (mirrors bridge._sessionCommand: dabs replay
  //forward on redo, reverse on undo).
  function _composite(patches){
    return {
      undo: function(){ for(var i = patches.length - 1; i >= 0; i--) patches[i].undo(); },
      redo: function(){ for(var i = 0; i < patches.length; i++) patches[i].redo(); }
    };
  }
})();
