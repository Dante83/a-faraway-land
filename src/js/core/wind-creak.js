//core/wind-creak — a tree groaning, on the same clock as the branch you can see moving.
//
//WHAT A CREAK ACTUALLY IS. Not a sound the wind makes: a sound the TREE makes. Fibres in the
//trunk and at the branch collars load up as the crown is pushed over, hold, and then let go in
//a stick-slip release — so a creak is an event at the extremes of the sway, not something that
//rides the wind level. That is why it cannot come out of the texture voice, which knows only
//statistics: it needs to know WHERE IN THE SWING the tree is, right now.
//
//⚠ AND THAT IS EXACTLY WHY IT NEEDS THE OSCILLATOR. The wind field's `bendAt` is STATELESS by
//design — it is a convolution over the wind's own past, which is a beautiful trick and the
//reason ten thousand plants cost nothing. But a stateless answer has no phase: it can say how
//far the tree is leaning, never that it has just stopped leaning further and started coming
//back. `WindField.createOscillator()` was written for precisely this, is integrated
//ANALYTICALLY so it cannot diverge at any frame rate, and WIND.md has listed it as "the
//biggest remaining gap ... nothing calls it yet" ever since. This is its caller.
//
//COST. One oscillator per NEAR tree, which is at most a handful — the whole point of the LOD
//ladder is that only a few things are ever close enough to be themselves. The transcendentals
//depend on (wn, ζ, dt) and not on the instance, so `coefficients(dt)` is computed once per
//distinct plant and shared, which is what makes the analytic form cheap.
//
//Pure ES5. No THREE, no DOM, no audio — it emits a number per tree per frame and something
//else decides what that sounds like.

ALand.core = ALand.core || {};

