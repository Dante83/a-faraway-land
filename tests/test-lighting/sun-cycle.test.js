//SunCycle checks (Node, pure math — no THREE, no DOM).
//
//  1. The arc: rises on the horizon, culminates at exactly `arc`° at the heading, sets on
//     the horizon opposite. Every sample is a UNIT vector (a great circle, not an ellipse).
//  2. Conventions match HorizonShadow.sunAngles — a mismatch here would put the terrain's
//     shadows on the wrong side of every hill, and nothing in the shader would complain.
//  3. Airmass: 1 at the zenith, finite and large at the horizon, monotone between.
//  4. Colour: white-ish at noon, red at sunset (r > g > b), and monotone in that reddening.
//  5. Intensity: brightest at culmination, fades to 0 below the horizon, never negative.
//  6. Turbidity whitens the sunset (haze scatters flat in λ; clean air reddens hard).
//
//Run: node tests/test-lighting/sun-cycle.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = {};
['src/js/core/sun-cycle.js', 'src/js/runtime/terrain/HorizonShadow.js']
  .forEach(f => new Function('ALand', 'module', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand, {}));

const SC = ALand.core.SunCycle;
const HS = ALand.runtime.terrain.HorizonShadow;
const DEG = 180 / Math.PI;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('FAIL: ' + msg); } }
function near(a, b, eps, msg){ ok(Math.abs(a - b) <= eps, msg + ` (${a} vs ${b})`); }

//--- 1 — the arc ----------------------------------------------------------------------
for(const heading of [0, 90, 180, 270, 315]){
  for(const arc of [15, 60, 89]){
    const rise = SC.angles(0, arc, heading);
    const noon = SC.angles(0.5, arc, heading);
    const set  = SC.angles(1, arc, heading);
    near(rise.altitude, 0, 1e-9, `rises on the horizon (h=${heading} a=${arc})`);
    near(set.altitude,  0, 1e-9, `sets on the horizon (h=${heading} a=${arc})`);
    near(noon.altitude * DEG, arc, 1e-9, `culminates at exactly ${arc}° (h=${heading})`);
    near(noon.azimuth * DEG, ((heading % 360) + 360) % 360 > 180 ? heading - 360 : heading,
         1e-9, `culminates at the heading (h=${heading} a=${arc})`);
    //rise and set are 180° apart on the compass
    const d = Math.abs(rise.azimuth - set.azimuth) * DEG;
    near(Math.min(d, 360 - d), 180, 1e-6, `rise and set are opposite (h=${heading} a=${arc})`);
  }
}
let unit = 0;
for(let i = 0; i <= 40; i++){
  const d = SC.direction(i / 40, 47, 200);
  unit = Math.max(unit, Math.abs(Math.sqrt(d.x * d.x + d.y * d.y + d.z * d.z) - 1));
}
ok(unit < 1e-12, `the arc is a unit great circle (max |len−1| ${unit})`);

//The sun never dips below the horizon between rise and set, and it's monotone up then down.
let mono = true, prev = -1;
for(let i = 0; i <= 50; i++){
  const a = SC.angles(i / 50, 60, 180).altitude;
  if(a < -1e-12) mono = false;
  if(i <= 25 && a < prev - 1e-12) mono = false;
  if(i >  25 && a > prev + 1e-12) mono = false;
  prev = a;
}
ok(mono, 'altitude climbs to culmination then falls, never below the horizon');

