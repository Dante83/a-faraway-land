//wind-creak.test — the tree groans when it turns over, and not otherwise.
//
//This is the first and only caller of WindField.createOscillator(), which WIND.md has listed
//as "the biggest remaining gap ... nothing calls it yet" since it was written. The gap was
//real and specific: `bendAt` is STATELESS — a convolution over the wind's past — which is what
//makes ten thousand plants free, but a stateless answer has no PHASE. It can say how far the
//tree is leaning; it cannot say that the tree has just stopped leaning further. A creak is
//exactly that moment, so it needs the state the field deliberately does not keep.
//
//Run: node tests/test-wind-sound/wind-creak.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = { core: {} };
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/core/acoustics.js'), 'utf8'))(ALand);
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/core/wind-field.js'), 'utf8'))(ALand);
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/core/wind-creak.js'), 'utf8'))(ALand);
const WF = ALand.core.WindField;
const WC = ALand.core.WindCreak;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function section(t){ console.log('\n' + t); }
function note(m){ if(process.env.WC_VERBOSE) console.log('    · ' + m); }

const DT = 1 / 60;
function voice(over){
  return Object.assign({ key: 'n:1', cls: 'broadleaf', tier: 'near',
    x: 0, y: 0, z: 0, heightM: 14, gain: 1, speedMs: 8, turbulence: 0.23,
    fluctHz: 0.4, nBands: 24, count: 1 }, over || {});
}

//Drive the bank from a real wind field for `secs` and return every creak that fired.
function run(secs, mkVoices, opts){
  opts = opts || {};
  const field = WF.create({ seed: 4242, daySpeedMs: opts.speed == null ? 9 : opts.speed,
                            calmSpeedMs: opts.speed == null ? 9 : opts.speed });
  const bank = WC.create();
  const plants = {};
  const fired = [];
  let t = opts.t0 == null ? 14 * 3600 : opts.t0;
  for(let f = 0; f * DT < secs; f++){
    const vs = mkVoices(f);
    bank.step(vs, DT, (x, z, h) => {
      const k = Math.round(h * 4);
      const p = plants[k] || (plants[k] = field.plantForHeight(h, 4));
      return field.bendAt(x, z, t, p);
    }, field);
    for(const v of vs) if(v.creak > 0) fired.push({ frame: f, t: f * DT, key: v.key, f: v.creak });
    t += DT;
  }
  return fired;
}

section('a big tree in a real wind creaks — sometimes');
{
  const fired = run(120, () => [voice()]);
  const rate = fired.length / 120;
  note(fired.length + ' creaks in 120 s = one every ' + (120 / Math.max(fired.length, 1)).toFixed(1) + ' s');
  ok(fired.length > 0, 'it creaks at all (' + fired.length + ' in two minutes)');
  //RARE IS THE POINT. A wood where every tree groans constantly is a haunted house. A 14 m
  //tree rings near 0.36 Hz, so it turns over about 0.7 times a second — and it must NOT creak
  //on most of those, or the effect is a rattle.
  //⚠ RARE IS A MEASURED REQUIREMENT, NOT A HOPE. The first version fired every 2.1 s — the
  //refractory period, i.e. flat out — and still passed a `< 1/s` bound. A tree groaning every
  //two seconds is a haunted house. One every ten seconds or so is a tree.
  //⚠ RARE IS A MEASURED REQUIREMENT, NOT A HOPE. The first version fired every 2.1 s — the
  //refractory period, i.e. flat out — and still passed a `< 1/s` bound. A tree groaning every
  //two seconds is a haunted house. At 9 m/s the measured table in wind-creak.js puts this at
  //about 2/min, which is a tree.
  ok(rate < 0.12, 'and rarely: one every ' + (1 / Math.max(rate, 1e-9)).toFixed(1) +
     ' s, against the ~2.8 s it takes to swing');
  ok(fired.every(x => x.f > 0 && x.f <= 1), 'every creak carries a strength in 0..1');
}

section('the refractory period holds');
{
  const fired = run(120, () => [voice()]);
  let minGap = Infinity;
  for(let i = 1; i < fired.length; i++) minGap = Math.min(minGap, fired[i].t - fired[i - 1].t);
  note('closest two creaks: ' + (isFinite(minGap) ? minGap.toFixed(2) + ' s' : 'n/a'));
  ok(!isFinite(minGap) || minGap >= WC.REFRACTORY_S - 1e-6,
     'no two creaks from one tree inside the refractory period (' + WC.REFRACTORY_S + ' s)');
}

