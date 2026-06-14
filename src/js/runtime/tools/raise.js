//Raise — the canonical POINTWISE tool. Copy this file's shape for any tool whose
//new value depends only on the current pixel (lower, noise, …).
//
//KERNEL CONTRACT (see registry.js / BrushEngine.js):
//  value(ctx) returns the ABSOLUTE new normalized height in [0,1]; the engine
//  clamps. ctx = { current, worldX, worldZ, falloff, strength, sign, params,
//  stroke }. Multiply your effect by ctx.falloff (soft brush edge) and by
//  ctx.strength (the UI strength, already normalized). ctx.sign is +1, or -1 when
//  the user inverts (Shift) — so the very same kernel lowers when inverted.
//
//`rate` is the height added at full strength + full falloff for one application,
//in normalized units (1.0 = the whole vertical range). 0.02 of a 220m range ≈
//4.4m at the brush centre.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  ALand.runtime.tools.registry.register({
    id: 'raise',
    label: 'Raise',
    params: { rate: 0.02 },
    value: function(ctx){
      return ctx.current + ctx.sign * ctx.strength * ctx.params.rate * ctx.falloff;
    }
  });
})();
