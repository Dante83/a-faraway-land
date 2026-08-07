//texture-synth.test — endless audio: the grain graph and the statistical texture.
//
//These make a 12-second wind recording run forever without repeating. Both are OFFLINE
//analysis in a-land feeding a PURE rules/DSP module in echo, so both halves are testable
//without an AudioContext — which is the whole reason they were split that way.
//
//What is load-bearing here:
//  · The walk must never emit an out-of-range grain index. echo hands it straight to
//    BufferSource.start(when, offset) — an offset past the buffer plays SILENCE, so a bad
//    index is a hole in the ambience with nothing in any console to explain it.
//  · The walk must not stutter or self-loop. A graph that can pick the grain it is already
//    on will, within a minute, find a two-grain cycle and sit in it — which sounds exactly
//    like the loop the whole feature exists to avoid.
//  · The two ERB filterbanks (a-land's analysis, echo's synthesis) must be IDENTICAL. They
//    are deliberately separate copies so a-land does not depend on echo's load order; if they
//    drift, statistics measured through one bank and reproduced through the other describe a
//    different recording, and nothing anywhere errors.
//
//Run: node tests/test-sound/texture-synth.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const ECHO_ROOT = path.resolve(ROOT, '../echo-engine');

const ALand = {};
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/objects/TextureAnalysis.js'), 'utf8'))(ALand);
const TA = ALand.runtime.TextureAnalysis;

const Echo = { core: {}, runtime: {} };
['core/texture/GrainGraph.js', 'core/texture/TextureStats.js']
  .forEach(f => new Function('Echo', fs.readFileSync(path.resolve(ECHO_ROOT, 'src/js', f), 'utf8'))(Echo));
const TX = Echo.core.texture;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function eq(a, b, msg){ ok(JSON.stringify(a) === JSON.stringify(b), msg + ' (got ' + JSON.stringify(a) + ')'); }
function approx(a, b, tol, msg){ ok(Math.abs(a - b) <= tol, msg + ' (got ' + a + ', wanted ' + b + '±' + tol + ')'); }

//A deterministic rng, so every assertion below is about POLICY and not about luck.
function lcg(seed){
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

//--- synthetic material -------------------------------------------------------------------
//A "rain-like" texture: broadband noise amplitude-modulated at a few Hz, plus a slow swell.
//Statistically stationary, which is exactly the case both modes are built for.
function rainLike(sec, rate, seed){
  const rnd = lcg(seed || 1), n = Math.floor(sec * rate), out = new Float32Array(n);
  let lp = 0;
  for(let i = 0; i < n; i++){
    const t = i / rate;
    const mod = 0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t) * Math.sin(2 * Math.PI * 0.4 * t);
    const white = rnd() * 2 - 1;
    lp = lp * 0.6 + white * 0.4;              //tilt the spectrum so bands differ from each other
    out[i] = (white * 0.5 + lp * 0.5) * mod * 0.3;
  }
  return out;
}

//--- 1: grain analysis produces a well-formed table ---------------------------------------
{
  const RATE = 22050;
  const desc = TA.analyseGrain(rainLike(4, RATE), RATE);
  ok(!!desc, 'a 4-second recording yields a graph');
  eq(desc.kind, 'grain', 'kind');
  ok(desc.count > 50, 'plenty of grains (' + desc.count + ')');
  eq(desc.k, TA.GRAIN_K, 'k neighbours per grain');
  eq(desc.neighbours.length, desc.count * desc.k, 'the table is exactly count×k');
  approx(desc.hopMs, desc.grainMs / 2, 0.01, 'grains overlap by half — two Hann windows at 50% sum flat');

  //Every stored neighbour is either a real grain or the -1 pad. This is the one that would
  //produce silent holes at runtime.
  let bad = 0, self = 0, pads = 0;
  for(let i = 0; i < desc.neighbours.length; i++){
    const v = desc.neighbours[i];
    if(v === -1){ pads++; continue; }
    if(v < 0 || v >= desc.count) bad++;
    if(v === Math.floor(i / desc.k)) self++;
  }
  eq(bad, 0, 'no out-of-range neighbour index');
  eq(self, 0, 'no grain lists ITSELF as a neighbour — that would be a stutter');
  eq(pads, 0, 'a recording this long fills every slot');

  //A weight of 0 means "never draw this", so a valid neighbour must never carry one.
  let zeroWeighted = 0;
  for(let i = 0; i < desc.weights.length; i++){
    if(desc.neighbours[i] >= 0 && desc.weights[i] === 0) zeroWeighted++;
  }
  eq(zeroWeighted, 0, 'every real neighbour is drawable');

  //Too short to be worth a graph → null, not a degenerate two-grain table.
  eq(TA.analyseGrain(rainLike(0.05, RATE), RATE), null, 'a 50 ms clip yields no graph');
}

