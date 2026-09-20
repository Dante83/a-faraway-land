//offscreen-tone.test.js — the tone map three withholds inside a render target.
//
//WHAT THIS GUARDS. three applies tone mapping ONLY when the draw target is the canvas.
//WebGLRenderer r173 gates it on `_currentRenderTarget === null`, so inside ANY render target
//TONE_MAPPING is undefined and neither toneMapping() nor toneMappingExposure is injected.
//
//That is harmless right up until a-land meters the world in lux. _applyPhotometry substitutes
//~124,000 lux for the sun and pays for it by driving renderer.toneMappingExposure to ~1.8e-5,
//and those two cancel ONLY where three runs the curve. A sibling capturing this terrain into
//its own target gets the lux with none of the exposure: about 30,000x too bright.
//
//It is not hypothetical. a-water's underwater mirror measured 171-298 per texel on a page
//carrying a-land AND a sky, against 0.06 on the same page without one, and rendered white.
//The tell was that it only happened with all three libraries present: a-land alone never
//leaves exposure 1 (it bails when no sun altitude is known), and a-land plus a sky is correct
//on screen because that is the one place three does the work. See WATER-TYPES-PROGRESS.md
//round 13 in a-water, and terrain.frag's u_offscreenTone.
//
//Every failure here is a whole-scene magnitude error in somebody ELSE'S render target, which
//is the hardest kind to attribute and the easiest to blame on the sibling. Hence the test.
//
//Run: node tests/test-lighting/offscreen-tone.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('FAIL: ' + msg); } }

//--- loading it headless ---------------------------------------------------------------
//TerrainMaterial is a browser module. Only the uniform bus is built at load, so the THREE
//stub needs to hold values and name the tone-mapping constants, not to do any maths. The
//constants are r173's own numbering.
global.ALand = {runtime: {}};
global.THREE = {
  NoToneMapping: 0, LinearToneMapping: 1, ReinhardToneMapping: 2, CineonToneMapping: 3,
  ACESFilmicToneMapping: 4, CustomToneMapping: 5, AgXToneMapping: 6, NeutralToneMapping: 7,
  Vector2: class { constructor(x, y){ this.set(x, y); } set(x, y){ this.x = x || 0; this.y = y || 0; return this; } },
  Vector3: class { constructor(x, y, z){ this.set(x, y, z); } set(x, y, z){ this.x = x || 0; this.y = y || 0; this.z = z || 0; return this; } }
};
require(path.join(ROOT, 'src/js/runtime/shading/TerrainMaterial.js'));
const TM = ALand.runtime.TerrainMaterial;

//A renderer is only ever asked three things, so that is all a stand-in has to answer.
function renderer(target, toneMapping, exposure){
  return {
    getRenderTarget: () => target,
    toneMapping: toneMapping,
    toneMappingExposure: exposure
  };
}
const RT = {};              //any non-null target
const NOON = 1.8e-5;        //what SkyPhotometry drives at a ~124,000 lux sun

//--- the decision ----------------------------------------------------------------------
//⚠ THE RENDER TARGET IS DELIBERATELY NOT CONSULTED. An earlier cut returned mode 0 whenever
//getRenderTarget() was null, and in a real browser it answered mode 0 for EVERY draw —
//including 12,502 measured landing in a-water's underwater mirror per sample window — which
//left a-land terrain in that buffer at ~124,000 lux with no exposure. Forcing mode 2 by hand
//stopped the glow, which is what identified the gate rather than the idea as the bug.
//`#ifdef TONE_MAPPING` is three's own screen-versus-target answer, so the shader already knows;
//asking again here could only agree or be wrong, and it was wrong. These two cases now agree on
//purpose: the canvas value is simply one the shader never reads.
const onScreen = TM.resolveOffscreenTone(renderer(null, THREE.ACESFilmicToneMapping, NOON));
const rt       = TM.resolveOffscreenTone(renderer(RT,   THREE.ACESFilmicToneMapping, NOON));
ok(rt.mode === 2, 'under ACES: mode 2, the transcribed fit');
ok(rt.exposure === NOON, 'carries the exposure three would have applied');
ok(onScreen.mode === rt.mode && onScreen.exposure === rt.exposure,
   'the target is NOT consulted — a canvas draw resolves the same, and the shader ignores it');

//NO CURVE, BUT SOMEONE IS METERING. a-water sets NoToneMapping around its mirror and
//Snell-window targets (reflection-pass.js:293, :439) to capture us LINEAR, then applies its own
//ACES on sampling. Our lux still has to be paid back or that capture is ~55,000x hot -- which is
//literally what it was: the underwater ceiling glowed until this branch existed. A curve here
//would double-grade it, so mode 3 is exposure only.
const lin = TM.resolveOffscreenTone(renderer(RT, THREE.NoToneMapping, NOON));
ok(lin.mode === 3, 'NoToneMapping while metering: mode 3, exposure without a curve');
ok(lin.exposure === NOON, '...and it carries the exposure, which is the whole point');

//⚠ THE REGRESSION THIS FILE EXISTS FOR. The old rule was `NoToneMapping -> stand down`, which
//conflated "nobody is metering" with "someone is capturing linear". The first wants nothing
//done; the second still wants the exposure. They are told apart by the exposure itself.
ok(TM.resolveOffscreenTone(renderer(RT, THREE.NoToneMapping, 1)).mode === 0,
   'NoToneMapping and NOT metering (exposure 1): stand down, nothing to pay back');
ok(TM.resolveOffscreenTone(renderer(null, THREE.ACESFilmicToneMapping, 1)).mode === 0,
   'exposure 1 under ACES: stand down, so an unmetered scene is untouched');

