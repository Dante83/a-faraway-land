//sky-photometry.test.js — the SI numbers a-land now lights itself with.
//
//WHAT IS WORTH TESTING HERE, AND WHAT IS NOT. Almost every constant in SkyPhotometry is a
//transmittance — a ratio — and ratios are not worth asserting: they come from SunCycle's tables,
//which sun-cycle.test.js already covers. Exactly ONE number is load-bearing and absolute, and it
//is the one every other quantity hangs off: top-of-atmosphere solar illuminance. If that is
//right and the shapes are right, the whole model is calibrated. If it drifts, everything drifts
//together and silently, because nothing in the render will look obviously wrong — it will just
//be uniformly the wrong number of stops, which is precisely the failure that cost three sessions.
//
//The other class of test here is CONTINUITY. The sky model switches from an analytic branch to a
//published twilight table at +10 degrees, and the exposure curve switches from "believe the
//meter" to partial night adaptation at EV100 8. A discontinuity at either seam is a step in the
//exposure, which reads as the entire world flickering as the sun crosses an invisible line.
//
//Run headless: no THREE, no DOM, no sky.

global.ALand = { runtime: {}, core: {} };

var path = require('path');
require(path.join(__dirname, '..', '..', 'src', 'js', 'core', 'sun-cycle.js'));
var P = require(path.join(__dirname, '..', '..', 'src', 'js', 'runtime', 'shading', 'SkyPhotometry.js'));

var passed = 0, failed = 0;
function ok(cond, msg){
  if(cond){ passed++; }
  else { failed++; console.log('  [FAIL] ' + msg); }
}
function near(a, b, tol, msg){ ok(Math.abs(a - b) <= tol, msg + ' (got ' + a + ', want ' + b + ' +-' + tol + ')'); }
function deg(d){ return d * Math.PI / 180; }
function ev(o){ return P.evaluate(o); }

//--- 1. the anchor -------------------------------------------------------------------------
//
//Bruneton's spectral-radiance-to-luminance factors applied to his TOA spectral irradiance.
//Published extraterrestrial solar illuminance is ~133,000 lux. This is the ONLY absolute
//number in the module; everything else is a ratio against it.
near(P.luma(P.TOA_LUX), 132541, 2,
     'TOA solar illuminance reproduces the published 133,000 lux to 0.3%');
ok(P.TOA_LUX[0] > P.TOA_LUX[1] && P.TOA_LUX[1] > P.TOA_LUX[2],
   'TOA is R > G > B per channel before any atmosphere');

//--- 2. clear-sky daylight lands in the published bands -------------------------------------
(function(){
  var noon = ev({sunAltitude: deg(90), moonAltitude: -1});
  var dni = P.luma(noon.sunLuxRGB), dhi = P.luma(noon.skyLuxRGB);

  ok(dni > 90000 && dni < 115000, 'clear noon direct-normal is 90-115 klx (got ' + dni.toFixed(0) + ')');
  ok(dhi > 8000 && dhi < 20000, 'clear noon diffuse-horizontal is 8-20 klx (got ' + dhi.toFixed(0) + ')');
  ok(noon.globalHorizontalLux > 100000 && noon.globalHorizontalLux < 130000,
     'clear noon global-horizontal is 100-130 klx (got ' + noon.globalHorizontalLux.toFixed(0) + ')');
  ok(noon.ev100 > 15.2 && noon.ev100 < 16.2, 'clear noon meters to EV100 15.2-16.2');
  ok(noon.directIsSun === true, 'the sun is the dominant source at noon');
})();

//--- 3. THE ISO CONVENTION, which is the whole point of the exposure equation ----------------
//
//A surface of albedo `a` under the metered condition must land at (a/0.18) * 0.1042 scene-linear
//REGARDLESS of how bright the scene is. If this holds across fifteen stops of daylight, the
//meter and the exposure are consistent and three's ACES curve is receiving what it expects.
//This single property is what makes "is the terrain too dark" answerable instead of a matter of
//opinion.
(function(){
  var albedo = 0.3, target = (albedo / 0.18) * (12.5 / 1.2 / 100);
  var worst = 0;
  for(var d = 90; d >= 12; d -= 1){
    var e = ev({sunAltitude: deg(d), moonAltitude: -1});
    var lin = albedo * e.globalHorizontalLux / Math.PI * e.exposure;
    worst = Math.max(worst, Math.abs(Math.log(lin / target) / Math.LN2));
  }
  ok(worst < 1e-9, 'an albedo-0.3 surface lands on the same scene-linear value at every ' +
                   'daylight sun angle (worst drift ' + worst.toExponential(2) + ' stops)');
})();

