//wind-voice.test — wind as statistics: does the model say what the physics says?
//
//WindVoice builds a TextureStats descriptor from aeroacoustics instead of from a recording.
//That means there is no recording to compare against, and the temptation is to assert that
//the numbers are the numbers — which tests nothing. So the assertions here are of two kinds,
//and only the second kind is worth much:
//
//  ① LAWS. The Strouhal peak must land at 0.2·U/d, the level must scale as U^speedExp, the
//     descriptor must stay finite from a dead calm to a hurricane. These are arithmetic and
//     they catch the transcription slips.
//
//  ② THE ROUND TRIP, which is the real one. Synthesise audio from the descriptor the way
//     SourceVoice does — noise → bandpass bank → per-band envelope — then push that audio
//     back through a-land's OWN analyseStat and check the statistics that come out are the
//     ones that went in. That is an end-to-end proof of three separate things at once:
//       · the model is self-consistent (a descriptor that cannot be re-measured is wrong),
//       · a-land's ERB bank and echo's still agree (they are deliberately separate copies;
//         the texture-synth suite's header warns they must not drift),
//       · the COMPRESS convention is applied in the right direction. Get that backwards and
//         every level is raised to 3.33 instead of 0.3, which sounds like a tuning problem
//         for a long time before it looks like a bug.
//
//⚠ ABSOLUTE VALUES DO NOT SURVIVE THE ROUND TRIP AND ARE NOT ASSERTED. The analysis chain
//has gains of its own — a 30 Hz envelope follower, the filter Q, the decimation — so what
//comes back is the same SHAPE at a different scale. Asserting the scale would be asserting
//the analysis chain's gain, which is not what this model claims. Shapes and orderings are.
//
//Run: node tests/test-wind-sound/wind-voice.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const ECHO_ROOT = path.resolve(ROOT, '../echo-engine');

const ALand = {};
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/objects/TextureAnalysis.js'), 'utf8'))(ALand);
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/core/acoustics.js'), 'utf8'))(ALand);
const TA = ALand.runtime.TextureAnalysis;
const AC = ALand.core.acoustics;

const Echo = { core: {}, runtime: {} };
['core/medium/material-absorption.js', 'core/texture/TextureStats.js', 'core/texture/WindVoice.js']
  .forEach(f => new Function('Echo', fs.readFileSync(path.resolve(ECHO_ROOT, 'src/js', f), 'utf8'))(Echo));
