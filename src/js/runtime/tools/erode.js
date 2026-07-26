//Erode — a single-pass thermal-erosion approximation.
//
//Thermal erosion models the talus (rest-angle) process: material sitting on a
//slope steeper than the talus angle is unstable and migrates downhill until the
//slope reaches the rest angle. This kernel approximates one application of that
//process per brush stamp.
//
//Per-pixel algorithm:
//  1. Sample the 4 cardinal neighbours from the pre-stroke snapshot.
//  2. Find the lowest neighbour value `lo`.
//  3. Compute slope = current - lo.  If slope <= talus, the pixel is within the
//     rest angle — leave it untouched.
//  4. Otherwise: excess = slope - talus;
//               move    = excess * params.sediment * strength * falloff * sign
//     Positive sign (normal): erode the high side → newHeight = current - move.
//     Negative sign (Shift):  deposit / raise     → newHeight = current + move.
//  5. Clamp result to [lo, 1] so no single step undershoots the lowest neighbour.
//
//Contract reminders (see BrushEngine.js + registry.js):
//  * value() must return an ABSOLUTE normalized height in [0,1]; engine clamps.
//  * All neighbour reads via ctx.stroke.snapshot.sample(wx, wz) — NEVER live tiles.
//  * prepare(stroke) runs ONCE per stroke; cache anything stroke-global here.
//  * No I/O, no texture.needsUpdate, no history — the engine owns all that.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  ALand.runtime.tools.registry.register({
    id: 'erode',
    label: 'Erode',
    //Neighbour reads come from stroke.snapshot → the BrushEngine must build one.
    needsSnapshot: true,

    //talusM   — minimum drop IN METRES to the lowest neighbour, over the sampling
    //           distance, below which no material moves: the rest-angle dead band.
    //           A physical property of the material, so it is NOT scaled by the brush
    //           amplitude slider and does NOT change with the storage envelope — it
    //           converts to stored units via ctx.encSpan at use.
    //sediment — fraction of the excess slope moved per application [0..1].
    params: { talusM: 0.5, sediment: 0.5 },

    //Sampling distance. Reading neighbours one LOD-0 texel (~1 m) apart makes the
    //slope vanish on anything but a near-cliff, so erode did nothing. Sample at a
    //fraction of the brush radius instead (feature scale, floored at one texel) so
    //the kernel sees the real grade under the brush.
    prepare: function(stroke){
      stroke.step = Math.max(stroke.snapshot.worldPerPixel, stroke.radius * 0.12);
    },

    value: function(ctx){
      var s   = ctx.stroke.snapshot;
      var st  = ctx.stroke.step;
      var x   = ctx.worldX,  z   = ctx.worldZ;
      var cur = ctx.current;

      //Sample the 4 cardinal neighbours from the frozen pre-stroke snapshot.
      var n0 = s.sample(x - st, z);
      var n1 = s.sample(x + st, z);
      var n2 = s.sample(x, z - st);
      var n3 = s.sample(x, z + st);

      //Lowest neighbour value — the downhill reference for slope computation.
      var lo = n0;
      if(n1 < lo) lo = n1;
      if(n2 < lo) lo = n2;
      if(n3 < lo) lo = n3;

      var slope  = cur - lo;
      //`slope` is a difference of stored heights. `talusM` is authored in metres, so
      //divide by encSpan to meet it there. `sediment` is a dimensionless fraction of
      //the excess and deliberately does not scale.
      var talus  = ctx.params.talusM / (ctx.encSpan || 1);

      //Within rest angle — nothing erodes.
      if(slope <= talus) return cur;

      //Excess slope above the talus threshold, scaled by sediment + brush weight.
      var excess = slope - talus;
      var move   = excess * ctx.params.sediment * ctx.strength * ctx.falloff;

      //sign: +1 → erode (lower peak), -1 → deposit (raise toward current from lo).
      var newHeight = cur - move * ctx.sign;

      //Never overshoot below the lowest neighbour in one step (stability guard).
      if(newHeight < lo) newHeight = lo;

      return newHeight;
    }
  });
})();