//--- 4/5. continuity, tested as the ABSENCE OF A JUMP ---------------------------------------
//
//The sky model hands over from an analytic branch to a published twilight table at +10 degrees,
//and the exposure curve switches to partial night adaptation at EV100 8. A step at either seam
//is a step in the exposure, which reads as the whole world flickering as the sun crosses an
//invisible line.
//
//BOUNDING THE STEP SIZE DOES NOT TEST THIS, and the first version of this test made exactly that
//mistake. Twilight is genuinely steep — 2.6 decades between -6 and -12 degrees — so the largest
//sample-to-sample step is dominated by the real slope and says nothing about whether the function
//jumps. What distinguishes a slope from a jump is how the step behaves when you sample FINER: a
//continuous function's worst step halves when the spacing halves, a jump's does not move.
//So sample twice and compare.
function worstStep(f, from, to, step){
  var worst = 0, prev = null;
  for(var d = from; d >= to; d -= step){
    var y = f(d);
    if(prev !== null) worst = Math.max(worst, Math.abs(y - prev));
    prev = y;
  }
  return worst;
}
function assertNoJump(label, f, from, to){
  var coarse = worstStep(f, from, to, 0.04);
  var fine   = worstStep(f, from, to, 0.01);
  //A jump survives refinement; a slope shrinks with it. 4x finer sampling on a continuous
  //function gives at most ~1/4 the step, so anything under half is comfortably not a jump.
  ok(fine < coarse * 0.5,
     label + ' has no jump discontinuity (step at 0.04deg ' + coarse.toExponential(2) +
     ' -> at 0.01deg ' + fine.toExponential(2) + '; a jump would not shrink)');
}

assertNoJump('log sky illuminance, across the +10deg handover and all of twilight',
             function(d){ return Math.log10(P.luma(P.skyLuxRGB(deg(d), 2))); }, 20, -20);

assertNoJump('EV100, through sunset and the night-adaptation knee',
             function(d){ return ev({sunAltitude: deg(d), moonAltitude: -1}).ev100; }, 30, -25);