//--- 2: the walk is safe, varied and non-repeating -----------------------------------------
{
  const RATE = 22050;
  const desc = TA.analyseGrain(rainLike(4, RATE), RATE);
  ok(TX.GrainGraph.isValid(desc), 'echo accepts the descriptor a-land produced');

  const g = new TX.GrainGraph(desc, { rng: lcg(7) });
  const seen = new Set();
  let prev = -1, immediateRepeats = 0, outOfRange = 0, badOffset = 0;
  for(let i = 0; i < 4000; i++){
    const idx = g.next();
    if(idx < 0 || idx >= desc.count) outOfRange++;
    if(idx === prev) immediateRepeats++;
    prev = idx;
    seen.add(idx);
    //The offset it will actually be played at must sit inside the recording.
    if(!(g.offsetOf(idx) >= 0)) badOffset++;
  }
  eq(outOfRange, 0, '4000 steps, never an index outside the table');
  eq(badOffset, 0, 'and never a negative buffer offset');
  eq(immediateRepeats, 0, 'never plays the same grain twice running');
  ok(seen.size > desc.count * 0.3, 'the walk roams (' + seen.size + ' of ' + desc.count + ' grains visited)');

  //Determinism: the same seed must give the same walk, or nothing above is reproducible.
  const a = [], b = [];
  const ga = new TX.GrainGraph(desc, { rng: lcg(99) });
  const gb = new TX.GrainGraph(desc, { rng: lcg(99) });
  for(let i = 0; i < 200; i++){ a.push(ga.next()); b.push(gb.next()); }
  eq(a, b, 'a seeded walk is reproducible');

  //…and two DIFFERENTLY seeded walks must diverge, or two layers playing the same bed would
  //phase-lock into one sequence — audibly the loop we set out to remove.
  const gc = new TX.GrainGraph(desc, { rng: lcg(1234) });
  const c = []; for(let i = 0; i < 200; i++) c.push(gc.next());
  ok(JSON.stringify(a) !== JSON.stringify(c), 'differently-seeded walks diverge');
}

//--- 3: the walk survives a hostile table --------------------------------------------------
{
  //A grain whose neighbours are all pads (a unique moment in an otherwise uniform recording)
  //would dead-end the walk and freeze the texture on one grain.
  const desc = { kind: 'grain', count: 5, k: 2, grainMs: 100, hopMs: 50,
                 neighbours: new Int16Array([1, 2,  -1, -1,  3, 4,  0, 1,  2, 3]),
                 weights: new Uint8Array([200, 100,  0, 0,  200, 100,  200, 100,  200, 100]) };
  const g = new TX.GrainGraph(desc, { rng: lcg(3) });
  let stuck = 0, prev = -1, escaped = 0, ranged = 0;
  for(let i = 0; i < 500; i++){
    const idx = g.next();
    if(!(idx >= 0 && idx < 5)) ranged++;
    if(prev === 1 && idx !== 1) escaped++;      //grain 1 is the dead end
    if(idx === prev) stuck++;
    prev = idx;
  }
  eq(ranged, 0, 'in range even from the dead-end grain');
  eq(stuck, 0, 'the dead end jumps out rather than freezing');
  ok(escaped > 0, 'and it is actually reached and left, not merely never visited');

  //Malformed tables must be REFUSED, so echo falls back to plain looping instead of
  //scheduling garbage offsets.
  ok(!TX.GrainGraph.isValid(null), 'null rejected');
  ok(!TX.GrainGraph.isValid({ kind: 'grain', count: 1, k: 2, neighbours: new Int16Array(2) }), 'a one-grain graph rejected');
  ok(!TX.GrainGraph.isValid({ kind: 'grain', count: 8, k: 4, neighbours: new Int16Array(4) }), 'a truncated table rejected');
  ok(!TX.GrainGraph.isValid({ kind: 'stat' }), 'the wrong kind rejected');
}

