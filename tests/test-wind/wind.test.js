//core/wind-field — does the wind behave like wind, and will the shader agree with it?
//
//Run: node tests/test-wind/wind.test.js   (exit 0 = all pass)
//
//What is worth testing here is not "does it return a number". Three things can break this
//module silently and each one has a check below:
//
//  1. The DIURNAL CYCLE getting its phase wrong. Surface wind peaks in the early afternoon
//     and bottoms out before dawn, and the whole reason the module has a clock is to do that.
//     Inverted, it would still look like weather and be exactly backwards.
//  2. The SPECTRUM losing its large scales. An fbm with the wrong gain reads as fizz rather
//     than as gusts, and a screenshot cannot tell you which you have.
//  3. The PHASE WRAPPING breaking, which is what keeps the shader in step with the CPU over
//     a long session. This one fails silently after hours of play, which is the worst kind.
//
//Plus the terrain response, which is only meaningful as a set of INEQUALITIES - a ridge is
//windier than the hollow beside it, the lee of a hill is calmer than its face - because the
//absolute numbers are a model and the orderings are the physics.

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = {};
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/core/wind-field.js'), 'utf8'))(ALand);
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/core/plant-skeleton.js'), 'utf8'))(ALand);
const WF = ALand.core.WindField;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function near(a, b, tol, msg){ ok(Math.abs(a - b) <= tol, msg + ' (got ' + a + ', want ' + b + ' +/- ' + tol + ')'); }

const HOUR = 3600;

//--- 1. the day ------------------------------------------------------------------------
console.log('the diurnal cycle');
{
  const w = WF.create({ seed: 5 });
  const speeds = [];
  for(let h = 0; h < 24; h++) speeds.push({ h, s: w.state(h * HOUR).speedMs });
  let peak = speeds[0], trough = speeds[0];
  for(const r of speeds){ if(r.s > peak.s) peak = r; if(r.s < trough.s) trough = r; }

  ok(peak.h >= 13 && peak.h <= 16, 'windiest hour is early afternoon (got ' + peak.h + ':00)');
  ok(trough.s <= WF.DEFAULTS.calmSpeedMs + 1e-9, 'night falls to the calm speed');
  ok(peak.s > trough.s * 2.0, 'the afternoon is at least twice the night (' +
     trough.s.toFixed(2) + ' -> ' + peak.s.toFixed(2) + ' m/s)');

  //Nothing should be moving at 3 a.m. beyond the calm value: this is the check that would
  //catch the cycle being inverted, which is otherwise invisible.
  ok(w.state(3 * HOUR).speedMs < w.state(15 * HOUR).speedMs, '3 a.m. is calmer than 3 p.m.');

  //Gustiness follows the mixing, not the clock directly.
  ok(w.state(15 * HOUR).gustFactor > w.state(3 * HOUR).gustFactor, 'afternoons are gustier than nights');

  //Turbulence intensity comes from the roughness, and it is the standard neutral relation.
  const grass = WF.create({ roughnessM: 0.03, referenceHeightM: 10 });
  const forest = WF.create({ roughnessM: 0.80, referenceHeightM: 10 });
  near(grass.neutralIntensity, 1 / Math.log(10 / 0.03), 1e-12, 'grass intensity is 1/ln(z/z0)');
  ok(forest.neutralIntensity > grass.neutralIntensity, 'rough ground is gustier than smooth');
}

//--- 2. the spectrum -------------------------------------------------------------------
console.log('the gust spectrum');
{
  //The gain has to be 2^(-5/6), not 0.5. Stated as a value so a "tidy-up" that rounds it
  //to a half fails here rather than in someone's eyes six months later.
  near(WF.KOLMOGOROV_GAIN, Math.pow(2, -5 / 6), 1e-9, 'octave gain is 2^(-5/6), a -5/3 energy slope');

  //Large scales must carry more variance than small ones. Sample the field along a line at
  //two separations: points a long way apart should be much less correlated than points
  //close together, and the correlation must fall off smoothly rather than collapsing.
  const w = WF.create({ seed: 11, turbulenceScaleM: 60 });
  const ph = w.phases(12 * HOUR);
  const F = (x) => WF.advectedFbmPhased(x, 0, 60, 5, 11, ph);

  function corrAt(sep){
    let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    for(let x = 0; x < 4000; x += 3.0){
      const a = F(x), b = F(x + sep);
      sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++;
    }
    const ca = saa / n - (sa / n) * (sa / n);
    const cb = sbb / n - (sb / n) * (sb / n);
    const cab = sab / n - (sa / n) * (sb / n);
    return cab / Math.sqrt(ca * cb);
  }
  const cNear = corrAt(6), cMid = corrAt(30), cFar = corrAt(180);
  ok(cNear > 0.75, 'points 6 m apart feel nearly the same gust (' + cNear.toFixed(2) + ')');
  ok(cMid < cNear, 'correlation falls with separation');
  ok(cFar < 0.35, 'points 180 m apart are largely independent (' + cFar.toFixed(2) + ')');

  //A gust must SWEEP, not blink: the field a little downwind a moment later has to BE the
  //field that was here. That is Taylor's hypothesis, and it is what makes a treeline ripple
  //in sequence instead of every tree shaking on its own.
  //
  //The displacement to compare over is the INTEGRAL of the wind, not speed times dt. Written
  //the obvious way this check fails by about 6e-4 - which is the module being right and the
  //test being wrong, because the mean wind changes over the interval.
  const st = w.state(12 * HOUR);
  const dt = 4.0;
  const d0 = w.displacement(12 * HOUR), d1 = w.displacement(12 * HOUR + dt);
  const mx = d1.x - d0.x, mz = d1.z - d0.z;
  const p0 = w.phases(12 * HOUR);
  const a0 = WF.advectedFbmPhased(0, 0, st.turbulenceScaleM, 5, 11, p0);
  const p1 = w.phases(12 * HOUR + dt);
  const a1 = WF.advectedFbmPhased(mx, mz, st.turbulenceScaleM, 5, 11, p1);
  near(a1, a0, 1e-9, 'the gust field advects downwind with the mean flow (Taylor)');
  ok(Math.sqrt(mx * mx + mz * mz) > 0, 'and it actually moved (' +
     Math.sqrt(mx * mx + mz * mz).toFixed(1) + ' m in ' + dt + ' s)');

  //The displacement must be CONTINUOUS across a change in the mean wind. Computed as
  //wind * elapsed it is not: a shift of a tenth of a m/s at noon on day one moves the whole
  //field kilometres in one frame, and every gust in the world jumps at once. This is the
  //check for that, and it is why displacement() integrates.
  let worstJump = 0;
  for(let t = 0; t < 48 * HOUR; t += 600){
    const p = w.displacement(t), q = w.displacement(t + 1);
    worstJump = Math.max(worstJump, Math.hypot(q.x - p.x, q.z - p.z));
  }
  ok(worstJump < 20, 'the field never jumps: worst one-second displacement is ' +
     worstJump.toFixed(2) + ' m');
}

//--- 3. phase wrapping, i.e. shader parity over a long session -------------------------
console.log('phase wrapping and shader parity');
{
  const w = WF.create({ seed: 3, turbulenceScaleM: 60 });

  //Every phase must stay inside one lattice period no matter how long the world has run.
  //This is the single thing that keeps a f32 shader in step with a f64 CPU.
  for(const days of [0, 1, 30, 365, 3650]){
    const ph = w.phases(days * 86400 + 12 * HOUR);
    let worst = 0;
    for(let i = 0; i < 10; i++) worst = Math.max(worst, Math.abs(ph[i]));
    ok(worst < WF.PERIOD, 'phases stay under one lattice period after ' + days + ' days (max ' +
       worst.toFixed(1) + ')');
  }

  //And wrapping must not change the answer. A phase and the same phase plus a whole period
  //have to give an identical sample, or the wrap is a lie.
  const ph = w.phases(12 * HOUR);
  const shifted = Float64Array.from(ph);
  for(let i = 0; i < shifted.length; i++) shifted[i] += WF.PERIOD;
  const a = WF.advectedFbmPhased(123.4, -56.7, 60, 5, 3, ph);
  const b = WF.advectedFbmPhased(123.4, -56.7, 60, 5, 3, shifted);
  near(b, a, 1e-12, 'shifting a phase by a whole period changes nothing');

  //The GLSL twin builds its rotation by accumulating, where the JS uses a table. They must
  //agree, because that is the one place the two implementations differ in FORM.
  let c = 1.0, s = 0.0, worstRot = 0;
  for(let o = 0; o < WF.MAX_OCTAVES; o++){
    worstRot = Math.max(worstRot, Math.abs(c - WF.OCTAVE_ROT[o * 2]),
                                  Math.abs(s - WF.OCTAVE_ROT[o * 2 + 1]));
    const nc = c * WF.ROT_C - s * WF.ROT_S;
    s = c * WF.ROT_S + s * WF.ROT_C;
    c = nc;
  }
  ok(worstRot < 1e-12, "the shader's accumulated rotation matches the JS table (" + worstRot.toExponential(1) + ')');

  //The shader file must not have drifted on any shared constant.
  const glsl = fs.readFileSync(path.resolve(ROOT, 'src/glsl/wind/wind.glsl'), 'utf8');
  ok(glsl.indexOf('0.56123102415') >= 0, 'wind.glsl carries the same octave gain');
  ok(glsl.indexOf('256.0') >= 0, 'wind.glsl carries the same lattice period');
  ok(glsl.indexOf('0.8775825619') >= 0 && glsl.indexOf('0.4794255386') >= 0,
     'wind.glsl carries the same octave rotation');
  ok(glsl.indexOf('8191.0, -5077.0') >= 0, 'wind.glsl offsets the cross-wind field identically');
}

//--- 4. terrain ------------------------------------------------------------------------
console.log('terrain response');
{
  //A ridge running north-south, so a westerly has to climb it. 40 m high, 300 m across.
  const ridge = (x) => 40 * Math.exp(-(x * x) / (2 * 150 * 150));
  const sampleHeight = (x, z) => ridge(x);
  const w = WF.create({ seed: 9, sampleHeight: sampleHeight, dirDeg: 270, terrainRadiusM: 120 });

  const crest  = w.shelterAt(0, 0, 270);
  const plain  = w.shelterAt(-1200, 0, 270);
  const lee    = w.shelterAt(220, 0, 270);
  const face   = w.shelterAt(-220, 0, 270);

  ok(crest.speedScale > plain.speedScale,
     'the crest is windier than the open plain (' + crest.speedScale.toFixed(2) + ' vs ' +
     plain.speedScale.toFixed(2) + ')');
  ok(lee.speedScale < crest.speedScale,
     'the lee is calmer than the crest (' + lee.speedScale.toFixed(2) + ')');
  ok(lee.speedScale < plain.speedScale * 1.02, 'the lee is no windier than open ground');
  ok(crest.speedScale <= WF.DEFAULTS.maxSpeedUp + 1e-9, 'speed-up is capped');
  ok(crest.exposure > 0 && lee.exposure < crest.exposure, 'topographic position reads the ridge');

  //Windward face should not be sheltered by the hill it is climbing.
  ok(face.speedScale > lee.speedScale, 'the windward face beats the lee');

  //Channelling: a valley running north-south should turn a westerly toward its axis.
  const valley = (x, z) => 30 * Math.min(1, (x * x) / (200 * 200));
  const v = WF.create({ seed: 9, sampleHeight: valley, dirDeg: 270, terrainRadiusM: 120 });
  const floor = v.shelterAt(0, 0, 270);
  ok(Math.abs(floor.dirDeg - 270) > 5,
     'a valley turns the wind off the free-stream bearing (' + floor.dirDeg.toFixed(0) + ' deg)');

  //With no terrain sampler at all the module must be inert rather than wrong.
  const flat = WF.create({ seed: 9 });
  const s = flat.shelterAt(10, 10, 270);
  ok(s.speedScale === 1.0 && s.dirDeg === 270, 'no sampler means no terrain effect');

  //Every bearing that leaves the module has to be in [0, 360). atan2 hands back negatives,
  //and a consumer lerping between -93 and 267 goes the long way round exactly once.
  let allInRange = true;
  for(let x = -600; x <= 600; x += 37) for(const dir of [0, 90, 180, 270, 359]){
    const b = v.shelterAt(x, 0, dir).dirDeg;
    if(!(b >= 0 && b < 360)) allInRange = false;
  }
  ok(allInRange, 'terrain-turned bearings stay in [0, 360)');
  for(let h = 0; h < 24; h++){
    const b = WF.create({ seed: 1, dirDeg: 10 }).state(h * HOUR).dirDeg;
    if(!(b >= 0 && b < 360)) allInRange = false;
  }
  ok(allInRange, 'the wandering daily bearing stays in [0, 360)');
}