//--- 4b. AND THE DERIVATIVE, which is the one that actually got caught in a browser ----------
//
//The tests above pin the VALUE, and the value was never wrong. What shipped was a corner in the
//SLOPE: at the old hard handover from the analytic sky model to the published twilight table,
//the darkening rate went from 0.064 to 0.317 stops per degree of altitude in a single frame —
//a fivefold change in how fast the world was going dark, at one fixed sun angle, every dusk.
//It was reported as the scene going "boink" and then fading faster, and no value-continuity
//test can see it: 8428 -> 8240 -> 8218 lux is a perfectly smooth sequence.
//
//Straight log-linear interpolation between table entries had the same fault at every node, so
//dusk carried five more of them at 5, 2, 0, -3 and -6 degrees. Both are gone: the branches
//crossfade with smoothstep (zero slope at each band edge) and the table interpolates with a
//monotone cubic instead of straight segments.
(function(){
  function slope(a){
    var hi = P.luma(P.skyLuxRGB(deg(a + 0.025), 2));
    var lo = P.luma(P.skyLuxRGB(deg(a - 0.025), 2));
    return Math.log(hi / lo) / Math.LN2 / 0.05;
  }
  var worst = 0, at = 0, prev = null;
  //Stop above the table's own floor at -18: there the curve deliberately flattens onto a
  //constant, which is a real corner and lives at 0.0006 lux where nothing is visible.
  for(var a = 40; a >= -16; a -= 0.05){
    var sl = slope(a);
    if(prev !== null){ var j = Math.abs(sl - prev); if(j > worst){ worst = j; at = a; } }
    prev = sl;
  }
  ok(worst < 0.1, 'the darkening RATE has no corner from 40deg to -16deg (worst ' +
                  worst.toFixed(4) + ' stops/deg at ' + at.toFixed(2) + 'deg; the shipped bug was 0.253)');

  //The specific seams, named, because those are the ones that were wrong. Compared between
  //ADJACENT samples, not across a wide baseline: this curve genuinely steepens as the sun sets
  //(0.48 stops/deg at 4 degrees, 0.71 at 2), so measuring 0.4 degrees either side of a node
  //reports real curvature and calls it a corner. A corner is a jump between NEIGHBOURS.
  function cornerAt(a){
    return Math.max(Math.abs(slope(a + 0.05) - slope(a)), Math.abs(slope(a) - slope(a - 0.05)));
  }
  ok(cornerAt(10) < 0.05, 'the analytic/table crossfade at 10deg has no corner');
  ok(cornerAt(4) < 0.05, 'the bottom of the blend band has no corner');
  ok(cornerAt(2) < 0.05, 'a table NODE has no corner (log-linear segments put one at every entry)');
  ok(cornerAt(5) < 0.05, '...and so does the 5deg node');
  ok(cornerAt(0) < 0.05, '...and the horizon node');

  //MONOTONE, i.e. the cubic must not overshoot. Ringing here is the sky getting BRIGHTER as the
  //sun sets, which is worse than the corner it replaced — which is why this uses Fritsch-Carlson
  //tangents rather than Catmull-Rom.
  var bad = 0, py = Infinity;
  for(var b = 40; b >= -20; b -= 0.05){
    var v = P.luma(P.skyLuxRGB(deg(b), 2));
    if(v > py + 1e-9) bad++;
    py = v;
  }
  ok(bad === 0, 'the interpolated sky never brightens as the sun sets (' + bad + ' reversals)');

  //The published data must still be reproduced exactly at its own nodes — a smooth interpolant
  //that no longer passes through the measurements would be a different claim entirely.
  [[10, 12000], [5, 4000], [2, 1500], [0, 400], [-3, 50], [-6, 3.4], [-12, 0.008], [-18, 0.0006]]
    .forEach(function(row){
      var got = P._twilightLux(row[0]);
      ok(Math.abs(got / row[1] - 1) < 1e-6,
         'the table still passes exactly through ' + row[0] + 'deg = ' + row[1] + ' lux');
    });
})();

//--- 6. monotonicity ------------------------------------------------------------------------
(function(){
  var bad = 0, prev = Infinity;
  for(var d = 90; d >= -20; d -= 0.1){
    var g = ev({sunAltitude: deg(d), moonAltitude: -1}).globalHorizontalLux;
    if(g > prev + 1e-9) bad++;
    prev = g;
  }
  ok(bad === 0, 'global-horizontal illuminance falls monotonically as the sun sets (' + bad + ' reversals)');
})();

//--- 7. the twilight anchors ----------------------------------------------------------------
//
//These are published measurements, so they are checked as ORDERS OF MAGNITUDE rather than to a
//tolerance — the table is rescaled to meet the analytic branch at +10, so the absolute values
//shift by a constant factor and only the SHAPE is a claim.
(function(){
  var t = P._twilightLux;
  near(t(0), 400, 1, 'sunset: 400 lux');
  near(t(-6), 3.4, 0.01, 'end of civil twilight: 3.4 lux');
  near(t(-12), 0.008, 1e-5, 'end of nautical twilight: 0.008 lux');
  near(t(-18), 0.0006, 1e-6, 'end of astronomical twilight: 0.0006 lux');
  //INTERPOLATED IN LOG, NOT IN VALUE. Halfway between -6 (3.4 lux) and -12 (0.008) must land
  //near the GEOMETRIC mean (0.165), not the arithmetic one (1.70). A value-linear interpolant is
  //a straight line through six decades and it renders nautical twilight as broad daylight.
  //
  //Bounded rather than exact: the curve is a monotone CUBIC now, so the midpoint is no longer
  //precisely the geometric mean — pinning it to that number was pinning the log-LINEAR
  //implementation, and the assertion failed the moment the interpolation improved. What actually
  //matters is the decade, so that is what is asserted.
  ok(t(-9) > 0.05 && t(-9) < 0.5,
     'the table interpolates in log, not in value (got ' + t(-9).toFixed(4) +
     '; geometric mean 0.165, arithmetic mean 1.70)');
  ok(t(-40) === t(-18), 'below astronomical twilight the table holds its floor');
})();

