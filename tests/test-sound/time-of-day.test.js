//time-of-day.test — the sun says what time it is, for sound.
//
//A playlist or emitter can be limited to Dawn / Day / Dusk / Night (the editor's
//"Situations"). Until 2026-10-20 nothing in a shipped world told echo the time, so every one of
//those played around the clock. land-terrain now publishes api.getTimeOfDay() from
//SunCycle.period, and echo's a-sound reads it into its condition context. This pins the word
//the sun turns into, and the export of an interval emitter's remaining Situation and range.
//
//Run: node tests/test-sound/time-of-day.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = { runtime: {}, core: {} };
['src/js/core/schema.js', 'src/js/core/sun-cycle.js', 'src/js/runtime/objects/SoundLibrary.js',
 'src/js/runtime/objects/SoundscapeExport.js']
  .forEach(f => new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand));
const SC = ALand.core.SunCycle;
const SX = ALand.runtime.SoundscapeExport;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function eq(a, b, msg){ ok(a === b, msg + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }
const deg = (d) => d * Math.PI / 180;

//--- 1: altitude + direction → period ---------------------------------------------------
{
  eq(SC.period(deg(40), true), 'day', 'high sun is day, rising or not');
  eq(SC.period(deg(40), false), 'day', '…and setting');
  eq(SC.period(deg(-20), null), 'night', 'deep below the horizon is night, direction irrelevant');
  eq(SC.period(deg(2), true), 'dawn', 'in the twilight band, rising → dawn');
  eq(SC.period(deg(-4), true), 'dawn', '…including just BEFORE sunrise (civil twilight)');
  eq(SC.period(deg(2), false), 'dusk', 'in the band, setting → dusk');
  eq(SC.period(deg(-4), false), 'dusk', '…including just after sunset');
  eq(SC.period(deg(1), null), null, 'in the band with no known direction → unknown (permissive), never a guess');
  eq(SC.period(NaN, true), null, 'no altitude → unknown');
  eq(SC.period(deg(SC.TWILIGHT_DEG + 0.01), true), 'day', 'band edge: just above is day');
  eq(SC.period(deg(-SC.TWILIGHT_DEG - 0.01), true), 'night', 'band edge: just below is night');
}

//--- 2: a-land's own slider sun (time 0 rise → 0.5 noon → 1 set) ---------------------------
{
  eq(SC.periodAt({ time: 0.5 }), 'day', 'culmination is day');
  eq(SC.periodAt({ time: 0.01 }), 'dawn', 'just after rise is dawn');
  eq(SC.periodAt({ time: 0.99 }), 'dusk', 'just before set is dusk');
  eq(SC.periodAt({ time: -0.3 }), 'night', 'well before rise is night');
  eq(SC.periodAt({ time: 1.3 }), 'night', 'well after set is night');
  eq(SC.periodAt({}), 'day', 'defaults to the default sun (noon)');
}

//--- 3: an interval emitter keeps its whole Situation, and its clip's range -----------------
{
  const assets = [{ id: 'howl', url: 'howl.wav',
                    config: { gain: 1, refDistance: 25, maxDistance: 400, distanceModel: 'inverse', loop: true } }];
  const inst = { id: 'e1', assetId: 'howl', emitterKind: 'point', x: 10, z: 20, volume: 2,
                 condition: { timeOfDay: ['Night'], weather: [], waterZone: ['Below water'], windEnabled: false },
                 trigger: { mode: 'interval', minInterval: 30, maxInterval: 60, probability: 0.5 } };
  const m = SX.build({ bounds: { size: [1024, 1024] }, emitters: [inst], beds: [], soundAssets: assets,
                       materials: [], heightAt: () => 0, assetUrl: (a) => a.url });
  const pool = (m.ecotope || [])[0];
  ok(!!pool, 'the interval emitter becomes a pool');
  eq(JSON.stringify(pool.timeOfDay), '["night"]', 'time of day exported as a token');
  eq(JSON.stringify(pool.waterZone), '["below"]', 'water zone exported too (it used to be dropped)');
  const e = pool.entries[0];
  eq(e.refDistance, 25, "the one-shot carries the clip's Ref distance");
  eq(e.maxDistance, 400, "…and its Max distance");
  eq(e.distanceModel, 'inverse', '…and its model');
}

console.log((fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
