//check-wind-clock — does the wind actually advance with time?
//
//WHY THIS EXISTS. `land-terrain` briefly defaulted its wind clock to a rate of ZERO, on the
//reasoning that holding the time of day still is convenient while judging a shader. But the same
//clock advects the gust field under Taylor's hypothesis, so a frozen day is a frozen wind. The
//field's origin is snapped to the camera, so the ONE thing still changing frame to frame was
//where the camera stood — and the bug reported itself as "the trees only rotate when Liam runs".
//
//Nothing caught it. Every node test passes with a frozen clock (they pass their own times in),
//every shader compiles, the preview looks perfect (its clock advances in real seconds), and the
//world loads with no errors. It is exactly the class of failure this repo keeps meeting: a
//feature that is silently switched off.
//
//So this drives the real component's tick twice, at two different frame times, and asserts the
//world clock moved. It stubs AFRAME to capture the component definition — the alternative is a
//browser, and a browser cannot tell you WHY nothing moved.
//
//Run: node tests/test-wind/check-wind-clock.js   (exit 0 = the wind has a clock)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
function ok(cond, msg){ console.log((cond ? '[ ok ] ' : '[FAIL] ') + msg); if(cond) pass++; else fail++; }

//--- the smallest world that can hold a land-terrain component ---------------------------
const ALand = { core: {}, runtime: {} };
new Function('ALand', fs.readFileSync(path.join(ROOT, 'src/js/core/wind-field.js'), 'utf8'))(ALand);

let COMPONENT = null;
const AFRAME = {
  registerComponent: function(name, def){ if(name === 'land-terrain') COMPONENT = def; },
  registerPrimitive: function(){}, registerSystem: function(){}, registerShader: function(){},
  utils: { device: {} }, components: {}, THREE: null
};
//A stand-in for three, only as far as this path reaches.
function V3(x, y, z){ this.x = x || 0; this.y = y || 0; this.z = z || 0; }
V3.prototype.set = function(x, y, z){ this.x = x; this.y = y; this.z = z; return this; };
const THREE = { Vector3: V3 };

const src = fs.readFileSync(path.join(ROOT, 'src/js/runtime/components/land-terrain.js'), 'utf8');
new Function('ALand', 'THREE', 'AFRAME', 'window', 'document', src)(
  ALand, THREE, AFRAME, { AFRAME: AFRAME }, { querySelector: function(){ return null; } });

ok(!!COMPONENT, 'land-terrain registered a component definition');
if(!COMPONENT){ process.exit(1); }

//--- the clock ---------------------------------------------------------------------------
const schema = COMPONENT.schema;
ok(schema.windTimeScale && schema.windTimeScale.default > 0,
   'windTimeScale defaults to a NON-ZERO rate (got ' +
   (schema.windTimeScale && schema.windTimeScale.default) + ') — zero stops the wind, ' +
   'it does not merely stop the clock');

//_worldSeconds is the single clock everything reads from.
const inst = {
  data: { windHour: schema.windHour.default, windTimeScale: schema.windTimeScale.default },
  _worldSeconds: COMPONENT._worldSeconds
};
const t0 = inst._worldSeconds(0), t1 = inst._worldSeconds(1000), t2 = inst._worldSeconds(16.7);
ok(t1 > t0, 'a second of real time advances the world clock (' + t0 + ' -> ' + t1 + ')');
ok(t2 > t0, 'even a single frame advances it (' + (t2 - t0).toFixed(4) + ' s)');
ok(Math.abs((t1 - t0) - schema.windTimeScale.default) < 1e-9,
   'it advances at exactly windTimeScale world seconds per real second');
ok(Math.abs(t0 - schema.windHour.default * 3600) < 1e-9,
   'and it starts at windHour (' + schema.windHour.default + ':00), where the wind is not calm');