//--- 8. the moon ----------------------------------------------------------------------------
(function(){
  var full = P.luma(P.moonLuxRGB(deg(90), 0, 2));
  ok(full > 0.15 && full < 0.35, 'full moon at the zenith delivers 0.15-0.35 lux (got ' + full.toFixed(3) + ')');

  //THE ONE THAT REJECTS THE OBVIOUS WRONG ANSWER. At first quarter the disc is HALF LIT, so the
  //tempting model is (1+cos a)/2 = 0.5. The real figure is ~9%: the lit half is foreshortened and
  //the regolith backscatters hard. A 5x error here is what makes moonlit scenes read as overcast
  //afternoons, and it is invisible unless you assert it.
  var q = P._moonPhaseFactor(Math.PI / 2);
  ok(q > 0.06 && q < 0.13, 'first quarter delivers 6-13% of full, not 50% (got ' +
                           (q * 100).toFixed(1) + '%)');
  near(P._moonPhaseFactor(0), 1, 1e-12, 'full moon is the unit of the phase law');
  ok(P._moonPhaseFactor(Math.PI) < 0.002, 'a new moon delivers essentially nothing');

  //Below the horizon it delivers nothing at all, and asking must not produce a negative.
  ok(P.luma(P.moonLuxRGB(deg(-5), 0, 2)) === 0, 'a set moon delivers zero');

  //The moon becomes the dominant source only once the sun is well down.
  var night = ev({sunAltitude: deg(-20), moonAltitude: deg(60), moonPhase: 0});
  ok(night.directIsSun === false, 'at night the moon is the dominant source');
  var day = ev({sunAltitude: deg(30), moonAltitude: deg(60), moonPhase: 0});
  ok(day.directIsSun === true, 'a daytime moon does not steal the shadow direction from the sun');
})();

//--- 9. night keeps its ORDER ---------------------------------------------------------------
//
//The reason partial adaptation was chosen over a hard EV floor: a floor flattens full moon and
//new moon onto the same exposure, and then the only difference between them is gone. Rendered
//night must stay ordered, and it must stay visible.
(function(){
  var fullM  = ev({sunAltitude: deg(-30), moonAltitude: deg(90), moonPhase: 0});
  var quartM = ev({sunAltitude: deg(-30), moonAltitude: deg(90), moonPhase: Math.PI / 2});
  var none   = ev({sunAltitude: deg(-30), moonAltitude: -1});

  ok(fullM.globalHorizontalLux > quartM.globalHorizontalLux,
     'a full moon really does deliver more light than a quarter moon');
  ok(quartM.globalHorizontalLux > none.globalHorizontalLux, '...and a quarter more than none');
  ok(fullM.ev100 > quartM.ev100 && quartM.ev100 > none.ev100,
     'and the RENDERED exposure preserves that order (a hard floor would flatten it)');

  //Visible, not black. An albedo-0.3 ground under a full moon must survive into a value the
  //display can show. 1e-3 scene-linear is black; a hard floor at EV100 4 produced exactly that.
  var lin = 0.3 * fullM.globalHorizontalLux / Math.PI * fullM.exposure;
  ok(lin > 0.005, 'moonlit ground renders visibly, not black (' + lin.toFixed(4) + ' scene-linear)');
  ok(lin < 0.2, '...and not as bright as day');

  //Compressed, not literal: fifteen real stops must not become fifteen rendered stops.
  var realSpread = Math.log(fullM.globalHorizontalLux / none.globalHorizontalLux) / Math.LN2;
  var shownSpread = fullM.ev100 - none.ev100;
  ok(shownSpread < realSpread, 'night is compressed rather than metered literally');
  ok(shownSpread > 1, '...but not flattened away entirely');

  //HOW FAR under the grey card a full moon renders. At NIGHT_ADAPT 0.7 it was 3.6 stops (on
  //peaceful-island, a forest you could get lost in); a moonlit night should read as dim, not
  //as black. Two stops is the line.
  var under = fullM.ev100 - fullM.meteredEV100;
  ok(under > 0 && under <= 2.0, 'a full moon renders within 2 stops of the grey card (' + under.toFixed(2) + ' under)');

  //The exported tunables are LIVE. They were copies the closure never read, so a console
  //tweak silently did nothing.
  var keep = P.NIGHT_ADAPT;
  P.NIGHT_ADAPT = 1.0;
  var literal = ev({sunAltitude: deg(-30), moonAltitude: deg(90), moonPhase: 0});
  P.NIGHT_ADAPT = keep;
  near(literal.ev100, literal.meteredEV100, 1e-9, 'NIGHT_ADAPT = 1 (set live on the module) meters the night literally');
})();