const TX = Echo.core.texture;
const W = Echo.core.texture;          //WindVoice attaches to the same namespace
const MED = Echo.core.medium;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function approx(a, b, tol, msg){ ok(Math.abs(a - b) <= tol, msg + ' (got ' + a + ', wanted ' + b + '±' + tol + ')'); }
function section(t){ console.log('\n' + t); }
function note(m){ if(process.env.WV_VERBOSE) console.log('    · ' + m); }
function lcg(seed){ let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

const NEEDLE = AC.TABLE.needleleaf.wind;
const BROAD  = AC.TABLE.broadleaf.wind;
const GRASS  = AC.TABLE.grass.wind;

//--- ① the laws ----------------------------------------------------------------------------
section('the Strouhal law');
{
  //f = St·U/d. A 1.2 mm needle at 5.5 m/s: 0.2 × 5.5 / 0.0012 = 917 Hz.
  approx(W.strouhalHz(1.2, 5.5), 916.67, 0.5, 'a 1.2 mm needle sheds at ~917 Hz in a 5.5 m/s breeze');
  approx(W.strouhalHz(1.2, 12.0), 2000, 1, '…and at 2 kHz in a 12 m/s gale');
  //THE PITCH RISES WITH THE WIND — linearly, and that is the effect the whole model exists
  //to deliver. A recording pitched by a gain envelope cannot do this.
  const lo = W.strouhalHz(NEEDLE.dMm, 3), hi = W.strouhalHz(NEEDLE.dMm, 12);
  approx(hi / lo, 4.0, 1e-9, 'the tone is exactly linear in wind speed (4× the speed, 4× the pitch)');
  //A trunk sheds below hearing, which is why `wood` is all floor and no tone.
  ok(W.strouhalHz(AC.TABLE.wood.wind.dMm, 5.5) < 25, 'a 60 mm trunk sheds below hearing (' +
     W.strouhalHz(AC.TABLE.wood.wind.dMm, 5.5).toFixed(0) + ' Hz)');
  //peakHz refuses to name a peak for a row that is essentially all contact — a confident
  //number there would be a lie.
  ok(W.peakHz(NEEDLE, 5.5) > 0, 'a needleleaf row has an audible peak');
  ok(W.peakHz(AC.TABLE.rock.wind, 5.5) === null, 'a rock row has none, and says so rather than inventing one');
}

section('the speed law');
{
  //Pressure ∝ U^speedExp. Measured on the descriptor, which means measured THROUGH the
  //compression — so the exponent has to be divided back out, and if COMPRESS were applied in
  //the wrong direction this is the assertion that fails.
  [NEEDLE, BROAD, GRASS].forEach(row => {
    const a = W.descriptor(row, { speedMs: 4, nBands: 24 });
    const b = W.descriptor(row, { speedMs: 8, nBands: 24 });
    const C = TX.COMPRESS;
    //Total linear amplitude = (Σ mean^(1/C)² )^½ … but per-band is enough and less noisy:
    //take the band that carries the most energy and undo the compression on it.
    let bi = 0; for(let i = 1; i < 24; i++) if(a.mean[i] > a.mean[bi]) bi = i;
    const ratio = Math.pow(b.mean[bi], 1 / C) / Math.pow(a.mean[bi], 1 / C);
    //Doubling the speed also MOVES the peak, so the same band is no longer the peak band —
    //compare total energy instead, which is what the ear integrates anyway.
    const tot = d => { let s = 0; for(let i = 0; i < d.mean.length; i++){ const A = Math.pow(d.mean[i], 1 / C); s += A * A; } return Math.sqrt(s); };
    approx(Math.log2(tot(b) / tot(a)), row.speedExp, 0.02,
           'doubling the wind raises the level by exactly speedExp octaves');
    ok(ratio > 1, 'and it is louder, not quieter');
  });
  //A dipole tone steepens faster than contact rustle, which is why a pine wood "gets up" and
  //an oak wood merely gets busier.
  ok(NEEDLE.speedExp > BROAD.speedExp, 'the tonal row is the steeper one in speed');
}

section('the descriptor stays finite');
{
  //Dead calm, a hurricane, a zero, a negative, a NaN. Every one of these has to produce a
  //usable descriptor, because the alternative is a NaN in a gain — which is SILENCE with
  //nothing in any console, the failure mode this whole subsystem is most prone to.
  [0, -1, 0.001, 1, 5.5, 40, 200, NaN, undefined].forEach(U => {
    const d = W.descriptor(NEEDLE, { speedMs: U, nBands: 12 });
    let bad = 0;
    d.mean.forEach(v => { if(!isFinite(v)) bad++; });
    d.std.forEach(v => { if(!isFinite(v)) bad++; });
    d.corr.forEach(v => { if(!isFinite(v) || v < 0 || v > 1) bad++; });
    d.mod.forEach(r => r.forEach(v => { if(!isFinite(v)) bad++; }));
    ok(bad === 0, 'speed ' + U + ' gives a finite descriptor');
    ok(TX.statsValid(d), 'speed ' + U + ' gives a descriptor TextureStats will accept');
  });
}

section('retune is in-place and allocation-free');
{
  //This runs once per block per live voice. A per-block allocation is a per-block GC pause in
  //the one place a glitch is audible, and changing the band count would desynchronise the
  //descriptor from a filter bank that was already built from it.
  const d = W.descriptor(NEEDLE, { speedMs: 3, nBands: 16 });
  const bands = d.bands, mean = d.mean, mod0 = d.mod[0];
  const before = d.mean.slice();
  W.retune(d, NEEDLE, { speedMs: 11 });
  ok(d.bands === bands, 'retune does not replace the band list the filter bank was built from');
  ok(d.mean === mean, 'retune writes into the same mean array');
  ok(d.mod[0] === mod0, 'retune writes into the same mod rows');
  ok(d.mean.length === 16, 'and the band count is unchanged');
  let moved = 0; for(let i = 0; i < 16; i++) if(Math.abs(d.mean[i] - before[i]) > 1e-9) moved++;
  ok(moved > 8, 'and it actually retuned (' + moved + '/16 bands moved)');
}

section('the LOD knob');
{
  //Band count is the cost knob: each stat voice is nBands biquads plus nBands gains, so a
  //distant cluster voice runs 8 where a near one runs 24. The SHAPE has to survive that, or
  //a tree changes character as you walk toward it.
  const near = W.descriptor(NEEDLE, { speedMs: 6, nBands: 24 });
  const far  = W.descriptor(NEEDLE, { speedMs: 6, nBands: 8 });
  ok(far.bands.length === 8 && far.mod[0].length === near.mod[0].length, '8-band descriptor is well-formed');
  const cen = d => { let n = 0, s = 0; for(let i = 0; i < d.bands.length; i++){ const a = Math.pow(d.mean[i], 1 / TX.COMPRESS); n += a * Math.log2(d.bands[i].fc); s += a; } return n / s; };
  approx(cen(far), cen(near), 0.5, 'the spectral centroid survives dropping to 8 bands (within half an octave)');
}

//--- ② the round trip ----------------------------------------------------------------------

//Synthesise the way SourceVoice._buildStatGraph does: ONE looping noise source through a bank
//of bandpass filters, each scaled by its generated envelope. Deliberately the same structure
//and the same filter (TX.Biquad is the RBJ bandpass Web Audio uses), because a round trip
//through a DIFFERENT synthesis would be testing something nobody ships.
function synthesise(desc, seconds, sampleRate, seed){
  //A bandpass above Nyquist is not a filter, it is a NaN generator, and it fails silently
  //into the audio rather than at the call. Fail here instead.
  const top = desc.bands[desc.bands.length - 1].fc;
  if(top >= sampleRate * 0.5) throw new Error('band ' + top + ' Hz is above Nyquist at ' + sampleRate);
  const rnd = lcg(seed || 7);
  const n = Math.floor(seconds * sampleRate);
  const nb = desc.bands.length;
  const gen = TX.generator(desc, { rng: rnd });

  const filters = [];
  for(let b = 0; b < nb; b++) filters.push(new TX.Biquad(desc.bands[b].fc, desc.bands[b].q, sampleRate));

  const envRate = desc.envRate;
  const block = 256;
  const scratch = []; for(let b = 0; b < nb; b++) scratch.push(new Float32Array(block));

  const out = new Float32Array(n);
  const cur = new Float32Array(nb), nxt = new Float32Array(nb);
  const perEnv = sampleRate / envRate;        //audio samples per envelope sample
  let envIdx = block, envPos = 0;

  for(let i = 0; i < n; i++){
    //Advance the envelope on its own clock, linearly interpolated between samples the way
    //setValueCurveAtTime does. Holding instead of interpolating puts a step at 400 Hz into
    //every band, which the analysis then reads as modulation energy that was never generated.
    if(envPos <= 0){
      if(envIdx >= block){ gen.fillBlock(scratch); envIdx = 0; }
      for(let b = 0; b < nb; b++){ cur[b] = nxt[b]; nxt[b] = scratch[b][envIdx]; }
      envIdx++; envPos = perEnv;
    }
    const t = 1 - envPos / perEnv;
    const white = rnd() * 2 - 1;
    let acc = 0;
    for(let b = 0; b < nb; b++) acc += filters[b].step(white) * (cur[b] + (nxt[b] - cur[b]) * t);
    out[i] = acc;
    envPos--;
  }
  return out;
}

//⚠ A SECOND INSTRUMENT, BECAUSE THE FIRST ONE CANNOT SEE THIS. `analyseStat` smooths each
//band with a 30 Hz one-pole envelope follower (TextureAnalysis.js:222) — which is exactly the
//right choice for the textures it was written for, and exactly the wrong one for measuring a
//CONTACT RATE that sits at 25 Hz. It attenuates an oak's rhythm hard and a palm's 9 Hz barely
//at all, so it SQUASHES the very difference under test: the descriptors are 1.20 octaves
//apart and the round trip reports 0.16. That is the instrument, not the model, and reading it
//the other way would have meant "concluding contactHz does nothing" from a measurement that
//could not have shown it doing anything.
//
//So: measure the rendered audio's broadband envelope directly, with a follower fast enough to
//pass the band in question. Rectify → one-pole at 200 Hz → decimate → RMS per modulation rate.
function rhythmOf(audio, sr, rates){
  const cut = Math.exp(-2 * Math.PI * 200 / sr);
  const dec = Math.max(1, Math.floor(sr / 400)), envRate = sr / dec;
  const n = Math.floor(audio.length / dec), env = new Float32Array(n);
  let y = 0, o = 0;
  for(let i = 0; i < audio.length; i++){
    const v = Math.abs(audio[i]);
    y = v + cut * (y - v);
    if(i % dec === 0 && o < n) env[o++] = y;
  }
  let mean = 0; for(let i = 0; i < n; i++) mean += env[i]; mean /= n;
  let num = 0, den = 0;
  for(const r of rates){
    const f = new TX.Biquad(Math.min(r, envRate * 0.45), 1.2, envRate);
    let acc = 0;
    for(let i = 0; i < n; i++){ const m = f.step(env[i] - mean); acc += m * m; }
    const rms = Math.sqrt(acc / n);
    num += rms * Math.log2(r); den += rms;
  }
  return num / den;
}

//Energy-weighted centroid of a band spectrum, in log2(Hz) — the one summary that survives an
//unknown overall gain, which is exactly the situation a round trip leaves us in.
function specCentroid(bands, mean, compress){
  let num = 0, den = 0;
  for(let i = 0; i < bands.length; i++){
    const a = compress ? Math.pow(mean[i], 1 / compress) : mean[i];
    num += a * Math.log2(bands[i].fc); den += a;
  }
  return num / den;
}
//The same idea on the rate axis: where in modulation rate does a row's fluctuation sit?
function modCentroid(rates, mod){
  let num = 0, den = 0;
  for(let b = 0; b < mod.length; b++)
    for(let m = 0; m < rates.length; m++){ num += mod[b][m] * Math.log2(rates[m]); den += mod[b][m]; }
  return num / den;
}

section('the round trip: synthesise, then measure with a-land\'s own analysis');
{
  //⚠ 44.1 kHz, AND THE RATE IS LOAD-BEARING TWICE OVER. analyseStat builds its bank as
  //erbBands(n, 50, min(12000, sampleRate·0.45)), so at 22 kHz its top band lands at 9.9 kHz
  //while the descriptor's is at 12 kHz — different banks, and every statistic then describes
  //a different recording. Worse, a 12 kHz bandpass at a 22 kHz rate is ABOVE NYQUIST, and the
  //RBJ biquad returns NaN for it: the first version of this test synthesised silence-shaped
  //NaN and the failure read as "the model is wrong" rather than "the rate is too low".
  const SR = 44100, SEC = 6;
  const made = {};
  ['needleleaf', 'broadleaf', 'palm'].forEach(name => {
    const row = AC.TABLE[name].wind;
    //fluctHz is the source's own response rate. A 15 m tree rings near 0.35 Hz; the value is
    //a-land's naturalHzForHeight in the real consumer, passed in here so echo stays free of it.
    const desc = W.descriptor(row, { speedMs: 7, turbulence: 0.23, fluctHz: 0.4, nBands: 24 });
    const audio = synthesise(desc, SEC, SR, name === 'needleleaf' ? 11 : 12);
    const back = TA.analyseStat(audio, SR);
    ok(!!back, name + ': the synthesis is analysable at all');
    made[name] = { desc, back, audio };
  });

  //THE BANDS MUST BE THE SAME BANDS. a-land's erbBands and echo's are separate copies, and
  //statistics measured through one bank and reproduced through the other describe a different
  //recording. texture-synth.test.js pins them; this asserts it still holds where it matters.
  const n = made.needleleaf;
  ok(n.back.bands.length === n.desc.bands.length, 'analysis and synthesis agree on band count');
  let maxdf = 0;
  for(let i = 0; i < n.back.bands.length; i++)
    maxdf = Math.max(maxdf, Math.abs(n.back.bands[i].fc - n.desc.bands[i].fc));
  ok(maxdf < 1e-6, 'and on every centre frequency (worst ' + maxdf.toExponential(1) + ' Hz)');

  //① THE SPECTRUM SURVIVES. The pine's peak is up at 0.2·7/0.0012 ≈ 1167 Hz; the oak's tonal
  //part is down at 350 Hz and mostly drowned by its own broadband floor. So the pine must
  //come back BRIGHTER, and by a clear margin rather than a coin-flip one.
  const cN = specCentroid(n.back.bands, n.back.mean, TA.COMPRESS);
  const cB = specCentroid(made.broadleaf.back.bands, made.broadleaf.back.mean, TA.COMPRESS);
  note('analysed spectral centroid: pine ' + cN.toFixed(3) + ', oak ' + cB.toFixed(3) + ' log2 Hz');
  ok(cN > cB + 0.5, 'the pine analyses brighter than the oak by over half an octave (' +
     cN.toFixed(2) + ' vs ' + cB.toFixed(2) + ' log2 Hz)');

  //And it lands near where the model put it, not merely on the correct side.
  const want = specCentroid(n.desc.bands, n.desc.mean, TX.COMPRESS);
  approx(cN, want, 1.2, 'the pine\'s analysed centroid is within an octave-ish of the descriptor\'s');

  //② THE SKEW SURVIVES, which is the part that carries "rustle" and the part a spectrum-only
  //model would lose entirely. Broadleaf is authored at rustle 0.85 against needleleaf's 0.15,
  //so the analysed envelope must come back more positively skewed.
  const meanOf = a => a.reduce((x, y) => x + y, 0) / a.length;
  const sN = meanOf(n.back.skew), sB = meanOf(made.broadleaf.back.skew);
  note('analysed envelope skew: pine ' + sN.toFixed(4) + ', oak ' + sB.toFixed(4));
  //⚠ A MARGIN, NOT A SIGN, AND THE MARGIN WAS MEASURED. Deleting the skew term outright and
  //re-running still leaves the oak ahead of the pine (−0.52 vs +0.19): the modulation spectrum
  //alone skews an envelope a little, so `sB > sN` passes on a model with no rustle in it at
  //all. It is 1.65 apart with the term and 0.71 without, so 1.0 is what actually discriminates.
  ok(sB - sN > 1.0, 'the oak analyses over 1.0 more positively skewed than the pine (' +
     sB.toFixed(3) + ' vs ' + sN.toFixed(3) + ') — the rustle is really in there');

  //③ THE MODULATION RATE SURVIVES. This is where the two rows differ most: the pine's
  //fluctuation sits at the plant's own sway rate, the oak's up at leaf-slap rates.
  const mN = modCentroid(n.back.modRates, n.back.mod);
  const mB = modCentroid(made.broadleaf.back.modRates, made.broadleaf.back.mod);
  //THE PALM, through the same round trip — the proof that `contactHz` is audible rather than
  //merely a number in a table. It shares the oak's spectrum almost exactly, so if it survives
  //analysis as a DIFFERENT texture it can only be the rhythm doing it.
  const mP = modCentroid(made.palm.back.modRates, made.palm.back.mod);
  const cP = specCentroid(made.palm.back.bands, made.palm.back.mean, TA.COMPRESS);
  note('analysed modulation centroid: pine ' + mN.toFixed(3) + ', oak ' + mB.toFixed(3) + ' log2 Hz');
  note('audio rms: pine ' + Math.sqrt(n.audio.reduce((a,b)=>a+b*b,0)/n.audio.length).toFixed(4) +
       ', oak ' + Math.sqrt(made.broadleaf.audio.reduce((a,b)=>a+b*b,0)/made.broadleaf.audio.length).toFixed(4) +
       ' over ' + n.audio.length + ' samples');
  ok(mB > mN, 'the oak fluctuates faster than the pine (' + mB.toFixed(2) + ' vs ' +
     mN.toFixed(2) + ' log2 Hz) — a busy crackle against a slow hiss');
  note('palm: analysed spectrum ' + cP.toFixed(3) + ' (oak ' + cB.toFixed(3) +
       '), rhythm ' + mP.toFixed(3) + ' (oak ' + mB.toFixed(3) + ')');
  ok(Math.abs(cP - cB) < 0.35, 'the palm analyses at nearly the oak\'s brightness (' +
     Math.abs(cP - cB).toFixed(2) + ' octaves apart)');
  //What analyseStat can resolve, given its own 30 Hz follower — small, and honestly labelled.
  ok(mB - mP > 0.08, 'analyseStat sees the palm as slower, but only just (' + (mB - mP).toFixed(2) +
     ' octaves) — its 30 Hz follower eats most of the oak\'s 25 Hz lobe');
  //And what is really in the audio, measured with a follower that can pass it.
  const rB = rhythmOf(made.broadleaf.audio, SR, TX.MOD_RATES);
  const rP = rhythmOf(made.palm.audio, SR, TX.MOD_RATES);
  note('rendered rhythm (200 Hz follower): oak ' + rB.toFixed(3) + '  palm ' + rP.toFixed(3));
  //⚠ THREE NUMBERS FOR ONE EFFECT, AND EACH STEP DOWN HAS A CAUSE. The descriptor says the
  //oak and the palm are 1.20 octaves apart in rhythm. The rendered audio, measured with a
  //follower fast enough to pass both, says 0.40. analyseStat says 0.16.
  //
  //  1.20 -> 0.40  the CARRIER has its own envelope. A band of filtered noise fluctuates at
  //                roughly its own bandwidth whatever you multiply it by, and that intrinsic
  //                modulation is broadband and identical in both rows — so it lands on top of
  //                each and drags both centroids toward it. That is a property of noise-carrier
  //                synthesis, not a fault, and it means contactHz is a strong lever on the
  //                descriptor and a moderate one on the ear.
  //  0.40 -> 0.16  analyseStat's own 30 Hz envelope follower, which attenuates the oak's 25 Hz
  //                lobe far more than the palm's 9 Hz one.
  //
  //0.25 is asserted because 0.40 is what the chain delivers; expecting the descriptor's 1.20
  //at the far end would be expecting the measurement to un-do the physics of its own carrier.
  ok(rB - rP > 0.25, 'and in the RENDERED AUDIO the oak really does rush where the palm ' +
     'clatters (' + (rB - rP).toFixed(2) + ' octaves) — contactHz is a sound, not a number');
}

section('the rows say different things (and foliage sits between them)');
{
  const at = (row) => W.descriptor(row, { speedMs: 7, turbulence: 0.23, fluctHz: 0.4, nBands: 24 });
  const dN = at(NEEDLE), dB = at(BROAD), dF = at(AC.TABLE.foliage.wind);
  const cN = specCentroid(dN.bands, dN.mean, TX.COMPRESS);
  const cB = specCentroid(dB.bands, dB.mean, TX.COMPRESS);
  const cF = specCentroid(dF.bands, dF.mean, TX.COMPRESS);
  ok(cN > cB, 'needleleaf is the brighter descriptor');
  ok(cF > cB && cF < cN, 'foliage sits between the two, so an unauthored world is plausible rather than confidently wrong');
  ok(dN.skew[0] < dB.skew[0], 'and needleleaf is the less skewed one');
  ok(dN.corr[0] > dB.corr[0], 'a tonal canopy is more common-mode: gusts move every band of it together');
}

section('a palm is a third thing, and the rhythm is what says so');
{
  //⚠ THE MEASUREMENT THAT FOUND THE HOLE. `contactHz` was a hardcoded 25 for every row, so
  //every row had its own spectrum and they all shared one rhythm. Asked what a palm sounds
  //like, the model could only answer "a slightly darker oak" — and not even that: measured,
  //the two land 0.02 octaves apart in spectral centroid, because at rustle 0.8 the broadband
  //floor swamps the Strouhal peak completely. The spectrum is NOT where a palm differs.
  const at = c => W.descriptor(MED.windFor(c), { speedMs: 8, turbulence: 0.23, fluctHz: 0.5, nBands: 24 });
  const oak = at('broadleaf'), palm = at('palm');
  const sc = d => specCentroid(d.bands, d.mean, TX.COMPRESS);
  const mc = d => modCentroid(d.modRates, d.mod);
  note('oak  spectrum 2^' + sc(oak).toFixed(2) + '  rhythm 2^' + mc(oak).toFixed(2));
  note('palm spectrum 2^' + sc(palm).toFixed(2) + '  rhythm 2^' + mc(palm).toFixed(2));
  ok(Math.abs(sc(oak) - sc(palm)) < 0.35,
     'oak and palm are near-identical in SPECTRUM (' + Math.abs(sc(oak) - sc(palm)).toFixed(2) +
     ' octaves) — which is why a spectrum-only model could not tell them apart');
  ok(mc(oak) - mc(palm) > 0.8,
     'but over an octave apart in RHYTHM (' + (mc(oak) - mc(palm)).toFixed(2) +
     ') — an oak rushes, a palm clatters');

  //And the knob is real: change only contactHz and only the rhythm moves.
  const row = MED.windFor('palm');
  const fast = W.descriptor({ dMm: row.dMm, spreadOct: row.spreadOct, rustle: row.rustle,
                              tilt: row.tilt, level0: row.level0, speedExp: row.speedExp,
                              contactHz: 40 },
                            { speedMs: 8, turbulence: 0.23, fluctHz: 0.5, nBands: 24 });
  ok(Math.abs(sc(fast) - sc(palm)) < 0.02, 'contactHz leaves the spectrum alone');
  //1.0, not 1.5: a 2.15-octave move in the PARAMETER gives 1.29 octaves in the measured
  //centroid, because the lobe has width and the flow lobe pulls against it. Still decisive —
  //if contactHz were ignored the difference would be exactly zero.
  ok(mc(fast) - mc(palm) > 1.0, 'and moves the rhythm on its own (' +
     (mc(fast) - mc(palm)).toFixed(2) + ' octaves)');
}

section('every surface type produces a usable voice');
{
  //Including the quiet ones. A row whose level0 is 0.08 must still make a valid descriptor —
  //"nearly silent" is a level, not an exception, and a special case here would be a hole.
  let bad = [];
  AC.SURFACE_TYPES.forEach(t => {
    const d = W.descriptor(MED.windFor(t), { speedMs: 9, turbulence: 0.2, fluctHz: 1.5, nBands: 12 });
    if(!TX.statsValid(d)) bad.push(t);
  });
  ok(bad.length === 0, 'all ' + AC.SURFACE_TYPES.length + ' surface types' + (bad.length ? ' — failed: ' + bad : ''));
  //windFor never returns null: an unknown surface gets the default row, because a wind voice
  //with no parameters is a crash and a wind voice with the wrong parameters is only a sound.
  ok(!!MED.windFor('a-surface-nobody-defined'), 'an unknown surface falls back rather than throwing');
  //Rock really is nearly silent next to a canopy — the honest part of the taxonomy.
  const q = W.descriptor(MED.windFor('rock'), { speedMs: 9, nBands: 12 });
  const l = W.descriptor(MED.windFor('broadleaf'), { speedMs: 9, nBands: 12 });
  const tot = d => { let s = 0; for(let i = 0; i < d.mean.length; i++){ const a = Math.pow(d.mean[i], 1 / TX.COMPRESS); s += a * a; } return Math.sqrt(s); };
  ok(tot(l) > tot(q) * 5, 'bare rock is far quieter than a canopy in the same wind (' +
     (tot(l) / tot(q)).toFixed(1) + '×) — the gaps that whistle are authored, not modelled');
}

console.log('\n' + (fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