(function(){

  var WC = {};

  //⚠ NOT EVERYTHING TALL CREAKS, and gating on height alone was wrong. Stick-slip is a
  //property of WOOD: fibres load, hold, and let go. A palm trunk is a fibrous monocot column
  //that bends without ever releasing like that, and so is bamboo, and so is a mast, and so is
  //a big fern. Before this, a 12 m palm groaned like an oak — height and tier were the only
  //gates, and a palm passes both. The surface row says so instead (`wind.creak`, 0..1), which
  //also lets it scale the strength rather than only switch it.
  WC.creakOf = function(cls){
    var AC = ALand.core && ALand.core.acoustics;
    if(!AC || !AC.TABLE) return 1;              //no table loaded: do not silently go silent
    var row = AC.TABLE[cls] || AC.TABLE['default'];
    var w = row && row.wind;
    return (w && typeof w.creak === 'number') ? w.creak : 0;
  };

  //Below this a plant has no trunk worth loading — grass does not creak, and a sapling barely
  //does. 4 m is also where WIND.md puts the ceiling of the bend field's tallest band, i.e.
  //exactly where the shader's answer stops being the right shape and the CPU oscillator starts
  //being the honest one. The two thresholds agreeing is not a coincidence.
  WC.MIN_HEIGHT_M = 4.0;

  //⚠ A RELEASE NEEDS THE TRUNK GENUINELY LOADED, IN ABSOLUTE TERMS — and the first version of
  //this file got that exactly backwards. It compared the lean against the tree's OWN RECENT
  //PEAK, on the reasoning that a big tree in a breeze and a small one in a gale are both
  //"working hard". Measured, that reasoning is wrong twice over:
  //
  //  · it fired every 2.1 seconds — essentially the refractory period, i.e. as often as it
  //    possibly could. A driven oscillator's magnitude barely dips below its own recent peak,
  //    so a gate set against that peak is not a gate.
  //  · and it creaked MORE in a 2.5 m/s breeze than in a 20 m/s gale (110 against 78 over
  //    three minutes), which is the opposite of a tree. Normalising against the tree's own
  //    response divides the wind out completely; what was left was the shape of the noise.
  //
  //So the threshold is TIP TRAVEL AS A FRACTION OF HEIGHT, through `swayFrac` — the same
  //fitted law the shader's sway is built on, absolute, scale-invariant, and already the number
  //this repo thinks in.
  //
  //MEASURED, on a 14 m tree, three real minutes per row: the tip travel reached at each
  //turnover of the swing, and what each candidate trigger would then fire.
  //
  //   U m/s   median   p90     p99      creaks/min at 0.025 / 0.04 / 0.06
  //   2.5     0.0020   0.0030  0.0045      0.0      0.0      0.0
  //   4       0.0059   0.0089  0.0143      0.0      0.0      0.0
  //   5.5     0.0101   0.0177  0.0241      0.3      0.0      0.0
  //   7       0.0167   0.0271  0.0380      8.3      0.7      0.0
  //   9       0.0249   0.0461  0.0624     19.0      9.3      2.0
  //   12      0.0431   0.0759  0.1079     25.3     20.7     12.3
  //   16      0.0721   0.1166  0.1600     26.0     25.7     23.3
  //   20      0.1071   0.1749  0.2281     26.3     26.0     24.7
  //
  //Two things worth keeping out of that table. The 5.5 m/s median is 0.0101 — WIND.md's own
  //reference point for this law is "a 15 m tree's tip travels ~1% of its height at 5 m/s", so
  //the law is landing exactly where it was fitted, which is the check that the drag round trip
  //below is right rather than merely plausible. And 26/min is a CEILING, not a rate: it is how
  //often a 14 m tree turns over at all (~0.36 Hz), so past about 16 m/s the trigger stops
  //mattering and the swing rate is what you hear.
  //
  //0.06 is the pick: silent up to a fresh breeze, occasional at 9 m/s, constant in a gale.
  //0.025 fired eight times a minute at 7 m/s, which is a tree that never shuts up.
  WC.SWAY_TRIGGER = 0.06;

  //Fully loaded, for the strength ramp — about where a tree starts to look alarming, and near
  //the p90 of a 20 m/s blow.
  WC.SWAY_FULL = 0.16;

  //Stick-slip does not fire on every swing; the fibres have to re-set. A refractory period
  //stops a resonant tree from creaking twice a second forever, which reads as a machine.
  WC.REFRACTORY_S = 1.1;

  WC.create = function(){
    var banks = {};        //key -> { osc, plant, peak, cool, k, dt }
    var api = {};

    //Step every near, tall source and stamp `creak` (0 = nothing, 0..1 = a release this frame)
    //onto it.
    //
    //  drive(x, z, heightM) -> {x, z}   the plant's drag vector; the caller supplies it because
    //                                   it owns the wind field and this module must not.
    //  field                            THE FIELD INSTANCE, not the WindField module.
    //
    //⚠ THE INSTANCE, and that distinction bit once. `naturalHzForHeight` and `dampingForHeight`
    //are on BOTH — they are module-scope laws so the Configure panel can quote them without
    //building a field — but `createOscillator` exists only on an instance. Passing the module
    //looks right, type-checks nowhere, and throws on the first tall tree.
    api.step = function(voices, dt, drive, field){
      if(!(dt > 0) || dt > 0.25) dt = 0.016;      //a backgrounded tab must not fire a burst
      var seen = {}, i, v;
      for(i = 0; i < voices.length; i++){
        v = voices[i];
        v.creak = 0;
        if(v.tier !== 'near' || !(v.heightM >= WC.MIN_HEIGHT_M)) continue;
        var woody = WC.creakOf(v.cls);
        if(!(woody > 0)) continue;              //a palm, a bamboo, a reed: tall, and silent
        seen[v.key] = 1;
        var b = banks[v.key];
        if(!b){
          var hz = field.naturalHzForHeight(v.heightM), z = field.dampingForHeight(v.heightM);
          b = banks[v.key] = { osc: field.createOscillator(hz, z), cool: 0, k: null, dt: 0 };
        }
        var d = drive(v.x, v.z, v.heightM);
        if(!d) continue;
        //Recompute the step coefficients only when dt actually changes — they are three
        //transcendentals and the frame time is nearly constant.
        if(b.dt !== dt){ b.k = b.osc.coefficients(dt); b.dt = dt; }
        var before = b.osc.x * b.osc.x + b.osc.z * b.osc.z;
        b.osc.step(d.x, d.z, b.k);
        var after = b.osc.x * b.osc.x + b.osc.z * b.osc.z;
        var lean = Math.sqrt(after);
        b.cool -= dt;

        //The oscillator's displacement is in units of drag ÷ ωn², so multiplying by ωn² —
        //which is exactly 1/k.inv, already computed — recovers the DRAG this lean corresponds
        //to, and swayFrac turns that into tip travel as a fraction of the tree's height. That
        //round trip is why the threshold can be a real, quotable number instead of a tuning
        //constant with no units.
        var frac = field.swayFrac(lean / b.k.inv, v.heightM, 1);

        //THE EVENT: the swing has just turned over (energy was rising, now it is not) while
        //the tip is past SWAY_TRIGGER. Testing the TURN rather than the level is what puts the
        //creak at the extreme of the visible sway instead of sprinkling it through the middle
        //of the swing, where it would read as a rattle.
        if(b.cool <= 0 && after < before && frac > WC.SWAY_TRIGGER){
          b.cool = WC.REFRACTORY_S;
          var f = (frac - WC.SWAY_TRIGGER) / (WC.SWAY_FULL - WC.SWAY_TRIGGER);
          f = (f < 0.05 ? 0.05 : (f > 1 ? 1 : f)) * woody;
          v.creak = f;
        }
      }
      //Forget trees that are no longer near, or the bank grows for the length of the session.
      for(var k in banks) if(banks.hasOwnProperty(k) && !seen[k]) delete banks[k];
      return voices;
    };

    api.count = function(){ var n = 0, k; for(k in banks) if(banks.hasOwnProperty(k)) n++; return n; };

    return api;
  };

  ALand.core.WindCreak = WC;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = ALand.core.WindCreak; }