//--- 9b. one exposure for ground and sky: the twilight cap ----------------------------------
//skyMatchFloorEV bounds P = exposure x envScale at SKY_MATCH_MAX. Values measured on
//peaceful-island 2026-10-06 (envScale = lux per raw dome unit, uncapped EV): it must leave noon
//and night alone, and pull the dusk bulge down.
(function(){
  var cases = [
    {name: 'noon',     envY: 11369, ev: 15.50, binds: false},
    {name: 'sun +5',   envY: 4570,  ev: 10.89, binds: false},
    {name: 'night',    envY: 0.24,  ev: -2.34, binds: false},
    {name: 'dusk -1',  envY: 616,   ev: 6.37,  binds: true},
    {name: 'dusk -4',  envY: 222,   ev: 3.93,  binds: true}
  ];
  cases.forEach(function(c){
    var f = P.skyMatchFloorEV(c.envY);
    ok((f > c.ev) === c.binds, 'twilight cap ' + (c.binds ? 'BINDS' : 'leaves alone') + ' ' + c.name +
       ' (floor ' + f.toFixed(2) + ' vs EV ' + c.ev + ')');
    var shown = Math.max(c.ev, f), Pv = (1 / (1.2 * Math.pow(2, shown))) * c.envY;
    ok(Pv <= P.SKY_MATCH_MAX + 1e-9, '…and the ground is never drawn brighter than the cap allows (' + c.name + ', P ' + Pv.toFixed(2) + ')');
  });
  //Sunrise at +3 deg measured P 3.01 — right ON the cap, so it moves by a rounding error, no more.
  ok(Math.max(9.66, P.skyMatchFloorEV(2914)) - 9.66 < 0.05, 'sunrise (+3 deg) is moved by < 0.05 stop');
  ok(P.skyMatchFloorEV(0) === null && P.skyMatchFloorEV(NaN) === null, 'no captured sky → no cap');
  var keep = P.SKY_MATCH_MAX, at3 = P.skyMatchFloorEV(616);
  P.SKY_MATCH_MAX = 6;
  var at6 = P.skyMatchFloorEV(616);
  P.SKY_MATCH_MAX = keep;
  near(at3 - at6, 1, 1e-9, 'SKY_MATCH_MAX is live: doubling it lowers the floor by exactly one stop');
})();