//--- 5. the field itself ---------------------------------------------------------------
console.log('the wind vector');
{
  const w = WF.create({ seed: 21 });

  //Determinism: same seed and time, same answer. Multiplayer and the editor both need this.
  const a = w.windAt(30, -40, 9 * HOUR);
  const b = WF.create({ seed: 21 }).windAt(30, -40, 9 * HOUR);
  ok(a.x === b.x && a.z === b.z, 'the field is deterministic in the seed');

  //A westerly must blow toward the east. Averaged over many points so a single gust cannot
  //swing it - this is the check that catches a sign flip in the bearing convention, which is
  //otherwise a bug you only find when the grass leans into the storm.
  let sx = 0, sz = 0, n = 0;
  for(let x = -500; x <= 500; x += 25) for(let z = -500; z <= 500; z += 25){
    const v = w.windAt(x, z, 15 * HOUR); sx += v.x; sz += v.z; n++;
  }
  sx /= n; sz /= n;
  ok(sx > 0 && Math.abs(sz) < Math.abs(sx), 'a westerly blows toward the east (mean ' +
     sx.toFixed(2) + ', ' + sz.toFixed(2) + ')');

  //Speed must never be negative, however hard a gust subtracts.
  let minSpeed = Infinity, maxSpeed = 0;
  for(let t = 0; t < 24 * HOUR; t += 137){
    const v = w.windAt(12.5, -7.5, t);
    minSpeed = Math.min(minSpeed, v.speed);
    maxSpeed = Math.max(maxSpeed, v.speed);
  }
  ok(minSpeed >= 0, 'wind speed never goes negative');
  ok(maxSpeed > WF.DEFAULTS.daySpeedMs, 'gusts exceed the mean afternoon wind (' +
     maxSpeed.toFixed(1) + ' m/s)');

  //The gust factor should be roughly what the state advertises: a peak-to-mean of about
  //1 + 3I. Loose, because it is a statistic of a finite sample.
  const st = w.state(15 * HOUR);
  const advertised = st.gustFactor;
  const observed = maxSpeed / st.speedMs;
  ok(observed > 1.1 && observed < advertised * 1.6,
     'observed gust factor is near the advertised one (' + observed.toFixed(2) + ' vs ' +
     advertised.toFixed(2) + ')');

  //The seam: handing in a state function replaces the day entirely and nothing else changes.
  //This is what the-cloud-factory would do, so it is worth a test rather than a comment.
  const driven = WF.create({
    seed: 21,
    state: function(){
      return { dirDeg: 90, speedMs: 12, turbulenceIntensity: 0.2, gustFactor: 1.6,
               turbulenceScaleM: 60, hourOfDay: 12 };
    }
  });
  let ex = 0, en = 0;
  for(let x = -300; x <= 300; x += 30) for(let z = -300; z <= 300; z += 30){
    ex += driven.windAt(x, z, 0).x; en++;
  }
  ok(ex / en < 0, 'an injected easterly blows toward the west - the seam works');
}

//--- 6. how a plant responds, as opposed to what the wind does -------------------------
console.log('plant dynamics');
{
  const w = WF.create({ seed: 31, turbulenceScaleM: 60 });

  //The analytic oscillator must match a finely-integrated ODE. This is the reference the
  //stateless taps are then judged against, so it has to be right first.
  function reference(fn, zeta, force, T, h){
    const wn = 2 * Math.PI * fn; let p = 0, v = 0;
    const N = Math.round(T / h), out = [];
    for(let i = 0; i < N; i++){
      const a = force(i * h) - 2 * zeta * wn * v - wn * wn * p;
      v += a * h; p += v * h; out.push(p);
    }
    return out;
  }
  {
    const fn = 0.35, z = 0.14, T = 12;
    const truth = reference(fn, z, () => 1, T, 1 / 2000);
    const osc = w.createOscillator(fn, z), k = osc.coefficients(1 / 60);
    const N = Math.round(T * 60); let worst = 0;
    for(let i = 0; i < N; i++){
      osc.step(1, 0, k);
      const t = truth[Math.min(truth.length - 1, Math.round((i + 1) / 60 * 2000))];
      worst = Math.max(worst, Math.abs(osc.x - t));
    }
    ok(worst < 0.02, 'the analytic oscillator tracks the ODE at 60 Hz (worst ' + worst.toFixed(4) + ')');
  }

  //Unconditional stability is the WHOLE reason it is analytic rather than Verlet. A stiff
  //spring at a terrible timestep must not diverge - this is the failure mode liam-physics
  //documents and clamps around, and it should be impossible here rather than guarded.
  {
    let stable = true;
    for(const dt of [1/60, 1/15, 0.25, 0.5, 2.0]){
      const osc = w.createOscillator(4.0, 0.05), k = osc.coefficients(dt);
      for(let i = 0; i < 400; i++) osc.step(Math.sin(i) * 3, 0, k);
      if(!isFinite(osc.x) || Math.abs(osc.x) > 10) stable = false;
    }
    ok(stable, 'a stiff oscillator survives dt up to 2 s without diverging');
  }

  //Unit DC gain: a steady wind must bend a plant exactly as far as a direct follow would,
  //whatever its damping. Otherwise retuning the ring silently retunes the lean.
  {
    const g = w.plant(3.0, 0.35, 6, 0.3), t = w.plant(0.35, 0.14, 12, 15);
    const sg = Array.from(g.weights).reduce((a, b) => a + b, 0);
    const st = Array.from(t.weights).reduce((a, b) => a + b, 0);
    near(sg, 1, 1e-9, 'grass tap weights are normalised');
    near(st, 1, 1e-9, 'tree tap weights are normalised');
  }

  //THE CLAIM UNDER TEST: does the stateless convolution actually reproduce the transient a
  //real oscillator has? Judged on the HIGH-PASSED signal, because that is where the ring
  //lives - plain correlation reads 0.99 for a response with no overshoot at all and would
  //pass a model that does nothing.
  const sh = { speedScale: 1, dirDeg: 270 };
  const dt = 1 / 60, N = 2400, t0 = 15 * 3600;
  function highpass(a){
    const out = new Float64Array(a.length); let lp = a[0];
    for(let i = 0; i < a.length; i++){ lp += (a[i] - lp) * 0.06; out[i] = a[i] - lp; }
    return out;
  }
  function corr(a, b){
    let ma = 0, mb = 0; for(let i = 0; i < a.length; i++){ ma += a[i]; mb += b[i]; }
    ma /= a.length; mb /= b.length;
    let sa = 0, sb = 0, sab = 0;
    for(let i = 0; i < a.length; i++){ const p = a[i] - ma, q = b[i] - mb; sa += p * p; sb += q * q; sab += p * q; }
    return sab / Math.sqrt(sa * sb);
  }
  //Truth: integrate the real ODE driven by the measured drag at a fixed point.
  function truthSeries(fn, zeta, scaleM){
    const wn = 2 * Math.PI * fn; let p = 0, v = 0; const out = new Float64Array(N), sub = 8, h = dt / sub;
    for(let i = 0; i < N; i++){
      const sp = w.windAt(0, 0, t0 + i * dt, sh, scaleM).speed, f = sp * sp;
      for(let q = 0; q < sub; q++){ const a = f - 2 * zeta * wn * v - wn * wn * p; v += a * h; p += v * h; }
      out[i] = p * wn * wn;                      //normalise to unit DC gain
    }
    return out;
  }
  function tapSeries(plant){
    const out = new Float64Array(N);
    for(let i = 0; i < N; i++) out[i] = w.bendAt(0, 0, t0 + i * dt, plant, sh).magnitude;
    return out;
  }
  console.log('    tap count vs fidelity of the ring (high-passed correlation with the ODE)');
  for(const [name, fn, z, hgt] of [['grass 3.0 Hz', 3.0, 0.35, 0.3],
                                   ['tall grass 1.8 Hz', 1.8, 0.30, 1.0]]){
    const scaleM = w.scaleForHeight(hgt);
    const T = highpass(truthSeries(fn, z, scaleM));
    const row = [];
    let best = 0;
    for(const K of [2, 4, 8, 16, 32]){
      const c = corr(T, highpass(tapSeries(w.plant(fn, z, K, hgt))));
      row.push(K + ':' + c.toFixed(3));
      if(c > best) best = c;
    }
    console.log('      ' + name.padEnd(18) + row.join('  '));
    ok(best > 0.80, name + ': the taps reproduce the ring (best ' + best.toFixed(3) + ')');
  }

  //And it must actually OVERSHOOT - a model that merely follows would pass a correlation test
  //on a smooth signal but never exceed the steady state.
  {
    const plant = w.plant(3.0, 0.35, 16, 0.3);
    let maxRatio = 0;
    for(let i = 0; i < 1200; i++){
      const t = t0 + i * dt;
      const direct = (function(){ const s = w.windAt(0, 0, t, sh, plant.turbulenceScaleM).speed; return s * s; })();
      const bent = w.bendAt(0, 0, t, plant, sh).magnitude;
      if(direct > 1) maxRatio = Math.max(maxRatio, bent / direct);
    }
    ok(maxRatio > 1.10, 'the plant overshoots the instantaneous drag (peak ratio ' +
       maxRatio.toFixed(2) + ')');
  }

  //Determinism, because everything else in this file depends on it.
  {
    const plant = w.plant(1.8, 0.3, 6, 1.0);
    const a = w.bendAt(12, -7, t0, plant, sh), b = WF.create({ seed: 31, turbulenceScaleM: 60 })
      .bendAt(12, -7, t0, plant, sh);
    ok(a.x === b.x && a.z === b.z, 'bendAt is deterministic in the seed');
  }
}


