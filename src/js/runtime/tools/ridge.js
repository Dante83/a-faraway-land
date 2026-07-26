//Ridge — a NEIGHBOURHOOD tool that sharpens ridgelines and creases.
//
//Intent: the opposite of Smooth. Where Smooth eases each pixel toward its
//neighbours, Ridge accentuates the medium-scale crests and gullies under the
//brush — peaks get peakier, valleys deeper, crease lines crisper.
//
//Algorithm (per pixel) — a band-pass, NOT a raw unsharp mask:
//  meanNarrow = averaged ring at ~0.10·radius   (keeps medium ridge structure)
//  meanWide   = averaged ring at ~0.32·radius   (removes it)
//  ridge      = meanNarrow - meanWide           (the crest/gully signal)
//  newHeight  = current + sign * ridge * sharpness * strength * falloff
//
//Why two AVERAGED rings instead of the textbook `current - 4neighbourMean`:
//that classic form amplifies the highest frequency hardest, so a single noisy
//texel diverges from its neighbours, gets amplified, diverges more — and across
//a drag's repeated dabs it explodes into 1-texel needles (the spikes we saw).
//Here both terms are means, so the ridge signal carries NO texel-frequency
//content; we add a smooth medium-scale bump onto `current` and never feed
//single-texel noise back into itself. A per-dab cap is a final safety belt.
//
//KERNEL CONTRACT REMINDERS (see registry.js / BrushEngine.js):
//  - value(ctx) returns an ABSOLUTE normalized height in [0,1]; engine clamps.
//  - Neighbour reads come from ctx.stroke.snapshot.sample(), NOT live tiles.
//  - snapshot.worldPerPixel is one LOD-0 texel in world units.
//  - prepare(stroke) caches stroke-global values; value() must stay cheap.
//  - ctx.sign is +1 normally, -1 when user holds Shift (inverts ridge → soften crease).
//  - Multiply effect by ctx.falloff and ctx.strength.
//  - NEVER touch tiles, textures, history, director, or other files.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){

  //A single dab may move a pixel by at most the amplitude the user dialled in — the
  //runaway guard is now just "no more than one dab's worth", which is both simpler
  //and world-scale-independent (see ctx.amplitude in raise.js).

  ALand.runtime.tools.registry.register({
    id: 'ridge',
    label: 'Ridge',
    //Neighbour reads come from stroke.snapshot → the BrushEngine must build one.
    needsSnapshot: true,
    params: { sharpness: 0.7 },

    //Two sampling radii (world units) define the band-pass. Both are floored at
    //a texel so a tiny brush still has a valid stencil; otherwise they scale with
    //the brush, so Ridge sharpens at the FEATURE scale you're painting at rather
    //than the 1-texel scale (which is what produced noise).
    prepare: function(stroke){
      var wpp = stroke.snapshot.worldPerPixel;
      stroke.stepNarrow = Math.max(wpp,     stroke.radius * 0.10);
      stroke.stepWide   = Math.max(wpp * 2, stroke.radius * 0.32);
    },

    value: function(ctx){
      var s  = ctx.stroke.snapshot;
      var x  = ctx.worldX, z = ctx.worldZ;
      var sn = ctx.stroke.stepNarrow, sw = ctx.stroke.stepWide;

      //Averaged 4-sample rings at the two scales. Averaging filters out the
      //texel-frequency noise that the old form amplified.
      var meanNarrow = (
        s.sample(x - sn, z) + s.sample(x + sn, z) +
        s.sample(x, z - sn) + s.sample(x, z + sn)
      ) * 0.25;
      var meanWide = (
        s.sample(x - sw, z) + s.sample(x + sw, z) +
        s.sample(x, z - sw) + s.sample(x, z + sw)
      ) * 0.25;

      //Band-pass ridge signal: positive on crestlines, negative in gullies.
      var ridge = meanNarrow - meanWide;

      //`ridge` comes from snapshot samples, so it is ALREADY in stored units — the
      //band-pass signal scales with the terrain itself and needs no conversion. The
      //cap is the authored quantity, and it is one dab's amplitude.
      var delta = ctx.sign * ridge * ctx.params.sharpness * ctx.strength * ctx.falloff;
      var cap = ctx.amplitude;
      if(delta >  cap) delta =  cap;
      else if(delta < -cap) delta = -cap;

      return ctx.current + delta;
    }
  });
})();