//--- 4: the grain table survives the project round trip ------------------------------------
{
  const RATE = 22050;
  const desc = TA.analyseGrain(rainLike(2, RATE), RATE);
  const doc = JSON.parse(JSON.stringify(TA.serialize(desc)));
  const back = TA.deserialize(doc);
  eq(back.count, desc.count, 'count survives');
  eq(back.k, desc.k, 'k survives');
  eq(Array.from(back.neighbours), Array.from(desc.neighbours), 'the neighbour table survives byte-for-byte');
  eq(Array.from(back.weights), Array.from(desc.weights), 'and so do the weights');
  ok(TX.GrainGraph.isValid(back), 'and echo still accepts it');
  //Base64, not a decimal array: a big graph is the largest thing this feature ships.
  ok(typeof doc.neighbours === 'string', 'the table serialises as base64');
  ok(doc.neighbours.length < desc.count * desc.k * 4, 'and is smaller than a decimal array would be');
}

//--- 5: statistical analysis produces a well-formed descriptor ------------------------------
{
  const RATE = 22050;
  const desc = TA.analyseStat(rainLike(3, RATE), RATE);
  ok(!!desc, 'a 3-second texture yields statistics');
  eq(desc.kind, 'stat', 'kind');
  eq(desc.bands.length, TA.STAT_BANDS, 'a full cochlear bank');
  eq(desc.mean.length, desc.bands.length, 'one mean per band');
  eq(desc.mod.length, desc.bands.length, 'one modulation row per band');
  eq(desc.mod[0].length, desc.modRates.length, 'one rms per modulation rate');
  ok(TX.statsValid(desc), 'echo accepts it');

  //Every number must be finite: a NaN here becomes a NaN gain at runtime, which in Web Audio
  //silences the whole node graph downstream of it with no error anywhere.
  let nonFinite = 0;
  const walk = (v) => {
    if (typeof v === 'number') { if (!isFinite(v)) nonFinite++; }
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(desc);
  eq(nonFinite, 0, 'no NaN or Infinity anywhere in the descriptor');

  //Bands ascend, and the correlation coefficient is a coefficient.
  let unsorted = 0, outOfUnit = 0;
  for(let b = 1; b < desc.bands.length; b++) if(!(desc.bands[b].fc > desc.bands[b - 1].fc)) unsorted++;
  for(let b = 0; b < desc.corr.length; b++) if(desc.corr[b] < 0 || desc.corr[b] > 1) outOfUnit++;
  eq(unsorted, 0, 'band centres ascend');
  eq(outOfUnit, 0, 'correlation stays in 0..1');
  eq(TA.analyseStat(rainLike(0.2, RATE), RATE), null, 'under half a second yields nothing to describe');
}

//--- 6: the two ERB filterbanks are the SAME bank -------------------------------------------
//
//They are separate copies on purpose — a-land must not depend on echo's load order — which
//means nothing but this test stops them drifting. Drift here is silent: the statistics simply
//describe a recording that was never analysed.
{
  const mine = TA.erbBands(24, 50, 12000);
  const theirs = TX.erbBands(24, 50, 12000);
  eq(mine.length, theirs.length, 'same band count');
  let worst = 0;
  for(let i = 0; i < mine.length; i++){
    worst = Math.max(worst, Math.abs(mine[i].fc - theirs[i].fc), Math.abs(mine[i].q - theirs[i].q));
  }
  ok(worst < 1e-9, 'a-land and echo derive an IDENTICAL filterbank (worst delta ' + worst + ')');
  eq(TA.COMPRESS, TX.COMPRESS, 'and the same envelope compression exponent');
}

//--- 7: resynthesis produces a usable, non-repeating envelope --------------------------------
{
  const RATE = 22050;
  const desc = TA.analyseStat(rainLike(3, RATE), RATE);
  const gen = new TX.Generator(desc, { rng: lcg(11) });

  const nb = desc.bands.length, N = 512;
  const outs = []; for(let b = 0; b < nb; b++) outs.push(new Float32Array(N));

  //Two consecutive blocks. The filters are streaming, so block 2 continues block 1 rather
  //than restarting — a restart would put a discontinuity in the gain automation every block,
  //i.e. a click several times a second.
  gen.fillBlock(outs);
  const first = outs.map(o => Array.from(o));
  gen.fillBlock(outs);
  const second = outs.map(o => Array.from(o));

  let bad = 0, negative = 0;
  for(let b = 0; b < nb; b++){
    for(let i = 0; i < N; i++){
      if(!isFinite(first[b][i]) || !isFinite(second[b][i])) bad++;
      if(first[b][i] < 0 || second[b][i] < 0) negative++;
    }
  }
  eq(bad, 0, 'every generated envelope sample is finite — a NaN gain silences the graph');
  eq(negative, 0, 'and non-negative: an envelope is a gain, not a signal');

  //It must actually vary, or the "texture" is a static filtered noise wash.
  let varied = 0;
  for(let b = 0; b < nb; b++){
    const arr = first[b];
    const mn = Math.min.apply(null, arr), mx = Math.max.apply(null, arr);
    if(mx - mn > 1e-9) varied++;
  }
  ok(varied > nb * 0.8, 'most bands fluctuate (' + varied + '/' + nb + ')');

  //And it must not repeat: block 2 is not block 1.
  ok(JSON.stringify(first) !== JSON.stringify(second), 'consecutive blocks differ — this is the whole point');

  //Seeded reproducibility, so a texture can be regression-tested at all.
  const g2 = new TX.Generator(desc, { rng: lcg(11) });
  const outs2 = []; for(let b = 0; b < nb; b++) outs2.push(new Float32Array(N));
  g2.fillBlock(outs2);
  eq(outs2.map(o => Array.from(o)), first, 'a seeded generator is reproducible');
}

//--- 8: louder bands resynthesise louder ----------------------------------------------------
//
//The weakest useful claim that still proves the statistics are being USED rather than just
//stored: a band the analysis found quiet must not come back loud.
{
  const RATE = 22050;
  //Deliberately low-passed material, so the top bands really are quieter than the bottom.
  const n = RATE * 3, src = new Float32Array(n), rnd = lcg(5);
  let lp = 0;
  for(let i = 0; i < n; i++){ lp = lp * 0.97 + (rnd() * 2 - 1) * 0.03; src[i] = lp * 3; }

  const desc = TA.analyseStat(src, RATE);
  const lowIdx = 2, highIdx = desc.bands.length - 3;
  ok(desc.mean[lowIdx] > desc.mean[highIdx],
     'analysis sees the low bands as louder in low-passed material');

  const gen = new TX.Generator(desc, { rng: lcg(21) });
  const nb = desc.bands.length, N = 2048;
  const outs = []; for(let b = 0; b < nb; b++) outs.push(new Float32Array(N));
  gen.fillBlock(outs);
  const avg = (a) => { let s = 0; for(let i = 0; i < a.length; i++) s += a[i]; return s / a.length; };
  ok(avg(outs[lowIdx]) > avg(outs[highIdx]),
     'and synthesis reproduces that — the level statistics are actually driving the output');
}

console.log((fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