//--- 6. ONE LAW: everything a plant is, derived from how tall it is ----------------------
//
//Testing the PROPERTY, not the constants. The fit through the four measured species is a fit;
//what has to hold is the thing the fit exists to produce — that with the scale set by height,
//every plant's forcing lands on its own natural frequency. Pin the constants instead and the
//test becomes a copy of the code, passing forever while the physics rots.
console.log('the height laws');
{
  const HEIGHTS = [0.3, 1.0, 4.0, 15.0];

  //Monotonic in the right directions. A taller plant rings SLOWER, damps LESS, resonates with
  //BIGGER eddies and bends a smaller FRACTION of itself. All four are the same statement about
  //cantilevers and all four are things a bad refit would break.
  for(let i = 1; i < HEIGHTS.length; i++){
    const lo = HEIGHTS[i - 1], hi = HEIGHTS[i];
    ok(WF.naturalHzForHeight(hi) < WF.naturalHzForHeight(lo), hi + ' m rings slower than ' + lo + ' m');
    ok(WF.dampingForHeight(hi)   < WF.dampingForHeight(lo),   hi + ' m is less damped than ' + lo + ' m');
    ok(WF.scaleForHeight(hi)     > WF.scaleForHeight(lo),     hi + ' m resonates with bigger eddies');
    ok(WF.swayFrac(25, hi, 1)    < WF.swayFrac(25, lo, 1),    hi + ' m bends a smaller fraction of itself');
  }

  //THE LAWS MUST REPRODUCE THEIR OWN FIT TABLE, AND NOTHING ASSERTED THAT UNTIL NOW.
  //
  //Every other check in this section is a monotonicity or a RATIO, which is deliberate — the
  //numbers are a fit and the separation is the feature. But it left a hole big enough to drive
  //a regression through, and one went through it: the grass damping refit lowered the
  //intercept (argued for) and flattened the slope at the same time (not argued for), and a
  //15 m tree's zeta fell from 0.135 to 0.084 — Q 3.7 to 5.9 — with all 212 checks still green.
  //It shipped, and the trees rang instead of swaying.
  //
  //So: the table in wind-field.js is the specification, and this asserts the code meets it.
  {
    //height, fn measured, zeta measured. The zeta column is followed only at the TALL end —
    //0.35 for grass is deliberately argued down to 0.20 in the source, and that is a decision
    //rather than a fit. 15 m is a measurement and is followed exactly.
    const TABLE = [[0.3, 3.0, null], [1.0, 1.8, null], [4.0, 0.9, null], [15.0, 0.35, 0.14]];
    for(const [h, fn, z] of TABLE){
      const got = WF.naturalHzForHeight(h);
      ok(Math.abs(got / fn - 1) < 0.05, h + ' m rings at its measured ' + fn + ' Hz (law says ' +
         got.toFixed(3) + ', ' + (100 * (got / fn - 1)).toFixed(0) + '%)');
      if(z != null){
        const gz = WF.dampingForHeight(h);
        ok(Math.abs(gz / z - 1) < 0.15, h + ' m damps at its measured ' + z + ' (law says ' +
           gz.toFixed(3) + ')');
      }
    }

    //NAMED FOR THE REGRESSION. Q = 1/(2 zeta), and a Q-6 oscillator driven at its own frequency
    //BY CONSTRUCTION (see the resonance identity below) does not sway, it rings. This is the
    //one number that must not be allowed to follow the grass intercept around again.
    ok(WF.dampingForHeight(15) > 0.12,
       'zeta at the tall end is not a free consequence of the grass intercept (Q ' +
       (1 / (2 * WF.dampingForHeight(15))).toFixed(1) + ', must stay under 4.2)');

    //⚠ THE EXPONENT STEEPENS WITH SIZE, so the law is a quadratic in log h — and a quadratic
    //CAN turn around. One that did would make a big tree ring faster than a small one, which
    //is the kind of thing that looks fine at every height anybody tested.
    let prev = Infinity, monotone = true, at = 0;
    for(let h = 0.02; h <= 60; h *= 1.05){
      const v = WF.naturalHzForHeight(h);
      if(v >= prev){ monotone = false; at = h; break; }
      prev = v;
    }
    ok(monotone, 'fn decreases monotonically across 0.02-60 m' + (monotone ? '' : ' — turns at ' + at.toFixed(2) + ' m'));

    //And the small end, which nothing had ever looked at: the old fixed exponent claimed 12 Hz
    //at the 0.02 m floor, which is above anything that responds to wind at all.
    ok(WF.naturalHzForHeight(0.02) < 6,
       'a 2 cm plant is not claimed to ring at ' + WF.naturalHzForHeight(0.02).toFixed(1) + ' Hz');
  }

  //RESONANCE BY CONSTRUCTION.
  //
  //The law is `L = U / fn(h)`: size the eddies so they ARRIVE at the plant's own frequency.
  //Taylor's hypothesis says a frozen field of scale L advected at U delivers a gust every L/U
  //seconds, so this makes the wind drum each plant at exactly its own tempo. That turns the old
  //"read the diagonal and hope" claim into an identity — which is worth asserting precisely
  //because an identity is the kind of thing a later refactor silently breaks.
  for(const h of HEIGHTS){
    for(const U of [1.2, 5.5, 20]){
      near(WF.scaleForHeight(h, U) * WF.naturalHzForHeight(h), U, 1e-9,
           h + ' m at ' + U + ' m/s: eddies arrive at exactly its ' +
           WF.naturalHzForHeight(h).toFixed(2) + ' Hz');
    }
  }

  //THE QUADRATURE CAN NEVER ALIAS, and that is the property that fixed "twitchy".
  //
  //The stateless convolution samples the plant's past at span/taps seconds, which is
  //span*U/taps METRES of upwind field, against a correlation length L. Under the old L = h that
  //ratio was 1.02 — consecutive taps landed a full eddy apart, so the quadrature sampled
  //independent noise instead of integrating a history, and 17% of a blade's motion energy came
  //out above 8 Hz on a 2.9 Hz plant. No oscillator can do that; it was the sampling.
  //
  //With L = U/fn the ratio is span*fn/taps — INDEPENDENT of height and of wind speed. Asserted
  //as invariance rather than as a threshold, because the invariance is the actual guarantee.
  {
    const w = WF.create({ seed: 3 });
    const seen = [];
    for(const h of HEIGHTS){
      for(const U of [1.2, 5.5, 20]){
        const p = w.plantForHeight(h, 16, U);
        const eddiesPerTap = (p.span / p.taps) * U / p.turbulenceScaleM;
        seen.push(eddiesPerTap);
        ok(eddiesPerTap < 0.6, h + ' m at ' + U + ' m/s: ' + eddiesPerTap.toFixed(3) +
           ' turbulence lengths per tap (was 1.02 under L = h, which aliased)');
      }
    }
    //Same height, three very different winds -> the SAME sampling. If this ever varies with U,
    //the scale law has stopped being U/fn and the aliasing can come back at one end of the day.
    for(let i = 0; i < HEIGHTS.length; i++){
      const a = seen[i * 3], b = seen[i * 3 + 1], c = seen[i * 3 + 2];
      near(a, b, 1e-9, HEIGHTS[i] + ' m: sampling is the same at 1.2 and 5.5 m/s');
      near(a, c, 1e-9, HEIGHTS[i] + ' m: sampling is the same at 1.2 and 20 m/s');
    }
  }

  //THE CHARACTER OF THE MOTION MUST NOT CHANGE WITH THE WEATHER.
  //
  //This is the property that chose the law, and it is not one a fixed geometric scale can have.
  //A meadow in a light breeze and the same meadow in a strong one should look like one meadow
  //moving by different amounts — not like a slow heave becoming a buzz. Measured as the split
  //of a blade's tip motion between the slow-gust band and its own ring band; under a fixed
  //scale that split ran 92%/4% at 2 m/s and 26%/34% at 12 m/s.
  {
    function tipSpectrum(H, U, taps, secs){
      const rad = 287 * Math.PI / 180;
      const w = WF.create({ seed: 1337, octaves: 5, state: () => ({
        dirDeg: 287, speedMs: U, turbulenceIntensity: 0.171, gustFactor: 1.51,
        turbulenceScaleM: 60, hourOfDay: 14 }) });
      w.displacement = (t) => ({ x: -Math.sin(rad) * U * t, z: -Math.cos(rad) * U * t });
      const p = w.plantForHeight(H, taps || 16, U);
      //⚠ THE WINDOW HAS TO OUTLAST THE GUSTS. 30 s is ample for grass and far too short
      //for a tree: a 40 m gust arrives every 7 s, so a 30 s record holds four of them and the
      //slow band is a handful of bins with nothing to average. Measured, the same 14 m tree
      //reads 43% above 0.2 Hz over 30 s and 29% over 60 or 120 — the short window invents
      //fast content out of the estimator, not out of the plant.
      const N = Math.round((secs || 30) * 60), dt = 1 / 60, tip = new Float64Array(N);
      for(let i = 0; i < N; i++) tip[i] = WF.swayFrac(w.bendAt(0, 0, i * dt, p, null).magnitude, H, 1) * H;
      let m = 0; for(const v of tip) m += v; m /= N;
      let sd = 0; for(const v of tip) sd += (v - m) * (v - m); sd = Math.sqrt(sd / N);
      const band = (lo, hi) => {
        let acc = 0; const df = 1 / (N * dt);
        for(let k = Math.max(1, Math.ceil(lo / df)); k <= Math.min(Math.floor(hi / df), N / 2 - 1); k++){
          let re = 0, im = 0; const c = 2 * Math.PI * k / N;
          for(let i = 0; i < N; i++){ re += (tip[i] - m) * Math.cos(c * i); im += (tip[i] - m) * Math.sin(c * i); }
          acc += (re * re + im * im) / (N * N);
        }
        return acc;
      };
      const tot = band(0, 30);
      //`fastSlow` and `tipSpeed` are for the TALL end. The bands above are sized to grass —
      //8 Hz is nothing on a plant that rings at 0.35 — so a tree needs its own split, and the
      //tip speed alongside it, because a frequency ratio alone cannot tell "slow" from
      //"slow and enormous".
      let vs = 0; for(let i = 1; i < N; i++) vs += Math.abs(tip[i] - tip[i - 1]) / dt;
      return { mean: m, sdOverMean: sd / m, slow: band(0, 1) / tot,
               ring: band(p.naturalHz / 1.4, p.naturalHz * 1.4) / tot, fast: band(8, 30) / tot,
               fastSlow: band(0.2, 2) / (band(0.01, 0.2) + band(0.2, 2)),
               tipSpeed: vs / (N - 1) };
    }

    const calm = tipSpectrum(0.35, 2), fresh = tipSpectrum(0.35, 5.5), strong = tipSpectrum(0.35, 12);
    for(const [name, a, b] of [['2 vs 5.5', calm, fresh], ['5.5 vs 12', fresh, strong]]){
      ok(Math.abs(a.slow - b.slow) < 0.15,
         'grass keeps its character ' + name + ' m/s: slow-gust share ' +
         (100 * a.slow).toFixed(0) + '% vs ' + (100 * b.slow).toFixed(0) + '%');
      ok(Math.abs(a.ring - b.ring) < 0.15,
         'grass keeps its ring ' + name + ' m/s: ' +
         (100 * a.ring).toFixed(0) + '% vs ' + (100 * b.ring).toFixed(0) + '%');
    }

    //NOT TWITCHY. An oscillator's response rolls off as f^-2 above its natural frequency, so a
    //2.9 Hz plant can have almost nothing above 8 Hz. Anything there is the quadrature aliasing.
    for(const [U, r] of [[2, calm], [5.5, fresh], [12, strong]])
      ok(r.fast < 0.05, 'grass at ' + U + ' m/s puts only ' + (100 * r.fast).toFixed(1) +
         '% of its motion above 8 Hz (was 17%)');

    //NOT STIFF. The tip has to move about, not sit at a near-constant lean. Two separate bugs
    //held this at 12% of the mean: an fbm treated as unit variance when its sd is 0.252, and
    //the peak factor used as an amplitude — plus a resting point half-way up the saturator,
    //where the local gain is a quarter.
    for(const [U, r] of [[2, calm], [5.5, fresh], [12, strong]])
      ok(r.sdOverMean > 0.18, 'grass at ' + U + ' m/s swings ' + (100 * r.sdOverMean).toFixed(0) +
         '% of its mean lean (was 12%)');

    //And it must still RING — the snap-back that crosses a meadow. A scale large enough to stop
    //the aliasing can easily go too far and leave a slowly heaving carpet.
    ok(fresh.ring > 0.10, 'grass still rings at its own frequency (' +
       (100 * fresh.ring).toFixed(0) + '% of its motion)');
    ok(fresh.slow > 0.25, '…while the slow gusts still dominate (' +
       (100 * fresh.slow).toFixed(0) + '%)');

    //A TREE SWAYS, IT DOES NOT SHAKE — the direct measurement of what Dante saw.
    //
    //Grass is allowed to be quick; that is what grass does, and every check above is about
    //grass. Nothing measured the tall end at all, which is how a 14 m tree came to put 13% of
    //its tip motion above 0.2 Hz and move its tip at 23 cm/s. Both halves matter and only one
    //is obvious: the frequency SPLIT says the motion is slow, and the tip SPEED says it is not
    //slow-and-huge instead. A tree that leans further but no faster is fine; `windFlex` is
    //exactly that knob and must not trip this.
    const tree = tipSpectrum(14, 5.5, 16, 60);
    ok(tree.fastSlow < 0.36, 'a 14 m tree puts ' + (100 * tree.fastSlow).toFixed(0) +
       '% of its tip motion above 0.2 Hz (was 48%)');
    ok(tree.tipSpeed < 0.20, 'a 14 m tree moves its tip at ' + (100 * tree.tipSpeed).toFixed(0) +
       ' cm/s in a 5.5 m/s breeze (was 29)');
  }

  //THE UNIT-VARIANCE NORMALISER. An fbm's centred output is not unit variance and the factor
  //moves with the octave count, so `turbulenceIntensity` silently meant nothing and adding an
  //octave for detail made the world calmer. Derived from the gain rather than tabulated.
  {
    const ph = new Float64Array(16);
    for(const oct of [1, 3, 5, 8]){
      let ss = 0, sm = 0, n = 0;
      for(let i = 0; i < 20000; i++){
        const x = (i % 211) * 0.37 + i * 0.0013, y = Math.floor(i / 211) * 0.41 - i * 0.0007;
        const v = (WF.advectedFbmPhased(x, y, 1.0, oct, 7, ph) - 0.5) * 2 * WF.fbmUnitScale(oct);
        sm += v; ss += v * v; n++;
      }
      const sd = Math.sqrt(ss / n - (sm / n) * (sm / n));
      ok(Math.abs(sd - 1) < 0.02, oct + ' octaves: the normalised field has unit variance (sd ' +
         sd.toFixed(3) + ')');
    }
    //The whole point: the delivered gustiness must not depend on how many octaves are used.
    ok(Math.abs(WF.fbmUnitScale(5) / WF.fbmUnitScale(8) - 0.9548) < 0.02,
       'the normaliser tracks the octave count (raw sd moves 0.449 -> 0.241 across 1..8)');
  }

  //plantForHeight is the two laws plus plant(), and must agree with asking them separately.
  {
    const w = WF.create({ seed: 9 });
    const p = w.plantForHeight(1.5, 16);
    near(p.naturalHz, WF.naturalHzForHeight(1.5), 1e-12, 'plantForHeight uses the frequency law');
    near(p.dampingRatio, WF.dampingForHeight(1.5), 1e-12, 'plantForHeight uses the damping law');
    near(p.turbulenceScaleM, WF.scaleForHeight(1.5), 1e-12, 'plantForHeight uses the scale law');
  }
}