const agx = TM.resolveOffscreenTone(renderer(RT, THREE.AgXToneMapping, NOON));
ok(agx.mode === 1, 'a curve we do not transcribe falls back to a plain exposure multiply');
ok(agx.exposure === NOON, '...and still carries the exposure, because the curve is the small error');

//Fail safe, both directions: a renderer that cannot answer, and a nonsense exposure. Standing
//down is the pre-existing behaviour, so a bad input can never be worse than not having this.
ok(TM.resolveOffscreenTone(null).mode === 0, 'no renderer: stand down rather than guess');
ok(TM.resolveOffscreenTone(undefined).mode === 0, 'undefined renderer: stand down');
ok(TM.resolveOffscreenTone(renderer(RT, THREE.ACESFilmicToneMapping, 0)).mode === 0,
   'exposure 0: stand down (a black frame is the one outcome with no error message)');
ok(TM.resolveOffscreenTone(renderer(RT, THREE.ACESFilmicToneMapping, NaN)).mode === 0,
   'exposure NaN: stand down');

ok(typeof TM.offscreenTone === 'function' && TM.offscreenTone() !== undefined,
   'offscreenTone() reports what the last draw resolved, so a bad capture can say whether this fired');

//--- the shader half -------------------------------------------------------------------
//The decision is useless if the GLSL does not consume it. These are string checks because
//that is all they can be without a GL context, and the failure they catch — the #else quietly
//going missing in a merge — is exactly the silent kind.
const frag = fs.readFileSync(path.join(ROOT, 'src/glsl/terrain/terrain.frag'), 'utf8');
ok(/uniform\s+vec2\s+u_offscreenTone\s*;/.test(frag), 'terrain.frag declares u_offscreenTone');
ok(/#ifdef\s+TONE_MAPPING[\s\S]{0,80}toneMapping\(lit\)[\s\S]{0,600}#else[\s\S]{0,600}alandOffscreenToneMap\(lit\)[\s\S]{0,80}#endif/.test(frag),
   'the TONE_MAPPING #ifdef has an #else that runs our own curve');

//THE ONE THAT MATTERS MOST. The fit is transcribed from three's tonemapping_pars_fragment, and
//a transcription that drifts is worse than the bug it fixes: the screen and the capture would
//grade differently and nothing would error. These are three's literals, r173.
const ACES_IN  = [0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777];
const ACES_OUT = [1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602];
function matAfter(src, name){
  const at = src.indexOf(name);
  if(at < 0) return null;
  const open = src.indexOf('mat3(', at);
  const nums = src.slice(open, src.indexOf(';', open)).match(/-?\d+\.\d+/g);
  return nums ? nums.map(Number) : null;
}
const gotIn = matAfter(frag, 'ACESInputMat'), gotOut = matAfter(frag, 'ACESOutputMat');
ok(gotIn && gotIn.length === 9 && gotIn.every((v, i) => v === ACES_IN[i]),
   'ACESInputMat matches three\'s literals exactly');
ok(gotOut && gotOut.length === 9 && gotOut.every((v, i) => v === ACES_OUT[i]),
   'ACESOutputMat matches three\'s literals exactly');
ok(/color\s*\/=\s*0\.6\s*;/.test(frag), 'the 0.6 mid-grey divisor is present (three folds it into the exposure)');
ok(/if\s*\(\s*mode\s*>\s*2\.5\s*\)\s*return\s+color\s*;/.test(frag),
   'terrain.frag has the mode 3 branch: exposure applied, no curve, NOT clamped');
//Order matters: mode 3 must be tested AFTER the exposure multiply and BEFORE the clamp, or it
//either skips the exposure it exists to apply or loses the highlights it exists to preserve.
ok(frag.indexOf('color *= u_offscreenTone.x;') < frag.indexOf('if (mode > 2.5) return color;') &&
   frag.indexOf('if (mode > 2.5) return color;') < frag.indexOf('if (mode < 1.5) return clamp'),
   'mode 3 sits after the exposure multiply and before the clamp');

//--- and the magnitude it exists to fix -------------------------------------------------
//The GLSL, in JS, so the bug itself is asserted rather than described. Run a noon sun through
//both paths and check the capture lands somewhere a renderer can display.
function acesFilmic(c, exposure){
  const v = c.map(x => x * exposure / 0.6);
  const mul = (m, x) => [
    m[0] * x[0] + m[3] * x[1] + m[6] * x[2],
    m[1] * x[0] + m[4] * x[1] + m[7] * x[2],
    m[2] * x[0] + m[5] * x[1] + m[8] * x[2]
  ];
  const fit = x => x.map(t => (t * (t + 0.0245786) - 0.000090537) / (t * (0.983729 * t + 0.4329510) + 0.238081));
  return mul(ACES_OUT, fit(mul(ACES_IN, v))).map(t => Math.min(1, Math.max(0, t)));
}
//A mid-grey-ish albedo under a ~124,000 lux sun, which is what terrain.frag has in `lit` by
//the time it reaches the tone map on a sky-lit page.
const lit = [124000 * 0.18, 124000 * 0.18, 124000 * 0.18];
const graded = acesFilmic(lit, NOON);
ok(graded.every(v => v > 0.05 && v <= 1.0),
   'a noon sun graded with the exposure lands in display range (got ' + graded[0].toFixed(3) + ')');
ok(lit[0] / graded[0] > 10000,
   'and skipping it is the ~30,000x the mirror actually measured (ratio ' + Math.round(lit[0] / graded[0]) + 'x)');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