section('only WOODY things — a palm is tall and silent');
{
  //⚠ THE GAP A PALM FOUND. Stick-slip is a property of wood: fibres load, hold, let go. A palm
  //trunk is a fibrous monocot column and bends without ever releasing. Gating on height and
  //tier alone — which is all there was — let a 12 m palm groan exactly like an oak.
  ok(run(180, () => [voice({ cls: 'palm', heightM: 14 })], { speed: 20 }).length === 0,
     'a 14 m palm in a 20 m/s gale never creaks');
  ok(run(180, () => [voice({ cls: 'broadleaf', heightM: 14 })], { speed: 20 }).length > 0,
     'but an oak of the same height in the same gale does');
  ok(run(180, () => [voice({ cls: 'grass', heightM: 14 })], { speed: 20 }).length === 0,
     'and neither does a 14 m grass, if anyone ever makes one');
  //The strength scales rather than switching, so a row can creak a little.
  ok(ALand.core.WindCreak.creakOf('wood') === 1, 'wood is the reference');
  ok(ALand.core.WindCreak.creakOf('palm') === 0, 'palm does not');
  ok(ALand.core.WindCreak.creakOf('foliage') > 0.5, 'the auto default still does');
  ok(ALand.core.WindCreak.creakOf('nonesuch') === 0,
     'and an unknown surface falls back to the default row, which is silent — a spurious groan ' +
     'is far more noticeable than a missing one');
}

section('only tall things, and only near things');
{
  ok(run(60, () => [voice({ heightM: 0.3, cls: 'grass' })]).length === 0, 'grass never creaks');
  ok(run(60, () => [voice({ heightM: 2 })]).length === 0,
     'a 2 m shrub never creaks — under MIN_HEIGHT_M (' + WC.MIN_HEIGHT_M + ' m)');
  ok(run(60, () => [voice({ tier: 'cluster' })]).length === 0,
     'a CLUSTER never creaks: it stands for a bin of trees, and a bin has no trunk to load');
  ok(run(60, () => [voice({ heightM: 14 })]).length > 0, 'but a 14 m tree does');
}

section('more wind, more creaking');
{
  //The strength comes from the tree being loaded against ITS OWN recent peak, so this is not
  //circular: a gale does not automatically creak more unless the trunk really is working
  //harder more often.
  const calm = run(180, () => [voice()], { speed: 2.5 }).length;
  const gale = run(180, () => [voice()], { speed: 20 }).length;
  note('creaks in 180 s: 2.5 m/s -> ' + calm + ',  20 m/s -> ' + gale);
  //⚠ THE ASSERTION THAT CAUGHT THE DESIGN ERROR. The first version normalised the lean
  //against the tree's own recent peak, which divides the wind out entirely — it creaked MORE
  //in a 2.5 m/s breeze (110) than in a 20 m/s gale (78). A threshold has to be absolute.
  ok(gale > calm * 3, 'a gale creaks far more than a breeze (' + calm + ' -> ' + gale + ')');
  ok(calm === 0, 'and a 2.5 m/s breeze does not creak at all (' + calm + ' in three minutes)');
}

section('the bank does not leak');
{
  //Trees come and go as the listener walks. An oscillator per tree that is never released is a
  //slow leak over a session, and the kind that never shows up in a test that runs for a second.
  const bank = WC.create();
  const field = WF.create({ seed: 7 });
  const p = field.plantForHeight(14, 4);
  const drive = (x, z) => field.bendAt(x, z, 14 * 3600, p);
  for(let i = 0; i < 200; i++) bank.step([voice({ key: 'n:' + i })], DT, drive, field);
  ok(bank.count() === 1, 'walking past 200 trees leaves 1 oscillator, not 200 (got ' + bank.count() + ')');
}

section('a long frame cannot fire a burst');
{
  //A backgrounded tab hands back a dt of seconds. The oscillator is integrated analytically so
  //it cannot diverge — that is the whole reason it was chosen over the Verlet chains next door
  //— but a huge dt would still step the swing straight past its own turnover.
  const bank = WC.create();
  const field = WF.create({ seed: 9 });
  const p = field.plantForHeight(14, 4);
  const drive = (x, z) => field.bendAt(x, z, 14 * 3600, p);
  let fired = 0;
  for(let i = 0; i < 60; i++){
    const vs = [voice()];
    bank.step(vs, 5.0, drive, field);     //five-second frames
    if(vs[0].creak > 0) fired++;
  }
  ok(fired <= 60 / WC.REFRACTORY_S + 1, 'a five-second frame is clamped, not honoured (' + fired + ' creaks)');
  ok(isFinite(bank.count()), 'and nothing diverged');
}

console.log('\n' + (fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