//--- 10. hue moves the right way ------------------------------------------------------------
(function(){
  var bad = 0, prev = -Infinity;
  for(var d = 90; d >= 2; d -= 0.5){
    var s = P.sunLuxRGB(deg(d), 2);
    var rb = s[0] / s[2];
    if(rb < prev - 1e-9) bad++;
    prev = rb;
  }
  ok(bad === 0, 'the beam reddens monotonically as the sun sets (' + bad + ' reversals)');

  var high = P.skyLuxRGB(deg(80), 2), low = P.skyLuxRGB(deg(3), 2);
  ok(high[2] > high[0], 'a high sky is blue-dominant');
  ok(low[2] / P.luma(low) < high[2] / P.luma(high), '...and loses that blue dominance at dusk');

  //...but after sunset it is blue again (the blue hour, then the moonlit or starlit sky), not the
  //neutral grey 1 - T gives once the beam is gone (2026-10-03).
  [-4, -8, -12, -20, -45].forEach(function(d){
    var s = P.skyLuxRGB(deg(d), 2);
    ok(s[2] > 1.2 * s[0] && s[2] > s[1], 'the sky at ' + d + ' deg is blue-dominant (' + s.map(function(v){ return (v / s[2]).toFixed(2); }).join(', ') + ')');
  });
  //The hue change moves colour only: luma is continuous across the blend band.
  var worst = 0;
  for(var d2 = 4; d2 > -6; d2 -= 0.05){
    var a1 = P.luma(P.skyLuxRGB(deg(d2), 2)), a2 = P.luma(P.skyLuxRGB(deg(d2 - 0.05), 2));
    worst = Math.max(worst, Math.abs(Math.log(a1 / a2)));
  }
  ok(worst < 0.05, 'the sky\'s luma has no step through the hue blend (worst ' + worst.toFixed(4) + ' log per 0.05 deg)');
})();

//--- 11. a full day, with nothing finite left to chance -------------------------------------
(function(){
  var bad = 0;
  for(var i = 0; i <= 2000; i++){
    var a = deg(-90 + 180 * i / 2000);
    var e = ev({sunAltitude: a, moonAltitude: deg(20), moonPhase: (i / 2000) * Math.PI});
    //Everything must be FINITE. Only the photometric quantities must also be non-negative —
    //EV100 is a logarithm and is legitimately negative at night, which the first version of
    //this test flagged as a failure 933 times.
    var finite = [e.globalHorizontalLux, e.ev100, e.exposure, e.meteredEV100]
      .concat(e.skyLuxRGB, e.directLuxRGB, e.sunLuxRGB, e.moonLuxRGB);
    var nonNeg = [e.globalHorizontalLux, e.exposure]
      .concat(e.skyLuxRGB, e.directLuxRGB, e.sunLuxRGB, e.moonLuxRGB);
    for(var k = 0; k < finite.length; k++){ if(!isFinite(finite[k])){ bad++; break; } }
    for(var j = 0; j < nonNeg.length; j++){ if(nonNeg[j] < 0){ bad++; break; } }
    if(e.exposure <= 0) bad++;
    if(e.ev100 < P.EV_FLOOR - 1e-9 || e.ev100 > P.EV_CEIL + 1e-9) bad++;
  }
  ok(bad === 0, 'a 2000-sample sweep of the whole sky produces no NaN, no negative lux, ' +
                'no non-positive exposure and no EV outside its clamps (' + bad + ' bad samples)');

  //Garbage in must not produce NaN out — the sky can hand us anything before it has loaded.
  var junk = ev({sunAltitude: NaN, moonAltitude: undefined, moonPhase: 'nope', turbidity: null});
  ok(isFinite(junk.ev100) && isFinite(junk.exposure) && junk.exposure > 0,
     'non-numeric input falls back to defaults rather than poisoning the exposure');
  ok(isFinite(ev({}).globalHorizontalLux), 'an empty argument is handled');
})();

//--- 12. the shape a consumer reads ---------------------------------------------------------
//
//These field names deliberately match a-starry-sky's own getLightingBudget() on its unmerged
//branches, so the calibration rig can take either source without knowing which one it got.
//Renaming one of these silently breaks the rig, which lives in another repo.
(function(){
  var e = ev({sunAltitude: deg(45)});
  ['directLuxRGB', 'skyLuxRGB', 'globalHorizontalLux', 'ev100', 'exposure'].forEach(function(k){
    ok(e[k] !== undefined, 'evaluate() publishes `' + k + '` under the budget\'s own name');
  });
  ok(e.directLuxRGB.length === 3 && e.skyLuxRGB.length === 3, 'the lux fields are per-channel');
  //Per channel matters and is easy to lose: a Y-weighted scalar cannot be un-weighted downstream,
  //and scaling an environment map by luma instead of by channel shifts hue ~28% on R/G at noon.
  ok(P.luma([1, 1, 1]) > 0.999 && P.luma([1, 1, 1]) < 1.001, 'luma() is normalised');
})();

console.log('sky-photometry: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