//--- 7. how far the tip travels, and the schema that rests on it -------------------------
console.log('tip travel and the flex multiplier');
{
  //NO MIGRATION. config.windFlex absent has to mean exactly 1.0, or every project authored
  //before sway existed changes the moment it is opened. This is the whole reason the schema is
  //a checkbox and one optional number.
  for(const h of [0.3, 1.5, 15]){
    near(WF.swayFrac(25, h, null), WF.swayFrac(25, h, 1), 1e-15,
         h + ' m: an absent windFlex is exactly 1.0');
    near(WF.swayFrac(25, h, undefined), WF.swayFrac(25, h, 1), 1e-15,
         h + ' m: an undefined windFlex is exactly 1.0');
  }

  //A PLANT OF ZERO HEIGHT DOES NOT MOVE. The shader reads its height off a uniform whose
  //default is all-zero, so "no plant description yet" must bend nothing rather than divide by
  //something small — the same reasoning as aAlandFadeCut encoding "cut" instead of "keep".
  ok(WF.swayFrac(25, 0, 1) >= 0, 'zero height gives a finite, non-negative sway');
  ok(isFinite(WF.swayFrac(25, 0, 1)), 'zero height does not divide by zero');
  near(WF.swayFrac(0, 1.5, 1), 0, 1e-15, 'no wind, no bend');

  //SCALE INVARIANCE is the property a FRACTION buys over a stiffness in metres, and it is why
  //the same asset dropped at 1x and at 2.2x behaves like two sizes of the same plant rather
  //than like one plant drawn bigger. The fraction changes with height (a taller plant is
  //stiffer) but the LAW is the same call — there is no separate authored number to get wrong.
  {
    const small = WF.swayFrac(25, 1.0, 1), big = WF.swayFrac(25, 2.2, 1);
    ok(big < small, 'a plant scaled up bends a smaller fraction of itself');
    ok(big * 2.2 > small * 1.0, '…but travels further in absolute metres (' +
       (small * 100).toFixed(1) + ' cm → ' + (big * 2.2 * 100).toFixed(1) + ' cm)');
  }

  //IT SATURATES, and the saturation is Vogel reconfiguration rather than a clamp: drag on real
  //vegetation goes as U^(2+V) with V negative, so a plant that is already flat cannot be made
  //much flatter. Tested as a property — bounded, monotone, and still square-law at the bottom.
  {
    let prev = -1, bounded = true, mono = true;
    for(const u of [0.5, 1, 2, 5, 10, 20, 50, 200]){
      const f = WF.swayFrac(u * u, 0.3, 1);
      if(f > 0.60 + 1e-12) bounded = false;
      if(f <= prev) mono = false;
      prev = f;
    }
    ok(bounded, 'tip travel never exceeds the saturation, however hard it blows');
    ok(mono, 'tip travel is monotone in wind speed');
    //At a light breeze the saturator has barely engaged, so doubling the SPEED should still
    //very nearly quadruple the bend. If this drifts toward 2x, the drag law has been
    //linearised — the one thing WIND.md asks not to do.
    const r = WF.swayFrac(4, 0.3, 1) / WF.swayFrac(1, 0.3, 1);
    ok(r > 3.5, 'at low wind the drag is still a SQUARE law (2x speed → ' + r.toFixed(2) + 'x bend)');
  }

  //flex is a plain multiplier at the low end, where the saturator is not in the way.
  {
    const a = WF.swayFrac(1, 1.5, 1), b = WF.swayFrac(1, 1.5, 2);
    near(b / a, 2, 0.02, 'flex multiplies the bend');
    near(WF.swayFrac(25, 1.5, 0), 0, 1e-15, 'flex 0 is a rigid plant');
  }

  //The stiffness form is the escape hatch for glsl windSway(), and must be the same law read
  //the other way round: stiffness * drag = tip metres, before saturation.
  {
    const h = 1.5, drag = 1;   //low enough that saturation is negligible
    const viaStiff = WF.stiffnessForHeight(h, 1) * drag;
    const viaFrac  = WF.swayFrac(drag, h, 1) * h;
    ok(Math.abs(viaStiff - viaFrac) / viaStiff < 0.02,
       'stiffnessForHeight and swayFrac are the same law (' + viaStiff.toFixed(5) +
       ' vs ' + viaFrac.toFixed(5) + ' m)');
  }
}

//--- 7b. the gust band: the wave you can see cross a field --------------------------------
//
//A single Kolmogorov spectrum cannot give both a visible wave and a plant's ring, and that is
//what -5/3 means rather than a tuning failure — the large scales carry the energy, so widening
//one fbm upward until it has 15 m structure drowns the resonant octave. Measured, sweeping the
//outer scale from 1x to 16x the resonant length moves the wave coherence from under 1 m to 17 m
//and the ring from 18% of the motion to 0%, monotonically, with no sweet spot in between.
//
//So the gust is a SECOND band with its own amplitude. What has to hold is that it buys the
//envelope without buying the carrier: a front sweeping over blades that still shimmer
//independently. Testing the raw bend cannot see that — it conflates the two — so the envelope
//is measured as the spatially smoothed bend, which is what an eye integrating over a patch of
//sward actually sees.
console.log('the gust band');
{
  const U = 5.46, rad = 270 * Math.PI / 180, H = 0.35;
  function field(gustRatio){
    const w = WF.create({ seed: 1337, octaves: 5, gustIntensityRatio: gustRatio,
      state: () => ({ dirDeg: 270, speedMs: U, turbulenceIntensity: 0.17,
                      gustFactor: 1.51, turbulenceScaleM: 60, hourOfDay: 14 }) });
    w.displacement = (t) => ({ x: -Math.sin(rad) * U * t, z: -Math.cos(rad) * U * t });
    return w;
  }
  //Bend sampled along a line downwind, then smoothed to isolate the envelope from the carrier.
  function profile(w){
    const p = w.plantForHeight(H, 16, U);
    const dx = 0.25, N = 1600, b = new Float64Array(N);
    for(let i = 0; i < N; i++) b[i] = WF.swayFrac(w.bendAt(i * dx, 0, 0, p, null).magnitude, H, 1) * H;
    const smooth = (win) => {
      const k = Math.max(1, Math.round(win / dx)), out = new Float64Array(N);
      for(let i = 0; i < N; i++){
        let sm = 0, n = 0;
        for(let j = Math.max(0, i - k); j <= Math.min(N - 1, i + k); j++){ sm += b[j]; n++; }
        out[i] = sm / n;
      }
      return out;
    };
    const corr = (a, sep) => {
      const k = Math.round(sep / dx);
      let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      for(let i = 0; i + k < N; i++){
        const x = a[i], y = a[i + k];
        sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y; n++;
      }
      const ca = saa / n - (sa / n) ** 2, cb = sbb / n - (sb / n) ** 2;
      return (ca <= 0 || cb <= 0) ? 0 : (sab / n - (sa / n) * (sb / n)) / Math.sqrt(ca * cb);
    };
    return { raw: b, carrier: corr(b, 2), envelope: corr(smooth(5), 16) };
  }

  const off = profile(field(0)), on = profile(field(0.9));

  //THE ENVELOPE — a front that holds together across a field, which is the thing that was
  //missing. 16 m apart is far enough that the old field was entirely uncorrelated there.
  ok(on.envelope > off.envelope + 0.25,
     'the gust band makes a wave hold together across 16 m (envelope correlation ' +
     off.envelope.toFixed(2) + ' -> ' + on.envelope.toFixed(2) + ')');

  //THE CARRIER must NOT come along for the ride. If neighbouring blades start moving together,
  //the field has stopped shimmering and become a rigid sheet — the failure mode of just making
  //the eddies bigger, which is what this band exists to avoid.
  ok(on.carrier < 0.5, 'individual blades 2 m apart still move independently (' +
     on.carrier.toFixed(2) + ')');

  //OFF MEANS OFF, exactly — so a world that does not want it pays nothing and changes nothing.
  {
    const w = field(0);
    near(w.gustMulAt(3, 4, 5e4), 1, 0, 'gustIntensityRatio 0 gives exactly 1, no field evaluated');
  }

  //The multiplier is a modulation of the mean, so it must average to about one and must never
  //reverse the wind — a negative mean would flip every plant standing in a deep lull.
  {
    const w = field(0.9);
    let sum = 0, lo = Infinity, hi = -Infinity;
    for(let i = 0; i < 3000; i++){
      const m = w.gustMulAt(i * 0.7, i * 0.31, 14 * HOUR);
      sum += m; lo = Math.min(lo, m); hi = Math.max(hi, m);
    }
    near(sum / 3000, 1, 0.12, 'the gust band averages to the mean wind');
    ok(lo > 0, 'a lull never reverses the wind (min ' + lo.toFixed(2) + ')');
    ok(hi > 1.15 && hi < 2.5, 'gusts are gusts, not explosions (max ' + hi.toFixed(2) + 'x)');
  }

  //⚠ THE GUST IS EVALUATED ONCE PER PLANT, NOT PER TAP, and the CPU has to agree with the
  //shader about that. The shader computes it once per texel and reuses it across all 16
  //convolution taps because the band is quasi-static — a 40 m gust arrives at 0.14 Hz and a
  //2.9 Hz plant simply follows it. When bendAt let each tap sample its own gust, the CPU came
  //out at 0.964 of the shader's answer: small, silent, and exactly the divergence this module
  //exists to prevent. Pinned by construction — passing the multiplier explicitly must equal
  //letting windAt find it.
  {
    const w = field(0.9);
    const t = 14 * HOUR, gm = w.gustMulAt(11, -6, t);
    const a = w.windAt(11, -6, t, null, 2.0);
    const b = w.windAt(11, -6, t, null, 2.0, gm);
    near(b.speed, a.speed, 1e-12, 'an explicitly supplied gust multiplier matches the internal one');
    const c = w.windAt(11, -6, t, null, 2.0, 1.0);
    ok(Math.abs(c.speed - a.speed) > 1e-9, '…and supplying a different one actually changes it');
  }
}

