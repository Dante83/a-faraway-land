//Raise — the canonical POINTWISE tool. Copy this file's shape for any tool whose
//new value depends only on the current pixel (lower, noise, …).
//
//KERNEL CONTRACT (see registry.js / BrushEngine.js):
//  value(ctx) returns the ABSOLUTE new normalized height in [0,1]; the engine
//  clamps. ctx = { current, worldX, worldZ, falloff, strength, amplitude, encSpan,
//  sign, params, stroke }. Multiply your effect by ctx.falloff (soft brush edge).
//  ctx.sign is +1, or -1 when the user inverts (Shift) — so the very same kernel
//  lowers when inverted.
//
//  TWO WEIGHTS, never interchangeable:
//    ctx.amplitude — how far one full dab moves the surface, in STORED units,
//      already derived from the log-mapped metres slider and layer opacity. Use it
//      for SCULPT kernels (raise, lower, noise, ridge) — it IS the strength.
//    ctx.strength  — the raw [0,1] blend weight. Use it for MIX kernels (smooth,
//      flatten, stamp) that lerp toward a target. Multiplying a sculpt kernel by it
//      would apply the slider twice.
//  ctx.encSpan is metres per 1.0 stored, for physical thresholds (see erode's talus).
//  Do NOT scale values derived from ctx.current or stroke.snapshot — they are already
//  in stored units.
//
//The dab height comes straight from ctx.amplitude, which the engine derives from the
//strength slider in ABSOLUTE METRES on a log curve (0.01 m … 500 m). `rate` survives
//only as a per-tool trim multiplier (1 = the slider's value verbatim) so a tool can be
//deliberately gentler than the slider says; it is dimensionless.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  ALand.runtime.tools.registry.register({
    id: 'raise',
    label: 'Raise',
    params: { rate: 1 },
    value: function(ctx){
      return ctx.current + ctx.sign * ctx.amplitude * ctx.params.rate * ctx.falloff;
    }
  });
})();