//--- 2 — convention parity with HorizonShadow (the shader reads THIS vector) ------------
let convErr = 0;
for(let i = 0; i < 200; i++){
  const t = Math.random(), arc = 10 + Math.random() * 80, hd = Math.random() * 720 - 360;
  const e = SC.evaluate({ time: t, arc, heading: hd });
  const h = HS.sunAngles(e.direction);
  //azimuths may differ by a full turn; compare on the circle
  const da = Math.abs(((e.azimuth - h.azimuth + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI);
  convErr = Math.max(convErr, da, Math.abs(e.altitude - h.altitude));
}
ok(convErr < 1e-9, `SunCycle angles == HorizonShadow.sunAngles(direction) (maxErr ${convErr})`);
//Anchor the compass itself: a sun culminating due EAST at 90° arc is straight up; at a
//low arc, an East heading puts the culminating sun's direction on +X.
near(SC.direction(0.5, 0, 90).x, 1, 1e-9, 'heading 90° = East = +X');
near(SC.direction(0.5, 0, 0).z,  1, 1e-9, 'heading 0° = North = +Z');
ok(SC.direction(0.25, 60, 180).x > 0, 'morning sun (before culmination) is to the East');
ok(SC.direction(0.75, 60, 180).x < 0, 'afternoon sun is to the West');

//--- 3 — airmass ------------------------------------------------------------------------
near(SC.airmass(Math.PI / 2), 1, 0.01, 'airmass 1 at the zenith');
ok(SC.airmass(0) > 30 && SC.airmass(0) < 40, `airmass at the horizon is ~38 (${SC.airmass(0)})`);
near(SC.airmass(30 / DEG), 2, 0.02, 'airmass ~2 at 30° (the secant rule of thumb)');
let amMono = true;
for(let a = 1; a <= 89; a++) if(SC.airmass(a / DEG) > SC.airmass((a - 1) / DEG) + 1e-9) amMono = false;
ok(amMono, 'airmass falls monotonically as the sun climbs');

//--- 4 — colour -------------------------------------------------------------------------
const noonC = SC.sunColor(Math.PI / 2, 2);
const duskC = SC.sunColor(1 / DEG, 2);
ok(noonC.r === 1 && noonC.g > 0.85 && noonC.b > 0.6, `zenith sun is near-white (${JSON.stringify(noonC)})`);
ok(duskC.r > duskC.g && duskC.g > duskC.b && duskC.b < 0.15,
   `horizon sun is deep red-orange (${JSON.stringify(duskC)})`);
let redMono = true, prevRatio = 0;
for(let a = 90; a >= 1; a--){
  const c = SC.sunColor(a / DEG, 2);
  const ratio = c.r / Math.max(c.b, 1e-6);            //redness
  if(ratio < prevRatio - 1e-9) redMono = false;
  prevRatio = ratio;
}
ok(redMono, 'the sun reddens monotonically as it descends');
//The sky is the complement: blue while the sun is high.
const noonSky = SC.skyColor(Math.PI / 2, 2);
ok(noonSky.b === 1 && noonSky.b > noonSky.g && noonSky.g > noonSky.r, 'the daytime sky is blue');

//The viewport background/fog colour: bright blue at noon, dim and warm at dusk.
const bgNoon = SC.evaluate({ time: 0.5, arc: 70 }).bg;
const bgDusk = SC.evaluate({ time: 0.02, arc: 70 }).bg;
ok(bgNoon.b > bgNoon.r && bgNoon.b > 0.5, `noon sky is bright blue (${JSON.stringify(bgNoon)})`);
ok(bgDusk.r > bgDusk.b && bgDusk.r + bgDusk.g + bgDusk.b < bgNoon.r + bgNoon.g + bgNoon.b,
   `dusk sky is warm and darker (${JSON.stringify(bgDusk)})`);

//--- 5 — intensity ----------------------------------------------------------------------
const noonE = SC.evaluate({ time: 0.5, arc: 90, intensity: 3 });
near(noonE.intensity, 3, 0.02, 'a zenith sun delivers the full intensity');
ok(SC.evaluate({ time: 0.02, arc: 60, intensity: 3 }).intensity <
   SC.evaluate({ time: 0.5, arc: 60, intensity: 3 }).intensity * 0.5, 'a low sun is much dimmer');
//At the horizon the sun is not OFF — it is very dim (38 airmasses of extinction). Below it,
//the fade takes over and it is off, and never negative.
ok(SC.evaluate({ time: 0, arc: 60, intensity: 3 }).intensity < 0.01 * noonE.intensity,
   'a sun on the horizon is <1% of a zenith sun');
ok(SC.evaluate({ time: -0.2, arc: 60, intensity: 3 }).intensity === 0, 'a sun below the horizon is off, not negative');
let ipeak = 0, iat = -1;
for(let i = 0; i <= 100; i++){
  const v = SC.evaluate({ time: i / 100, arc: 60 }).intensity;
  if(v > ipeak){ ipeak = v; iat = i / 100; }
}
near(iat, 0.5, 0.011, 'brightest at culmination');
ok(SC.evaluate({ time: 0.5 }).hex.match(/^#[0-9a-f]{6}$/), 'hex is a css colour');
ok(SC.evaluate({ time: 0.25 }).clock === '09:00' && SC.evaluate({ time: 1 }).clock === '18:00',
   'clock maps the arc onto 06:00→18:00');

//--- 6 — turbidity ----------------------------------------------------------------------
//Haze is extinction, so it dims and (mildly) reddens the DIRECT beam — it does not whiten
//it. What whitens a hazy sunset in life is multiple scattering into the aureole around the
//sun, which is a sky effect and not modelled here. Pin what the model actually claims:
//aerosol extinction is much flatter in wavelength than Rayleigh's λ⁻⁴.
const rayleighSlope = SC.TAU_RAYLEIGH[2] / SC.TAU_RAYLEIGH[0];
const aerosolSlope  = SC.TAU_AEROSOL[2]  / SC.TAU_AEROSOL[0];
ok(rayleighSlope > 4 && aerosolSlope < 2,
   `aerosol extinction is far flatter in λ than Rayleigh (${aerosolSlope.toFixed(2)}× vs ${rayleighSlope.toFixed(2)}×)`);
//`intensity` is defined as the intensity of a ZENITH sun in whatever air you asked for —
//so turbidity deliberately cancels at the top of the arc (the slider means what it says)
//and shows up as a steeper falloff away from it. That is the knob's whole job.
near(SC.evaluate({ time: 0.5, arc: 90, turbidity: 8 }).intensity,
     SC.evaluate({ time: 0.5, arc: 90, turbidity: 1 }).intensity, 1e-9,
     'turbidity does not move the zenith (intensity is defined there)');
ok(SC.evaluate({ time: 0.2, arc: 60, turbidity: 8 }).intensity <
   SC.evaluate({ time: 0.2, arc: 60, turbidity: 1 }).intensity * 0.8, 'haze dims the low sun');
ok(SC.sunColor(45 / DEG, 8).b < SC.sunColor(45 / DEG, 1).b, 'haze also warms the beam (it is extinction, not diffusion)');

console.log(`sun-cycle: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