//--- 7c. a hierarchy inside one plant -----------------------------------------------------
//
//A tree is not one cantilever. Bent as one it reads as a rigid mast swinging: the silhouette
//moves and nothing inside it does. The atlas already holds bands from 0.3 m to 19.2 m, so the
//fix is to let the TRUNK read the band its own height picks while the LEAVES read a small one —
//same texture, one extra fetch.
console.log('the within-plant hierarchy');
{
  //OFF for anything small, and exactly off, so grass and low undergrowth bend as before and pay
  //nothing. greenfield's undergrowth is 1.4-1.6 m and must land at essentially zero.
  near(WF.hierarchyForHeight(0.35), 0, 0, 'grass gets no hierarchy at all');
  near(WF.hierarchyForHeight(1.0), 0, 0, 'a 1 m plant gets none');
  ok(WF.hierarchyForHeight(1.5) < 0.12, "greenfield's 1.5 m undergrowth is essentially unaffected (" +
     WF.hierarchyForHeight(1.5).toFixed(3) + ')');
  near(WF.hierarchyForHeight(4.0), 1, 1e-12, 'a 4 m sapling is fully hierarchical');
  near(WF.hierarchyForHeight(17), 1, 1e-12, 'so is a 17 m tree');
  //Monotone, so there is no height at which growing slightly makes a plant LESS articulated.
  {
    let mono = true, prev = -1;
    for(let h = 0.1; h < 25; h *= 1.15){
      const v = WF.hierarchyForHeight(h);
      if(v < prev - 1e-12) mono = false;
      prev = v;
    }
    ok(mono, 'the hierarchy blend is monotone in height');
  }

  //A LEAF IS A LEAF whatever it is attached to — nearly constant in absolute size rather than
  //proportional to the tree. That is the claim that makes one small band serve every species.
  {
    const s4 = WF.leafScaleForHeight(4), s17 = WF.leafScaleForHeight(17);
    ok(s17 / s4 < 4, 'a leaf on an oak is not four times a leaf on a sapling (' +
       s4.toFixed(2) + ' m vs ' + s17.toFixed(2) + ' m, while the plants differ 4.3x)');
    for(const h of [0.3, 1, 4, 17, 40])
      ok(WF.leafScaleForHeight(h) >= 0.15 && WF.leafScaleForHeight(h) <= 0.5,
         h + ' m: leaf scale stays in the twig range (' + WF.leafScaleForHeight(h).toFixed(2) + ' m)');
  }

  //THE POINT OF ALL OF IT: the leaves must be driven at a visibly different frequency from the
  //trunk, or the extra fetch buys nothing. Asserted as a ratio rather than as two numbers,
  //because the numbers are a fit and the SEPARATION is the feature.
  for(const h of [8, 17]){
    const trunk = WF.naturalHzForHeight(h);
    const leaf  = WF.naturalHzForHeight(WF.leafScaleForHeight(h));
    ok(leaf / trunk > 4, h + ' m tree: leaves flutter at ' + leaf.toFixed(2) +
       ' Hz against a trunk at ' + trunk.toFixed(2) + ' Hz (' + (leaf / trunk).toFixed(1) + 'x)');
    //…and they must land in DIFFERENT bands of the atlas, or both fetches return the same field.
    const band = (x) => Math.min(3, Math.max(0, Math.log2(x / 0.3) / 2));
    ok(band(h) - band(WF.leafScaleForHeight(h)) > 1.5,
       h + ' m tree: trunk and leaves read different atlas bands (' +
       band(WF.leafScaleForHeight(h)).toFixed(2) + ' vs ' + band(h).toFixed(2) + ')');
  }
}

//--- 7d. a branch is a cantilever of its own REACH ----------------------------------------
//
//The first version of the hierarchy read the branch term at the plant's BASE, like the trunk,
//and drove it as a fixed leaf-sized element. Both were wrong and the result was visible: every
//branch on the tree received an identical vector, so the crown translated rigidly with the
//trunk — a mast with a bush glued on — and the amplitude was a few centimetres, invisible at
//17 m. A branch is a cantilever whose length is how far it sticks out, and it is driven by the
//field AT ITS OWN POSITION.
console.log('branches as cantilevers of their own reach');
{
  const U = 5.46;

  //Longer reach: slower, and travels further. Continuous in reach, so there is no step where a
  //branch suddenly becomes "a leaf" — the hierarchy is a gradient across the crown.
  {
    let slower = true, further = true, prevF = Infinity, prevT = -1;
    for(const r of [0.3, 0.6, 1, 2, 4, 6]){
      const f = WF.naturalHzForHeight(r), t = WF.swayFrac(30.25, r, 1) * r;
      if(f >= prevF) slower = false;
      if(t <= prevT) further = false;
      prevF = f; prevT = t;
    }
    ok(slower, 'a longer branch rings slower');
    ok(further, 'a longer branch travels further at its tip');
  }

  //A 17 m trunk and a 4 m branch must be far enough apart in frequency to read as two motions.
  {
    const trunk = WF.naturalHzForHeight(17), branch = WF.naturalHzForHeight(4);
    const twig  = WF.naturalHzForHeight(WF.leafScaleForHeight(17));
    ok(branch / trunk > 1.8 && twig / branch > 2.5,
       'trunk / branch / twig separate in frequency: ' + trunk.toFixed(2) + ' / ' +
       branch.toFixed(2) + ' / ' + twig.toFixed(2) + ' Hz');
  }

  //THE PROPERTY THAT MAKES BRANCHES WAVE RATHER THAN TRANSLATE. The field a part of the plant
  //reads has to decorrelate ACROSS THE CROWN, or two branches three metres apart get the same
  //answer however carefully it is sampled per-vertex. And it must decorrelate MORE the further
  //out you go — a trunk answers to eddies far bigger than the tree, so the whole plant agrees
  //with itself, while twigs answer to small ones and disagree with their neighbours. That
  //ordering is the hierarchy, expressed as coherence rather than as frequency.
  {
    const rad = 270 * Math.PI / 180;
    const w = WF.create({ seed: 1337, octaves: 5, gustIntensityRatio: 0,
      state: () => ({ dirDeg: 270, speedMs: U, turbulenceIntensity: 0.17,
                      gustFactor: 1.51, turbulenceScaleM: 60, hourOfDay: 14 }) });
    w.displacement = (t) => ({ x: -Math.sin(rad) * U * t, z: -Math.cos(rad) * U * t });
    //Correlation of the wind speed at `sep` apart, in the band a part of that size reads.
    function coh(sizeM, sep){
      const L = WF.scaleForHeight(sizeM, U);
      let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      for(let x = 0; x < 1500; x += 2.7){
        const a = w.windAt(x, 0, 0, null, L).speed, b = w.windAt(x + sep, 0, 0, null, L).speed;
        sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++;
      }
      const ca = saa / n - (sa / n) ** 2, cb = sbb / n - (sb / n) ** 2;
      return (sab / n - (sa / n) * (sb / n)) / Math.sqrt(ca * cb);
    }
    const CROWN = 3;                                   //typical gap between two branch tips
    const cTrunk = coh(17, CROWN), cBranch = coh(4, CROWN), cTwig = coh(0.34, CROWN);
    ok(cTrunk > cBranch && cBranch > cTwig,
       'across a crown, the trunk agrees with itself more than branches do, and branches more ' +
       'than twigs (' + cTrunk.toFixed(2) + ' > ' + cBranch.toFixed(2) + ' > ' + cTwig.toFixed(2) + ')');
    ok(cTwig < 0.4, 'twigs 3 m apart move largely independently (' + cTwig.toFixed(2) + ')');
    ok(cTrunk > 0.7, '…while the trunk feels one coherent push (' + cTrunk.toFixed(2) + ')');
  }
}