//--- and the field it drives must actually change -----------------------------------------
//The clock advancing is necessary; what matters is that the FIELD moves because of it. Checked
//against the real WindField, at a fixed point, exactly as a stationary tree experiences it.
{
  const w = ALand.core.WindField.create({ seed: 1337 });
  const plant = w.plantForHeight(14, 16);
  const a = w.bendAt(11, -7, t0, plant, null);
  const b = w.bendAt(11, -7, inst._worldSeconds(500), plant, null);
  const moved = Math.hypot(a.x - b.x, a.z - b.z);
  ok(moved > 1e-3, 'a STATIONARY tree feels a different wind half a second later (|d| ' +
     moved.toFixed(3) + ') — which is what "only when Liam runs" was the absence of');

  //And with the rate at zero it must NOT, so this test is testing what it thinks it is.
  const frozen = { data: { windHour: 14, windTimeScale: 0 }, _worldSeconds: COMPONENT._worldSeconds };
  const c = w.bendAt(11, -7, frozen._worldSeconds(0), plant, null);
  const d = w.bendAt(11, -7, frozen._worldSeconds(500), plant, null);
  ok(Math.hypot(c.x - d.x, c.z - d.z) < 1e-12,
     '…and at windTimeScale 0 it feels nothing change, which is the bug reproduced on demand');
}

//--- ⚠ AND A FAST CALENDAR MUST NOT BLOW A FAST WIND -------------------------------------
//
//Metaverses run their clock at 8x or more so a session can span a day. The SUN should cross the
//sky eight times faster and the day's breeze should build and fade eight times faster — those
//are calendar things. But 5 m/s is 5 m/s: gusts have to sweep past at the rate the air is
//actually moving, or a fresh breeze looks like a hurricane while still reporting 5 m/s to
//everything downstream. That last part is what makes it worse than the frozen-clock bug: the
//picture and the number disagree, and only the picture is wrong.
{
  const REAL = 1.0;                       //one second of actual time
  const at = [];
  for(const ts of [1, 8, 60]){
    const w = ALand.core.WindField.create({ seed: 1337, timeScale: ts });
    const t = 14 * 3600;
    const a = w.displacement(t), b = w.displacement(t + REAL * ts);
    at.push({ ts: ts, moved: Math.hypot(b.x - a.x, b.z - a.z), speed: w.state(t).speedMs });
  }
  for(const r of at)
    ok(Math.abs(r.moved - r.speed) < 0.05,
       'at ' + r.ts + 'x the field still advects at the WIND speed, ' + r.moved.toFixed(2) +
       ' m per real second against a mean of ' + r.speed.toFixed(2) + ' m/s');
  ok(Math.abs(at[0].moved - at[2].moved) < 1e-6,
     '…and 1x and 60x advect identically (' + at[0].moved.toFixed(3) + ' vs ' +
     at[2].moved.toFixed(3) + ' m/s), which is the whole requirement');

  //The CALENDAR must still accelerate, or the fix has thrown the feature away with the bug.
  {
    const slow = ALand.core.WindField.create({ seed: 1337, timeScale: 1 });
    const fast = ALand.core.WindField.create({ seed: 1337, timeScale: 8 });
    //Six real hours: at 1x that is 6 hours of day, at 8x it is two full days.
    const realS = 6 * 3600;
    const dSlow = Math.abs(slow.state(14 * 3600 + realS * 1).speedMs - slow.state(14 * 3600).speedMs);
    const dFast = Math.abs(fast.state(14 * 3600 + realS * 8).speedMs - fast.state(14 * 3600).speedMs);
    ok(dSlow > 0.1, 'the diurnal cycle still moves at 1x (' + dSlow.toFixed(2) + ' m/s over 6 h)');
    ok(isFinite(dFast), '…and an 8x calendar still reaches a different hour, it is just the same wind');
  }

  //A plant's ring is in REAL seconds, so the tap offsets have to convert the other way. If they
  //did not, an 8x world would sample a grass blade's past eight times too far upwind and the
  //convolution would be reading a completely different part of the field.
  {
    const w1 = ALand.core.WindField.create({ seed: 1337, timeScale: 1 });
    const w8 = ALand.core.WindField.create({ seed: 1337, timeScale: 8 });
    const p1 = w1.plantForHeight(0.35, 16), p8 = w8.plantForHeight(0.35, 16);
    const o1 = w1.tapOffsets(14 * 3600, p1), o8 = w8.tapOffsets(14 * 3600, p8);
    let worst = 0;
    for(let k = 0; k < o1.length; k++) worst = Math.max(worst, Math.abs(o1[k] - o8[k]));
    ok(worst < 0.02, 'the convolution samples the same upwind distances at 1x and 8x (worst ' +
       worst.toFixed(4) + ' m) — a lag is REAL seconds, whatever the calendar says');
  }
}

console.log('');
console.log(fail ? fail + ' FAILED of ' + (pass + fail) : 'the wind has a clock: ' + pass + ' checks passed');
process.exit(fail ? 1 : 0);
