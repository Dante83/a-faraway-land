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

console.log('');
console.log(fail === 0 ? '  ' + pass + ' checks passed.' : '  ' + fail + ' FAILED of ' + (pass + fail));
process.exitCode = fail ? 1 : 0;