//--- 7e. a plant must ROTATE, not translate ----------------------------------------------
//
//A STRUCTURAL guard, not a behavioural one, and deliberately so: the property lives in a vertex
//shader that node cannot run, and the failure it prevents is a refactor rather than a wrong
//number. Adding a per-vertex displacement makes neighbouring vertices move by different amounts,
//so the mesh STRETCHES — trunks squash and elongate and a tree wobbles like set jelly. Grass got
//away with it for weeks because a blade is a flat card and the stretch is invisible; the first
//tree showed it immediately. A rotation cannot stretch anything: distance from the pivot is
//preserved by construction.
//
//So: the geometry must be a rotation, and the caller must ASSIGN the result rather than add it.
console.log('the bend is a rotation, not a translation');
{
  const glsl = fs.readFileSync(path.join(ROOT, 'src/glsl/wind/wind.glsl'), 'utf8');
  const om   = fs.readFileSync(path.join(ROOT, 'src/js/runtime/shading/ObjectMaterial.js'), 'utf8');

  ok(/vec3\s+windRotateAbout\s*\(/.test(glsl), 'wind.glsl defines windRotateAbout');
  //Rodrigues' rotation. If this goes, the geometry has stopped being a rotation.
  ok(/cross\s*\(\s*axis\s*,\s*v\s*\)/.test(glsl),
     'windRotateAbout is a real rotation about a pivot (Rodrigues)');

  //The old translating helpers must stay gone. Leaving one around is how a "small fix" quietly
  //reintroduces the jello six months from now.
  ok(!/windSwayFromDrag\s*\(/.test(glsl),
     'the old per-vertex displacement helper is gone from wind.glsl');

  //And the hook must REPLACE `transformed`. `+=` here is the bug, spelled out.
  const apply = om.slice(om.indexOf('var WIND_APPLY'), om.indexOf('var WIND_APPLY') + 2500);
  ok(/windBendPlantW/.test(apply),
     "ObjectMaterial's wind hook goes through windBendPlantW");
  //It adds a DELTA, and that is fine precisely because the delta is an exact rotation's — the
  //bend happens in world space and comes back through M^T/s^2. What must never come back is a
  //per-vertex displacement LAW.
  ok(/wD\s*=\s*wBent\s*-\s*wWP/.test(apply),
     '…and the delta it applies is the difference of a rotation, not a displacement law');
}

//--- 7f. finding the branches: the skeleton extractor -------------------------------------
//
//Tested against a tree whose shape the TEST wrote, because a real asset cannot check an
//extractor — you can see that it produced something, not that it produced the right thing.
//tests/test-wind/synthetic-tree.js builds real tubes along a known limb graph, so every
//branch's true pivot, length and parent is known in advance.
console.log('the skeleton extractor');
{
  const SK = ALand.core.PlantSkeleton;
  const TREE = require('./synthetic-tree.js');

  const LIMBS = [
    { from: [0, 0, 0],   to: [0, 10, 0],        radius: 0.40, attachTo: -1 },  //trunk
    { from: [0, 6, 0],   to: [3, 8.5, 0],       radius: 0.15, attachTo:  0 },  //primary
    { from: [0, 7.5, 0], to: [-2.5, 9.5, 0.5],  radius: 0.15, attachTo:  0 },  //primary
    { from: [2, 7.6, 0], to: [3.2, 9.2, 1.2],   radius: 0.06, attachTo:  1 }   //secondary
  ];
  const SIDES = 10, STEPS = 14, RV = (STEPS + 1) * SIDES;
  const mesh = TREE.build(LIMBS, { sides: SIDES, steps: STEPS });
  const r = SK.extract(mesh.positions, mesh.index, { up: [0, 1, 0] });

  //The modal answer over a limb's vertices — a few near a fork legitimately belong to the other
  //side of it, so a strict "every vertex" test would be testing the tessellation.
  function limbAnswer(m){
    const tally = {};
    for(let v = m.firstRing; v < m.firstRing + RV; v++){
      const k = [r.seg0[v * 4], r.seg0[v * 4 + 1], r.seg0[v * 4 + 2], r.seg0[v * 4 + 3],
                 r.seg1[v * 4]].join('|');
      tally[k] = (tally[k] || 0) + 1;
    }
    let best = null, n = 0;
    for(const k in tally) if(tally[k] > n){ n = tally[k]; best = k; }
    const p = best.split('|').map(Number);
    return { len: p[0], pivot: [p[1], p[2], p[3]], parentLen: p[4], agree: n / RV };
  }

  ok(r.branches >= 4, 'found at least one branch per modelled limb (' + r.branches + ')');
  ok(r.maxOrder === 2, 'found two levels of branching, as modelled (order ' + r.maxOrder + ')');

  //THE TRUNK IS NOT A BRANCH. It is what the plant-wide bend already rotates about the base, so
  //giving it a pivot of its own would apply the motion twice.
  {
    const a = limbAnswer(mesh.meta[0]);
    near(a.len, 0, 0, 'the trunk gets no branch pivot (it is the plant-wide bend)');
    ok(a.agree > 0.9, '…for essentially all of its vertices (' + (100 * a.agree).toFixed(0) + '%)');
  }

  //⚠ THIS IS THE ONE THAT CAUGHT THE REAL BUG. The first version continued a parent's branch
  //into whichever child reached FURTHEST, and declared limb 1 to be the trunk: a limb leaving at
  //6 m and running out to 3.9 m has a larger geodesic reach than the 4 m of trunk above it, and
  //it carries a sub-branch too. Girth does not have that problem — a trunk is thicker than
  //anything growing out of it — and it is also the physical quantity, since thicker is stiffer.
  for(const li of [1, 2, 3]){
    const a = limbAnswer(mesh.meta[li]), want = LIMBS[li];
    ok(a.len > 0, 'limb ' + li + ' is recognised as a branch, not as trunk');
    const dp = Math.hypot(a.pivot[0] - want.from[0], a.pivot[1] - want.from[1],
                          a.pivot[2] - want.from[2]);
    ok(dp < 0.5, 'limb ' + li + ' pivots within 50 cm of where it actually attaches (' +
       dp.toFixed(2) + ' m off)');
    //Length is the branch's own reach PLUS whatever hangs off it — a limb carrying a sub-branch
    //is a longer lever and a more loaded one, so the subtree belongs in it.
    const modelled = Math.hypot(want.to[0] - want.from[0], want.to[1] - want.from[1],
                                want.to[2] - want.from[2]);
    ok(a.len > modelled * 0.6 && a.len < modelled * 2.2,
       'limb ' + li + ' gets a plausible lever (' + a.len.toFixed(2) +
       ' m against a modelled ' + modelled.toFixed(2) + ' m)');
    ok(a.agree > 0.85, 'limb ' + li + ' is assigned consistently (' +
       (100 * a.agree).toFixed(0) + '% of its vertices)');
  }

  //THE CHAIN. A secondary branch has to know which primary carries it, or the shader cannot
  //compose the two rotations and a twig will not ride its branch.
  {
    const sec = limbAnswer(mesh.meta[3]), pri = limbAnswer(mesh.meta[1]);
    near(sec.parentLen, pri.len, 1e-6,
         "the secondary branch's parent IS the primary branch it grows from");
    near(pri.parentLen, 0, 0, "…while a primary branch's parent is the trunk, which has no pivot");
  }

  //⚠ THE DEFAULT MUST MEAN OFF. An unbound vertex attribute reads as (0,0,0,1) — the trap
  //aAlandConformP documents — so the LENGTH lives in .x, where the default 0 means "no branch".
  //In .w every mesh without a skeleton would claim a 1-unit branch at the origin and flail.
  {
    const flat = SK.extract(new Float32Array([0,0,0, 1,0,0, 0,0,1]), new Uint32Array([0,1,2]),
                            { up: [0, 1, 0] });
    ok(flat.seg0.length === 12 && flat.seg0[0] === 0,
       'a mesh too small to have a skeleton returns lengths of 0, which means OFF');
  }

  //⚠ A KITBASHED TREE HAS NO CONNECTIVITY, AND REAL ASSETS ARE KITBASHED. The method assumes
  //one connected surface. greenfield's trees are not: each branch is its own tube that
  //INTERSECTS the trunk without sharing a vertex with it, and welding by position cannot help
  //because the surfaces overlap rather than touch. Run unstitched on those meshes the extractor
  //reported 432 "branches", every one a root at order 0 — a precise description of 432
  //disconnected tubes and no tree at all. The synthetic tree above never showed it, because a
  //test that builds its own mesh builds a welded one.
  {
    const loose = TREE.build([
      { from: [0, 0, 0],     to: [0, 10, 0],       radius: 0.40, attachTo: -1 },
      //Starts INSIDE the trunk and shares nothing with it, which is what a kitbash looks like.
      { from: [-0.2, 6, 0],  to: [3, 8.5, 0],      radius: 0.15, attachTo: -1 },
      { from: [0.15, 7.5, 0],to: [-2.5, 9.5, 0.5], radius: 0.15, attachTo: -1 },
      { from: [1.9, 7.5, 0], to: [3.2, 9.2, 1.2],  radius: 0.06, attachTo: -1 }
    ], { sides: SIDES, steps: STEPS });
    const lr = SK.extract(loose.positions, loose.index, { up: [0, 1, 0] });
    ok(lr.pieces === 1, 'intersecting-but-unwelded limbs are stitched into one surface (' +
       lr.pieces + ' piece)');
    ok(lr.maxOrder === 2, '…and the same two levels of branching are recovered (order ' +
       lr.maxOrder + ')');
    ok(lr.branches === r.branches, '…giving the same branch count as the welded tree (' +
       lr.branches + ' vs ' + r.branches + ')');
  }

  //Degenerate input must not throw — an asset can be anything.
  {
    let threw = false;
    try { SK.extract(new Float32Array(0), new Uint32Array(0), {}); } catch(e){ threw = true; }
    ok(!threw, 'an empty mesh is handled rather than thrown on');
  }
}

//--- 7f. the weather is settable while the world runs -------------------------------------
//
//`options` is the live object and `state()` reads it every call, so assigning into it LOOKS
//like it works and half of it does. The displacement table does not: it is built once, cached,
//and integrates the mean wind over a day. So a hand-written `options.daySpeedMs = 22` leaves
//every plant leaning as if it were blowing a gale while the field still sweeps past at 5.5 m/s.
//Nothing errors, `speedMs` reports 22 to every consumer, and only the picture is wrong — the
//same shape of failure as the frozen clock, and just as invisible.
//
//So the trap is REPRODUCED here rather than described, and the fix asserted against it.
console.log('the weather is settable at run time');
{
  //Metres the field is actually carried per second of real time, which is the quantity Taylor's
  //hypothesis makes the field's motion, and therefore the one that must track the mean wind.
  const advection = (w, t) => {
    const a = w.displacement(t), b = w.displacement(t + 1);
    return Math.hypot(b.x - a.x, b.z - a.z);
  };
  const T = 14 * 3600;

  {
    const w = WF.create({ seed: 1337 });
    const before = advection(w, T);
    near(before, w.state(T).speedMs, 0.05, 'the field advects at the mean wind to start with (' +
         before.toFixed(2) + ' m/s)');

    //⚠ THE TRAP, ON DEMAND. Write the option by hand and the two halves disagree.
    //
    //⚠ RELATIVE TO `before`, NOT AGAINST AN ABSOLUTE. This read `> 18` while daySpeedMs was 22,
    //which quietly assumed state() reports daySpeedMs itself. The synoptic layer broke that —
    //the day's wind is now scaled by whatever weather system is overhead, so at this instant 22
    //reports 15.7 and the test failed on a change that was working correctly. A ratio is immune:
    //the same multiplier divides out of both sides, whatever the weather is doing.
    const reported = w.state(T).speedMs;
    w.options.daySpeedMs = 22;
    ok(w.state(T).speedMs > reported * 3, 'a hand-written option DOES reach state() (' +
       reported.toFixed(1) + ' → ' + w.state(T).speedMs.toFixed(1) + ' m/s)');
    ok(Math.abs(advection(w, T) - w.state(T).speedMs) > 5,
       '…and the field is still advecting at the OLD speed (' + advection(w, T).toFixed(2) +
       ' m/s against a reported ' + w.state(T).speedMs.toFixed(1) + ') — the trap reproduces');
  }

  //setOptions invalidates the table, so both halves move together.
  {
    const w = WF.create({ seed: 1337 });
    for(const U of [1.5, 12, 22]){
      w.setOptions({ daySpeedMs: U, calmSpeedMs: U * (1.2 / 5.5) });
      const st = w.state(T), adv = advection(w, T);
      near(adv, st.speedMs, 0.05, U + ' m/s authored: the field advects at the ' +
           st.speedMs.toFixed(2) + ' m/s it reports');
    }
  }

  //Direction and gustiness are live too, and direction has to reach the ADVECTION — a field
  //blowing north while the plants lean east is the same class of disagreement.
  {
    const w = WF.create({ seed: 1337 });
    w.setOptions({ dirDeg: 90 });
    const st = w.state(T);
    const a = w.displacement(T), b = w.displacement(T + 1);
    const bearing = (Math.atan2(-(b.x - a.x), -(b.z - a.z)) * 180 / Math.PI + 360) % 360;
    ok(Math.abs(((bearing - st.dirDeg + 540) % 360) - 180) < 5,
       'the direction reaches the advection as well as the lean (carried from ' +
       bearing.toFixed(0) + ' deg, reported ' + st.dirDeg.toFixed(0) + ')');

    w.setOptions({ gustIntensityRatio: 0 });
    const flat = w.gustMulAt(10, 20, T);
    near(flat, 1, 1e-9, 'gustIntensityRatio 0 switches the gust band off live');
  }

  //⚠ AND THE ATLAS RESOLVES BETTER IN A GALE, NOT WORSE. Two comments said the opposite for a
  //month, in the file that sizes the bands and in WIND.md, and the error is the kind that
  //survives review because it sounds right: "a stronger wind is harder to render".
  //
  //It is not. A band's extent is frozen at the 5.5 m/s reference so the ground it covers cannot
  //change mid-flight, which makes the TEXEL a constant. L = U/fn grows with the wind. So texels
  //per eddy is L/texel = 10 * U/5.5 — the well-resolved case is the storm, and the badly
  //resolved one is a still morning, which is exactly where nobody looks.
  {
    const REF = 5.5, RES = 512;
    //Computed the way WindBendField does it, rather than as the 10*U/5.5 shortcut — the
    //shortcut is the CONCLUSION and a test that assumes it cannot catch the extent changing.
    const texelsPerEddy = (h, U) => {
      const extent = RES * WF.scaleForHeight(h, REF) / 10;
      return WF.scaleForHeight(h, U) / (extent / RES);
    };
    for(const h of [0.3, 1.2, 4.8, 19.2]){
      near(texelsPerEddy(h, REF), 10, 1e-9,
           h + ' m band: exactly ten texels per eddy at the reference speed');
      ok(texelsPerEddy(h, 12) > texelsPerEddy(h, REF),
         h + ' m band: a 12 m/s gale is BETTER resolved, not worse (' +
         texelsPerEddy(h, 12).toFixed(1) + ' texels per eddy against ' +
         texelsPerEddy(h, REF).toFixed(1) + ')');
      ok(texelsPerEddy(h, 2) < 5,
         h + ' m band: a 2 m/s calm is the under-resolved case (' +
         texelsPerEddy(h, 2).toFixed(1) + ' texels per eddy)');
    }
  }

  //The diurnal SHAPE survives: a stormy day is still calmer at night, rather than a constant
  //gale with a dip in it. This is what calmSpeedMs being derived rather than authored buys.
  {
    const w = WF.create({ seed: 1337 });
    w.setOptions({ daySpeedMs: 22, calmSpeedMs: 22 * (1.2 / 5.5) });
    const day = w.state(15 * 3600).speedMs, night = w.state(4 * 3600).speedMs;
    ok(day > night * 2, 'a 22 m/s day is still more than twice its own night (' +
       day.toFixed(1) + ' vs ' + night.toFixed(1) + ' m/s)');
  }
}

//--- 7g. the stylised character is a TRAVELLING wave, not a per-plant phase ----------------
//
//'stylised' is the look the big engines ship — a quasi-static lean times a sinusoid at the
//plant's own frequency — offered as a knowing art-direction choice beside the physical model.
//
//The strawman in wind-preview.html hashes its phase off each plant's base position, which is
//the ONE thing this module has always refused: give every plant its own clock and a gust stops
//sweeping across a treeline and every tree shivers alone. The shipped version is a plane wave
//in world space instead, and standing further downwind IS the phase.
//
//The property that makes that work is not a coincidence to be re-derived — it is an identity,
//and identities are what refactors break silently. Since L = U/fn:
//
//    crest speed = w / |k| = (2 pi fn) / (2 pi / L) = fn * L = U
//
//so the wave sweeps downwind at exactly the wind speed, in every band, at every wind.
console.log('the weather above the day: synoptic systems');
{
  //A HOLD-OVER for `the-cloud-factory`. What it must deliver: every day different, nothing
  //extreme, nothing stateful, and an exact handover when the real simulator arrives.

  const o = WF.DEFAULTS;
  const cells = WF.synopticCells(o);
  ok(cells >= 2, 'the noise lattice has at least two cells (got ' + cells + ', ' +
     (o.synopticPeriodDays / cells).toFixed(2) + ' days per system)');

  //--- 1. IT IS A PURE FUNCTION OF TIME, which is the whole reason it is not a Markov chain ---
  {
    const a = WF.create({ seed: 1337 });
    const b = WF.create({ seed: 1337 });
    //`b` is asked in a different ORDER, and out of order. A chain would diverge here; this
    //cannot, and that is what keeps two clients agreeing and the editor's scrub honest.
    const times = [0, 9.5 * 86400, 3 * 86400, 11.25 * 86400, 86400];
    for(const t of times) a.state(t);
    for(const t of times.slice().reverse()){
      near(b.state(t).speedMs, a.state(t).speedMs, 1e-12,
           'state(' + (t / 86400).toFixed(2) + ' d) does not depend on what was asked before it');
    }
  }

  //--- 2. EVERY DAY IS DIFFERENT, which is the point of the feature -------------------------
  {
    const w = WF.create({ seed: 1337 });
    const peak = d => w.state(d * 86400 + 14.5 * 3600).speedMs;
    let maxSpread = 0;
    for(let d = 0; d < 12; d++) for(let e = d + 1; e < 12; e++)
      maxSpread = Math.max(maxSpread, Math.abs(peak(d) - peak(e)));
    ok(maxSpread > 1.0, 'two afternoons in a period differ by ' + maxSpread.toFixed(2) +
       ' m/s — the day is no longer on repeat');
    //…and CONSECUTIVE days are similar, because a weather system spans several of them. This is
    //the difference between weather and a per-day random number.
    let maxStep = 0;
    for(let d = 0; d < 12; d++) maxStep = Math.max(maxStep, Math.abs(peak(d + 1) - peak(d)));
    ok(maxStep < maxSpread * 0.8, 'consecutive days move less (' + maxStep.toFixed(2) +
       ' m/s) than the period\'s full spread — systems last days, they do not flicker');
  }

  //--- 3. NO HURRICANES, and `synopticAmp` means what it says -------------------------------
  //
  //⚠ MEASURED, NOT ASSUMED. Two octaves of value noise have mean 0.5 and range [0,1] only over
  //infinite cells; over five, the first cut realised mean 1.079 and range 0.88-1.25 against a
  //documented 0.6-1.4. The mean is the dangerous half — it silently redefines daySpeedMs, which
  //every height law in the field is fitted through. Same error as the fbm sd of 0.252.
  {
    const amp = o.synopticAmp;
    let mn = Infinity, mx = -Infinity, sum = 0, n = 0;
    for(let i = 0; i < o.synopticPeriodDays * 24 * 4; i++){
      const m = WF.synopticAt(i * 900, o).speedMul;
      mn = Math.min(mn, m); mx = Math.max(mx, m); sum += m; n++;
    }
    near(sum / n, 1.0, 1e-3, 'the long-run mean multiplier is 1.000 (' + (sum / n).toFixed(4) +
         ') — so daySpeedMs still means what it says');
    ok(mn >= 1 - amp - 1e-9 && mx <= 1 + amp + 1e-9,
       'the swing stays inside 1±amp (' + mn.toFixed(3) + ' to ' + mx.toFixed(3) +
       ') — a bound, not a hope');
    ok(mx - mn > amp, 'and it actually uses that range (' + (mx - mn).toFixed(3) + ')');
    //The headline: no hurricanes. Beaufort 8 is 17.2 m/s.
    let worst = 0;
    for(let i = 0; i < o.synopticPeriodDays * 24 * 4; i++){
      const w2 = WF.create({ seed: 1337 });
      worst = Math.max(worst, w2.state(i * 900).speedMs);
    }
    ok(worst < 12, 'the windiest moment in a whole period is ' + worst.toFixed(2) +
       ' m/s — a fresh breeze, never a gale');
  }

  //--- 4. IT REPEATS EXACTLY, which is what lets displacement() stay a bounded table ---------
  {
    const w = WF.create({ seed: 1337 });
    const P = o.synopticPeriodDays * 86400;
    for(const frac of [0, 0.137, 0.5, 0.912]){
      const t = frac * P;
      near(w.state(t + P).speedMs, w.state(t).speedMs, 1e-9,
           'the weather at ' + frac.toFixed(3) + ' of a period repeats one period later');
      near(w.state(t + P).dirDeg, w.state(t).dirDeg, 1e-9,
           '…and so does its bearing');
    }
  }

  //--- 5. ⚠⚠ THE ONE THAT MATTERS: THE FIELD ADVECTS AT THE WIND IT REPORTS, ON EVERY DAY ----
  //
  //The displacement table used to span ONE DAY and be reused for every day after it, on the
  //stated assumption that the mean wind repeats daily. The synoptic layer breaks that
  //assumption. Had the table not been widened to the period, day nine would have advected at
  //day one's weather forever while state() correctly reported the new wind — leaves leaning one
  //way and the field sweeping another, silently. That is the third time this repo has met this
  //shape (the cached table in setOptions, the frozen clock), so it is checked ACROSS DAYS.
  {
    const w = WF.create({ seed: 1337 });
    const advection = t => {
      const a = w.displacement(t), b = w.displacement(t + 1);
      return Math.hypot(b.x - a.x, b.z - a.z);
    };
    for(let d = 0; d < 12; d++){
      const t = d * 86400 + 14.5 * 3600;
      near(advection(t), w.state(t).speedMs, 0.05,
           'day ' + d + ': the field advects at the ' + w.state(t).speedMs.toFixed(2) +
           ' m/s it reports');
    }
    //And the BEARING too, on a day the synoptic offset has swung well off the prevailing one.
    let worstDay = 0, worstOff = 0;
    for(let d = 0; d < 12; d++){
      const off = Math.abs(w.state(d * 86400 + 14.5 * 3600).synopticDirDeg);
      if(off > worstOff){ worstOff = off; worstDay = d; }
    }
    const t = worstDay * 86400 + 14.5 * 3600;
    const a = w.displacement(t), b = w.displacement(t + 1);
    const bearing = (Math.atan2(-(b.x - a.x), -(b.z - a.z)) * 180 / Math.PI + 360) % 360;
    const st = w.state(t);
    ok(Math.abs(((bearing - st.dirDeg + 540) % 360) - 180) < 5,
       'day ' + worstDay + ' is swung ' + worstOff.toFixed(1) + '° off the prevailing bearing, ' +
       'and the field blows that way too (' + bearing.toFixed(1) + '° vs ' +
       st.dirDeg.toFixed(1) + '°)');
  }

  //--- 6. OFF MEANS OFF: the exactly-repeating day this file had before ----------------------
  //
  //A regression guard with teeth. Every plant law in this file was fitted against the old
  //behaviour, so `synopticAmp: 0` has to reproduce it to the last bit — not approximately.
  {
    const w = WF.create({ seed: 1337, synopticAmp: 0, synopticDirDeg: 0 });
    for(const t of [0, 3600, 14.5 * 3600, 5 * 86400 + 1234]){
      const st = w.state(t);
      near(st.synopticSpeedMul, 1, 0, 'synoptic off: the multiplier is exactly 1');
      near(w.state(t + 86400).speedMs, st.speedMs, 1e-12,
           'synoptic off: every day is identical again, exactly');
    }
    //…including the displacement table, which must collapse back to one day.
    const advection = t => {
      const a = w.displacement(t), b = w.displacement(t + 1);
      return Math.hypot(b.x - a.x, b.z - a.z);
    };
    near(advection(9 * 86400 + 14.5 * 3600), advection(14.5 * 3600), 1e-9,
         'synoptic off: day nine advects exactly like day zero');
  }

  //--- 7. THE HANDOVER. `the-cloud-factory` supplies state(t) and this layer vanishes ---------
  {
    const w = WF.create({ seed: 1337, state: t => ({
      dirDeg: 200, speedMs: 9, turbulenceIntensity: 0.2, gustFactor: 1.6,
      turbulenceScaleM: 60, hourOfDay: 12
    })});
    const st = w.state(4 * 86400);
    near(st.speedMs, 9, 1e-12, 'a driven state replaces the synoptic layer whole');
    ok(st.synopticSpeedMul === undefined,
       '…and nothing synoptic leaks into what the host supplied');
  }
}

console.log('the stylised character travels at the wind speed');
{
  //WindBendField needs THREE and a renderer; neither does any work for _styleWave, so a stub
  //is enough to drive the REAL function rather than a copy of its arithmetic.
  function V2(){ this.x = 0; this.y = 0; }
  V2.prototype.set = function(x, y){ this.x = x; this.y = y; return this; };
  function V3(){ this.x = 0; this.y = 0; this.z = 0; }
  V3.prototype.set = function(x, y, z){ this.x = x; this.y = y; this.z = z; return this; };
  const THREE = { Vector2: V2, Vector3: V3, Vector4: function(){},
    WebGLRenderTarget: function(){ this.texture = {}; },
    HalfFloatType: 1, RGFormat: 1, RGBAFormat: 2, LinearFilter: 1, ClampToEdgeWrapping: 1,
    RawShaderMaterial: function(o){ this.uniforms = o.uniforms; }, GLSL3: '300 es',
    Scene: function(){ this.add = function(){}; }, Mesh: function(){},
    PlaneGeometry: function(){}, Camera: function(){} };
  //Loaded the way this file loads every other module — `new Function` with ALand injected, not
  //`require`. WindBendField reaches for a free `ALand` and a free `THREE`, and a bare require()
  //gives it neither.
  ALand.runtime = ALand.runtime || {};
  ALand.runtime.shaders = ALand.runtime.shaders || { windLib: '// stub' };
  new Function('ALand', 'THREE',
    fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/shading/WindBendField.js'), 'utf8')
  )(ALand, THREE);
  const WBF = ALand.runtime.WindBendField;
  const T = 14 * 3600;

  for(const U of [2, 5.5, 20]){
    const wind = WF.create({ seed: 1337, daySpeedMs: U, calmSpeedMs: U * (1.2 / 5.5) });
    const f = new WBF({ renderer: null, wind: wind, resolution: 512, style: 'stylised' });
    const st = wind.state(T);
    for(const b of f.bands){
      b.plant.turbulenceScaleM = st.speedMs / b.plant.naturalHz;   //as update() does
      f._styleWave(T, b, st, f._bake);
      const w = f._bake.uWindStyleWave.value;
      const k = Math.hypot(w.y, w.z), omega = 2 * Math.PI * b.plant.naturalHz;
      near(omega / k, st.speedMs, 1e-6,
           U + ' m/s, ' + b.heightM + ' m band: the crest travels at the wind speed (' +
           (omega / k).toFixed(3) + ')');
      //…and DOWNWIND. A sign slip here reverses the wave and nothing else changes, which is
      //exactly the kind of fault that survives a screenshot.
      const travel = (Math.atan2(-w.y, -w.z) * 180 / Math.PI + 360) % 360;
      const flow = (Math.atan2(-Math.sin(st.dirDeg * Math.PI / 180),
                               -Math.cos(st.dirDeg * Math.PI / 180)) * 180 / Math.PI + 360) % 360;
      ok(Math.abs(((travel - flow + 540) % 360) - 180) < 0.5,
         U + ' m/s, ' + b.heightM + ' m band: it travels downwind, not against');
    }
  }

  //⚠ A LAG IS REAL SECONDS, WHATEVER THE CALENDAR SAYS — the same rule the convolution's taps
  //follow. An 8x world must not wave a tree eight times faster.
  {
    const w8 = WF.create({ seed: 1337, timeScale: 8 });
    const f8 = new WBF({ renderer: null, wind: w8, resolution: 512, style: 'stylised' });
    const st = w8.state(T), b = f8.bands[3];
    b.plant.turbulenceScaleM = st.speedMs / b.plant.naturalHz;
    const ph = [];
    for(const dReal of [0, 1]){ f8._styleWave(T + dReal * 8, b, st, f8._bake);
                                ph.push(f8._bake.uWindStyleWave.value.x); }
    near(ph[1] - ph[0], 2 * Math.PI * b.plant.naturalHz, 1e-6,
         'an 8x calendar advances the wave by one real second of phase, not eight');
  }

  //⚠ AND THE PHASE MUST ARRIVE WRAPPED. A raw f32 clock loses sub-second resolution within a
  //day of world time and the sway visibly freezes — the trap phases() exists for, and it
  //applies to one sinusoid just as much as to an advected lattice.
  {
    const w = WF.create({ seed: 1337 });
    const f = new WBF({ renderer: null, wind: w, resolution: 512, style: 'stylised' });
    const st = w.state(T), b = f.bands[0];
    b.plant.turbulenceScaleM = st.speedMs / b.plant.naturalHz;
    for(const days of [0, 1, 30, 365]){
      f._styleWave(T + days * 86400, b, st, f._bake);
      const p = f._bake.uWindStyleWave.value.x;
      ok(p >= 0 && p < 2 * Math.PI,
         'after ' + days + ' days the phase is still inside [0, 2pi) (' + p.toFixed(4) + ')');
    }
  }

  //Off is off, and it is the default — a world that never asks for the look pays nothing.
  {
    const w = WF.create({ seed: 1337 });
    const f = new WBF({ renderer: null, wind: w, resolution: 512 });
    ok(f.style === 'physical', 'the physical model is the default');
    ok(f._bake.uWindStyleAmp.value === 0, 'the stylised amplitude starts at zero');
  }
}

//--- 8. the CPU and the GPU must be the same file ----------------------------------------
//
//THIS IS THE CHEAPEST CHECK IN THE SUITE AND THE ONE WITH THE WORST FAILURE MODE. glsl/wind/
//wind.glsl is compiled into runtime/shading/wind-shaders.js by create-shader.py, which is a
//MANUAL step. If the two drift, the browser runs an older program than the repo contains: a
//plant bends one way on screen and a different way in whatever the CPU is deciding, every test
//keeps passing, and nothing anywhere says so.
console.log('the shader twin is current');
{
  const glslPath = path.join(ROOT, 'src/glsl/wind/wind.glsl');
  const genPath  = path.join(ROOT, 'src/js/runtime/shading/wind-shaders.js');
  const glsl = fs.readFileSync(glslPath, 'utf8');
  let gen = '';
  try { gen = fs.readFileSync(genPath, 'utf8'); } catch(e){ /* reported below */ }

  ok(gen.length > 0, 'wind-shaders.js exists (generated by create-shader.py)');
  if(gen){
    const m = /ALand\.runtime\.shaders\.windLib\s*=\s*\[/.exec(gen);
    ok(!!m, 'wind-shaders.js declares ALand.runtime.shaders.windLib');
    if(m){
      let i = gen.indexOf('[', m.index + m[0].length - 1), depth = 0, j = i;
      for(; j < gen.length; j++){
        if(gen[j] === '[') depth++;
        else if(gen[j] === ']' && --depth === 0) break;
      }
      const quoted = gen.slice(i + 1, j).match(/'((?:\\.|[^'\\])*)'/g) || [];
      const out = quoted
        .map(q => q.slice(1, -1).replace(/\\\\/g, '\u0000').replace(/\\'/g, "'").replace(/\u0000/g, '\\'))
        .map(s => s.trim()).filter(s => s !== '');
      const src = glsl.split('\n').map(s => s.trim()).filter(s => s !== '');
      let diff = -1;
      for(let k = 0; k < Math.max(src.length, out.length); k++)
        if(src[k] !== out[k]){ diff = k; break; }
      ok(diff === -1, 'wind.glsl → wind-shaders.js is CURRENT (' + src.length + ' lines)' +
         (diff === -1 ? '' : ' — STALE at source line ' + (diff + 1) +
          ': ' + JSON.stringify(src[diff] ?? '<eof>') + ' vs ' + JSON.stringify(out[diff] ?? '<eof>')));
    }
  }

  //The four constants of the tip-travel law exist in BOTH files, and a refit that touches one
  //and forgets the other is exactly the drift this section is for. Read them out of the GLSL
  //and check them against the JS's own behaviour rather than against a copy of the numbers.
  function glslDefine(name){
    const m = new RegExp('#define\\s+' + name + '\\s+(-?[0-9.]+)').exec(glsl);
    return m ? parseFloat(m[1]) : NaN;
  }
  //The hierarchy's four constants live in BOTH files too, and a refit that touches one and
  //forgets the other is exactly the drift section 8 exists for. Checked against the JS's own
  //BEHAVIOUR rather than against a second copy of the numbers.
  {
    const lf = glslDefine('WIND_LEAF_FRAC'), lmin = glslDefine('WIND_LEAF_MIN');
    const lmax = glslDefine('WIND_LEAF_MAX');
    const hlo = glslDefine('WIND_HIER_LO'), hhi = glslDefine('WIND_HIER_HI');
    ok(!isNaN(lf) && !isNaN(lmin) && !isNaN(lmax) && !isNaN(hlo) && !isNaN(hhi),
       'wind.glsl defines the five hierarchy constants');
    for(const h of [0.3, 1.5, 4, 17, 40]){
      near(WF.leafScaleForHeight(h), Math.min(lmax, Math.max(lmin, h * lf)), 1e-12,
           'GLSL and JS agree on leaf scale at h=' + h);
      const t = Math.min(1, Math.max(0, (h - hlo) / (hhi - hlo)));
      near(WF.hierarchyForHeight(h), t * t * (3 - 2 * t), 1e-12,
           'GLSL and JS agree on the hierarchy blend at h=' + h);
    }
  }

  const gTip = glslDefine('WIND_TIP_AT_1M'), gPow = glslDefine('WIND_TIP_POWER');
  const gRef = glslDefine('WIND_DRAG_REF'),  gSat = glslDefine('WIND_TIP_SAT');
  ok(!isNaN(gTip) && !isNaN(gPow) && !isNaN(gRef) && !isNaN(gSat),
     'wind.glsl defines the four tip-travel constants');
  for(const h of [0.3, 1.5, 15]){
    for(const drag of [1, 25, 400]){
      const raw = 1 * gTip * Math.pow(Math.max(h, 0.02), gPow) * (drag / gRef);
      const shader = raw <= 0 ? 0 : raw / (1 + raw / gSat);
      near(WF.swayFrac(drag, h, 1), shader, 1e-12,
           'GLSL and JS agree on tip travel at h=' + h + ' drag=' + drag);
    }
  }
}

console.log('');
console.log(fail === 0 ? '  ' + pass + ' checks passed.' : '  ' + fail + ' FAILED of ' + (pass + fail));
process.exitCode = fail ? 1 : 0;
