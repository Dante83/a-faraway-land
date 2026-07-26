//Flatten — the canonical AGGREGATE tool. Copy this shape for any tool that needs
//a value computed once over the whole brush footprint before per-pixel work
//(level/plateau tools, stamp anchoring, …).
//
//The plateau target is decided ONCE in prepare(stroke) and stashed on the stroke,
//so every pixel eases toward the same level (computing it per-pixel from live data
//would drift as the stroke writes). Two modes:
//  'mean'   — flatten toward the average height under the brush (snapshot.mean);
//  'center' — flatten toward the height at the brush centre (snapshot.sample).
//The editor may also pass an explicit params.level in [0,1] to target an absolute
//height; that wins when provided.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  ALand.runtime.tools.registry.register({
    id: 'flatten',
    label: 'Flatten',
    //prepare() reads stroke.snapshot (sample/mean) → the BrushEngine must build one.
    needsSnapshot: true,
    params: { mode: 'mean' },
    prepare: function(stroke){
      if(typeof stroke.params.level === 'number'){
        stroke.target = stroke.params.level;
      } else if(stroke.params.mode === 'center'){
        stroke.target = stroke.snapshot.sample(stroke.worldX, stroke.worldZ);
      } else {
        stroke.target = stroke.snapshot.mean;
      }
    },
    value: function(ctx){
      var w = ctx.strength * ctx.falloff;
      return ctx.current + (ctx.stroke.target - ctx.current) * w;
    }
  });
})();
