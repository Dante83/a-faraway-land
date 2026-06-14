//Lower — pointwise, the exact mirror of raise. Kept as its own tool so the
//palette has an explicit Lower button (and so Shift on Lower raises, etc.). The
//only difference from raise is the built-in negative sign.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  ALand.runtime.tools.registry.register({
    id: 'lower',
    label: 'Lower',
    params: { rate: 0.02 },
    value: function(ctx){
      return ctx.current - ctx.sign * ctx.strength * ctx.params.rate * ctx.falloff;
    }
  });
})();
